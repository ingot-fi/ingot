import { keccak256, stringToHex } from "viem";
import { bidBookKey } from "../bid-book.js";
import { getAdapterAllowList, getMakerStatus, getRelayLimits } from "../config.js";
import { hashBid, hashBidDigest, hashCancelBidDigest } from "../crypto.js";
import {
  errorResponse,
  getClientIp,
  isWriteOriginAllowed,
  jsonResponse,
  logEvent,
} from "../http.js";
import type { Address, StoredBid } from "../types.js";
import {
  CANCEL_WINDOW_SEC,
  parseBidHash,
  readBoundedJson,
  validateCancelHeaders,
  validateDeadlineTtl,
  validateSubmitBidBody,
} from "../validation.js";
import type { RouteContext } from "./context.js";

export async function handleSubmitBid(rc: RouteContext): Promise<Response> {
  const { request, env, cfg, cors, nowSec, allowedOrigins } = rc;

  if (!isWriteOriginAllowed(request, allowedOrigins)) {
    return errorResponse(403, "origin_not_allowed", "Origin is not allowed", cors);
  }
  const ipRl = await env.RL_WRITE_IP.limit({ key: `w:${getClientIp(request)}` });
  if (!ipRl.success) {
    return errorResponse(429, "rate_limited", "Too many write requests from this IP", {
      ...cors,
      "retry-after": "10",
    });
  }

  const bodyRes = await readBoundedJson(request);
  if (!bodyRes.ok) {
    return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message, cors);
  }
  const parsed = validateSubmitBidBody(bodyRes.value, cfg.chainId, cfg.queueRfq);
  if (!parsed.ok) {
    return errorResponse(parsed.status, parsed.code, parsed.message, cors);
  }
  const { bid, signature } = parsed.value;

  const makerRl = await env.RL_WRITE_MAKER.limit({ key: `m:${bid.maker}` });
  if (!makerRl.success) {
    return errorResponse(429, "rate_limited", "Too many write requests for this maker", {
      ...cors,
      "retry-after": "10",
    });
  }

  const maker = await getMakerStatus(env, bid.maker);
  if (!maker || maker.status !== "active") {
    return errorResponse(
      403,
      "maker_not_admitted",
      "Maker is not admitted or is currently paused/revoked",
      cors,
    );
  }

  const [adapters, limits] = await Promise.all([
    getAdapterAllowList(env, cfg.chainId),
    getRelayLimits(env, cfg.defaultLimits),
  ]);
  const allowed = adapters.find(
    (a) =>
      a.enabled &&
      a.adapter.toLowerCase() === bid.adapter.toLowerCase() &&
      a.payoutToken.toLowerCase() === bid.payoutToken.toLowerCase(),
  );
  if (!allowed) {
    return errorResponse(
      422,
      "market_not_listed",
      "Adapter and payoutToken pair is not on the active allow-list",
      cors,
    );
  }

  const ttl = validateDeadlineTtl(bid.deadline, nowSec, limits.minTtlSec, limits.maxTtlSec);
  if (!ttl.ok) {
    return errorResponse(ttl.status, ttl.code, ttl.message, cors);
  }

  const bidHash = hashBid(bid);
  const digest = hashBidDigest(cfg.chainId, cfg.queueRfq, bid);

  const rpc = rc.createRpc();
  const blockNumber = await rpc.getQuorumBlockNumber();
  const sigOk = await rpc.verifyMakerSignature(
    bid.maker,
    digest,
    signature,
    cfg.queueRfq,
    blockNumber,
  );
  if (!sigOk) {
    return errorResponse(401, "invalid_signature", "Bid signature verification failed", cors);
  }

  const nonceState = await rpc.checkNonceAndBudget(
    cfg.queueRfq,
    bid.maker,
    BigInt(bid.nonce),
    bidHash,
    BigInt(bid.maxTotalFace),
    blockNumber,
  );
  if (!nonceState.ok) {
    return errorResponse(
      409,
      nonceState.reason,
      `Bid rejected by on-chain state: ${nonceState.reason}`,
      cors,
    );
  }

  const funding = await rpc.checkBidFunding(
    bid,
    cfg.queueRfq,
    allowed.aavePool ?? cfg.aavePool,
    cfg.protocolFeeCbp,
    blockNumber,
  );
  if (!funding.ok) {
    return errorResponse(
      422,
      "unfunded_bid",
      `Maker funding check failed: ${funding.reason}`,
      cors,
    );
  }

  const maxLive = maker.maxLiveBids > 0 ? maker.maxLiveBids : limits.defaultMaxLiveBids;
  const gate = env.MAKER_GATE.getByName(bid.maker);
  const slot = await gate.reserveBidSlot(bidHash, bid.deadline, maxLive, nowSec);
  if (!slot.allowed) {
    if (slot.reason === "duplicate") {
      return errorResponse(409, "duplicate_bid", "Bid is already live in the book", cors);
    }
    return errorResponse(
      429,
      "maker_live_bid_cap",
      `Maker has reached max live bids (${maxLive})`,
      cors,
    );
  }

  const stored: StoredBid = {
    bidHash,
    chainId: cfg.chainId,
    bid,
    signature,
    filledFace: nonceState.filledFace.toString(),
    status: "live",
    receivedAt: nowSec,
    updatedAt: nowSec,
  };
  const book = env.BID_BOOK.getByName(bidBookKey(cfg.chainId, bid.adapter, bid.payoutToken));
  const putRes = await book.put(stored, nowSec);
  if (putRes.status !== "live") {
    await gate.releaseBidSlots([bidHash]);
    if (putRes.status === "duplicate") {
      return errorResponse(409, "duplicate_bid", "Bid is already live in the book", cors);
    }
    return errorResponse(
      422,
      putRes.reason ?? "bid_rejected",
      "Bid rejected by order book",
      cors,
    );
  }

  try {
    await env.DB.prepare(
      `INSERT INTO bids (
         bid_hash, chain_id, maker, recipient, adapter, payout_token, discount_cbp,
         max_queue_pos, min_face, max_face, max_total_face, filled_face, deadline,
         nonce, require_safe, allow_claimable, use_callback, signature, status,
         received_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)`,
    )
      .bind(
        bidHash,
        cfg.chainId,
        bid.maker,
        bid.recipient,
        bid.adapter,
        bid.payoutToken,
        bid.discountCbp,
        bid.maxQueuePos,
        bid.minFaceValue,
        bid.maxFaceValue,
        bid.maxTotalFace,
        stored.filledFace,
        bid.deadline,
        bid.nonce,
        bid.requireSafe ? 1 : 0,
        bid.allowClaimable ? 1 : 0,
        bid.useCallback ? 1 : 0,
        signature,
        nowSec,
        nowSec,
      )
      .run();
  } catch (err) {
    // Roll back DO state when D1 rejects a historical bidHash (for example, previously cancelled).
    await book.cancel(bidHash, bid.maker);
    await gate.releaseBidSlots([bidHash]);
    const msg = err instanceof Error ? err.message : "";
    if (msg.toLowerCase().includes("unique") || msg.toLowerCase().includes("primary")) {
      return errorResponse(409, "duplicate_bid", "Bid hash was already submitted", cors);
    }
    throw err;
  }

  logEvent("info", "bid_accepted", {
    chainId: cfg.chainId,
    discountCbp: bid.discountCbp,
    ttlSec: ttl.value,
    useCallback: bid.useCallback,
  });

  return jsonResponse({ bidHash, status: "live", expiresAt: bid.deadline }, 201, cors);
}

export async function handleCancelBid(rc: RouteContext): Promise<Response> {
  const { request, url, env, cfg, cors, nowSec, allowedOrigins } = rc;

  if (!isWriteOriginAllowed(request, allowedOrigins)) {
    return errorResponse(403, "origin_not_allowed", "Origin is not allowed", cors);
  }
  const ipRl = await env.RL_WRITE_IP.limit({ key: `d:${getClientIp(request)}` });
  if (!ipRl.success) {
    return errorResponse(429, "rate_limited", "Too many write requests", {
      ...cors,
      "retry-after": "10",
    });
  }

  const rawHash = url.pathname.slice("/v1/bids/".length);
  if (rawHash.includes("/")) {
    return errorResponse(404, "not_found", "Route not found", cors);
  }
  const bidHash = parseBidHash(rawHash);
  if (!bidHash) {
    return errorResponse(400, "invalid_bid_hash", "bidHash must be a 32-byte 0x hex string", cors);
  }

  const hdrs = validateCancelHeaders(request, nowSec);
  if (!hdrs.ok) {
    return errorResponse(hdrs.status, hdrs.code, hdrs.message, cors);
  }

  const row = await env.DB.prepare(
    "SELECT bid_hash, maker, adapter, payout_token, status FROM bids WHERE bid_hash = ? AND chain_id = ?",
  )
    .bind(bidHash, cfg.chainId)
    .first<{
      bid_hash: string;
      maker: Address;
      adapter: Address;
      payout_token: Address;
      status: string;
    }>();
  if (!row) {
    return errorResponse(404, "bid_not_found", "Bid not found", cors);
  }

  const makerRl = await env.RL_WRITE_MAKER.limit({ key: `m:${row.maker}` });
  if (!makerRl.success) {
    return errorResponse(429, "rate_limited", "Too many requests for this maker", {
      ...cors,
      "retry-after": "10",
    });
  }

  const cancelDigest = hashCancelBidDigest(
    cfg.chainId,
    cfg.queueRfq,
    bidHash,
    hdrs.value.issuedAt,
  );
  const rpc = rc.createRpc();
  const blockNumber = await rpc.getQuorumBlockNumber();
  const sigOk = await rpc.verifyMakerSignature(
    row.maker,
    cancelDigest,
    hdrs.value.signature,
    cfg.queueRfq,
    blockNumber,
  );
  if (!sigOk) {
    return errorResponse(401, "invalid_signature", "Cancel signature verification failed", cors);
  }

  // Single-use 60 s replay protection window.
  const sigKey = keccak256(
    stringToHex(`${bidHash}:${hdrs.value.issuedAt}:${hdrs.value.signature}`),
  );
  const gate = env.MAKER_GATE.getByName(row.maker);
  const firstUse = await gate.consumeCancelSignature(
    sigKey,
    hdrs.value.issuedAt + CANCEL_WINDOW_SEC,
    nowSec,
  );
  if (!firstUse) {
    return errorResponse(409, "signature_replayed", "Cancel signature already used", cors);
  }

  const book = env.BID_BOOK.getByName(
    bidBookKey(cfg.chainId, row.adapter, row.payout_token),
  );
  await book.cancel(bidHash, row.maker, {
    chainId: cfg.chainId,
    adapter: row.adapter,
    payoutToken: row.payout_token,
  });
  await gate.releaseBidSlots([bidHash]);
  await env.DB.prepare(
    "UPDATE bids SET status = 'cancelled', updated_at = ? WHERE bid_hash = ? AND status = 'live'",
  )
    .bind(nowSec, bidHash)
    .run();

  return jsonResponse(
    {
      bidHash,
      status: "cancelled",
      onchain: false,
      notice:
        "Off-chain cancellation only. Any copy already served remains fillable until deadline unless cancelNonce is called on chain.",
    },
    200,
    cors,
  );
}
