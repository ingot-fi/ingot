import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  toFunctionSelector,
  zeroAddress,
} from "viem";
import { bidBookKey } from "../bid-book.js";
import { getAdapterAllowList, getRelayLimits } from "../config.js";
import {
  computeStEthBatchChunks,
  encodeRequestAndFillMaple,
  encodeRequestAndFillStETH,
  encodeRequestAndFillStETHBatch,
  encodeRequestAndFillWeETH,
  encodeRequestAndFillWstETH,
  encodeSplitMaple,
  encodeSplitStETH,
  encodeSplitWeETH,
  encodeSplitWstETH,
  ETHERFI_PAUSABLE_ABI,
  ETHERFI_WQ_ABI,
  isZeroAddress,
  LIDO_ADAPTER_ABI,
  LIDO_MAX_STETH_PER_REQUEST,
  LIDO_MIN_STETH_PER_REQUEST,
  LIDO_WQ_ABI,
  MAPLE_ADAPTER_ABI,
  MAPLE_GLOBALS_ABI,
  MAPLE_MANAGER_ABI,
  MAPLE_POOL_ABI,
  MAPLE_WM_ABI,
  QUEUE_RFQ_ABI,
  quotePayout,
  UINT96_MAX,
  WEETH_ABI,
  WEETH_EXIT_ROUTER_ABI,
  WSTETH_ABI,
} from "../crypto.js";
import { errorResponse, getClientIp, jsonResponse } from "../http.js";
import { unwrapCallOutcome, type EthCallOutcome, type RpcQuorumClient } from "../rpc.js";
import { planMultiBidSplit, type SplitCandidate } from "../split.js";
import type {
  AdapterConfig,
  Address,
  ClaimInfo,
  Hex,
  QuoteSplitLeg,
  RelayEnv,
  RelayLimits,
} from "../types.js";
import { validateQuoteQuery, type QuoteQuery } from "../validation.js";
import { recordMakerFailure, type RouteContext } from "./context.js";

const SIMULATE_TOP_N = 3;
const SPLIT_SCAN_LIMIT = 32;
const STETH_ROUNDING_SLACK_WEI = 4n;
const MAPLE_SPLIT_SLACK_UNITS = 2n;
const MAPLE_PROCESS_REDEMPTIONS_SIG = toFunctionSelector("processRedemptions(uint256)");

/** Revert reasons caused by the ticket/seller rather than a faulty or hostile maker. */
const SELLER_ATTRIBUTED_REVERTS = new Set([
  "NotTicketOwner",
  "AlreadyClaimed",
  "AlreadyClaimable",
  "UnsafeQueueState",
  "QueuePositionTooFar",
  "FaceValueOutOfBounds",
  "SlippageExceeded",
  "SelfPayoutForbidden",
]);

type BidBookStub = ReturnType<RelayEnv["BID_BOOK"]["getByName"]>;

function parseStaticBool(out: EthCallOutcome): { ok: boolean; value: boolean } {
  if (!out.ok || out.data.length !== 66) return { ok: false, value: false };
  const word = BigInt(out.data);
  if (word === 0n) return { ok: true, value: false };
  if (word === 1n) return { ok: true, value: true };
  return { ok: false, value: false };
}

function noQuote(message: string, reason: string, cors: Record<string, string>): Response {
  return jsonResponse({ error: { code: "no_fillable_quote", message, reason } }, 404, cors);
}

export async function handleGetQuote(rc: RouteContext): Promise<Response> {
  const { request, url, env, cfg, cors } = rc;

  const rl = await env.RL_READ.limit({ key: `r:${getClientIp(request)}` });
  if (!rl.success) {
    return errorResponse(429, "rate_limited", "Too many requests", {
      ...cors,
      "retry-after": "10",
    });
  }

  const qRes = validateQuoteQuery(url);
  if (!qRes.ok) {
    return errorResponse(qRes.status, qRes.code, qRes.message, cors);
  }
  const query = qRes.value;

  const [adapters, limits] = await Promise.all([
    getAdapterAllowList(env, cfg.chainId),
    getRelayLimits(env, cfg.defaultLimits),
  ]);
  const market = adapters.find(
    (a) => a.enabled && a.adapter.toLowerCase() === query.adapter.toLowerCase(),
  );
  if (!market) {
    return errorResponse(422, "adapter_not_listed", "Adapter is not on the active allow-list", cors);
  }

  const rpc = rc.createRpc();
  const blockNumber = await rpc.getQuorumBlockNumber();
  const book = env.BID_BOOK.getByName(
    bidBookKey(cfg.chainId, market.adapter, market.payoutToken),
  );

  if (query.mode === "ticket") {
    return handleTicketQuote(rc, query, market, limits, rpc, blockNumber, book);
  }
  if (query.mode === "shares") {
    return handleMapleSharesQuote(rc, query, market, rpc, blockNumber, book);
  }
  if (query.mode === "wstETH") {
    return handleWstEthQuote(rc, query, market, rpc, blockNumber, book);
  }
  if (query.mode === "weETH") {
    return handleWeEthQuote(rc, query, market, rpc, blockNumber, book);
  }
  return handleStEthQuote(rc, query, market, rpc, blockNumber, book);
}

type SplitAssetMode = "stETH" | "wstETH" | "weETH" | "maple";

async function tryMultiBidSplit(params: {
  rc: RouteContext;
  mode: SplitAssetMode;
  market: AdapterConfig;
  rpc: RpcQuorumClient;
  blockNumber: number;
  book: BidBookStub;
  totalSellAmount: bigint;
  totalFaceValue: bigint;
  startQueuePos: bigint;
  isSafe: boolean;
  seller: Address | null;
}): Promise<Response | null> {
  const {
    rc,
    mode,
    market,
    rpc,
    blockNumber,
    book,
    totalSellAmount,
    totalFaceValue,
    startQueuePos,
    isSafe,
    seller,
  } = params;
  const router = market.multiBidRouter;
  if (!router) return null;

  const { ctx, cfg, cors, nowSec } = rc;
  const listed = await book.listLive(nowSec, SPLIT_SCAN_LIMIT, {
    chainId: cfg.chainId,
    adapter: market.adapter,
    payoutToken: market.payoutToken,
  });
  if (listed.paused || listed.bids.length === 0) return null;

  const filledCalls = listed.bids.map((b) => ({
    to: cfg.queueRfq,
    data: encodeFunctionData({
      abi: QUEUE_RFQ_ABI,
      functionName: "filledFaceValue",
      args: [b.bidHash],
    }),
  }));
  const filledOuts = await rpc.ethCallBatch(filledCalls, blockNumber);
  const candidates: SplitCandidate[] = [];
  for (let i = 0; i < listed.bids.length; i += 1) {
    const stored = listed.bids[i]!;
    const out = filledOuts[i];
    if (!out?.ok) continue;
    const liveFilled = decodeFunctionResult({
      abi: QUEUE_RFQ_ABI,
      functionName: "filledFaceValue",
      data: out.data,
    });
    if (liveFilled > BigInt(stored.filledFace)) {
      ctx.waitUntil(book.setFilledFace(stored.bidHash, liveFilled.toString(), blockNumber));
    }
    const maxTotal = BigInt(stored.bid.maxTotalFace);
    if (liveFilled >= maxTotal) continue;
    candidates.push({ stored, remainingFace: maxTotal - liveFilled });
  }

  const maxSingleRequestFace =
    mode === "wstETH"
      ? LIDO_MAX_STETH_PER_REQUEST
      : mode === "weETH"
        ? UINT96_MAX
        : null;
  const minSellUnit =
    mode === "stETH" || mode === "wstETH" ? LIDO_MIN_STETH_PER_REQUEST : 1n;

  const plan = planMultiBidSplit({
    totalSellAmount,
    totalFaceValue,
    candidates,
    startQueuePos,
    isSafe,
    seller,
    payoutToken: market.payoutToken,
    nowSec,
    protocolFeeCbp: cfg.protocolFeeCbp,
    maxSingleRequestFace,
    autoChunkStEth: mode === "stETH",
    minSellUnit,
  });
  if (!plan) return null;

  const slackPerUnit =
    mode === "maple" ? MAPLE_SPLIT_SLACK_UNITS : STETH_ROUNDING_SLACK_WEI;
  const slack = slackPerUnit * BigInt(plan.totalChunks);
  const minSellerPayout = plan.sellerPayout > slack ? plan.sellerPayout - slack : 0n;

  const encodeInputs = plan.legs.map((l) => ({
    amount: l.sellAmount,
    bid: l.stored.bid,
    signature: l.stored.signature,
    makerData: "0x" as Hex,
  }));
  const data =
    mode === "stETH"
      ? encodeSplitStETH(encodeInputs, minSellerPayout)
      : mode === "wstETH"
        ? encodeSplitWstETH(encodeInputs, minSellerPayout)
        : mode === "weETH"
          ? encodeSplitWeETH(encodeInputs, minSellerPayout)
          : encodeSplitMaple(market.adapter, encodeInputs, minSellerPayout);

  if (seller) {
    const sim = await rpc.simulateRouterCall(router, seller, data, blockNumber);
    if (!sim.ok) return null;
  }

  const lead = plan.legs[0]!;
  const legsWire: QuoteSplitLeg[] = plan.legs.map((l) => ({
    amount: l.sellAmount.toString(),
    bidHash: l.stored.bidHash,
    bid: l.stored.bid,
    signature: l.stored.signature,
    faceValue: l.faceValue.toString(),
    grossPayout: l.grossPayout.toString(),
    fee: l.fee.toString(),
    sellerPayout: l.sellerPayout.toString(),
  }));

  return jsonResponse(
    {
      bidHash: lead.stored.bidHash,
      bid: lead.stored.bid,
      signature: lead.stored.signature,
      faceValue: plan.totalFaceValue.toString(),
      grossPayout: plan.grossPayout.toString(),
      fee: plan.fee.toString(),
      sellerPayout: plan.sellerPayout.toString(),
      minSellerPayout: minSellerPayout.toString(),
      call: { to: router, data },
      blockNumber,
      validUntil: plan.validUntil,
      simulated: seller !== null,
      split: true,
      legs: legsWire,
    },
    200,
    cors,
  );
}

async function handleTicketQuote(
  rc: RouteContext,
  query: Extract<QuoteQuery, { mode: "ticket" }>,
  market: AdapterConfig,
  limits: RelayLimits,
  rpc: RpcQuorumClient,
  blockNumber: number,
  book: BidBookStub,
): Promise<Response> {
  const { env, ctx, cfg, cors, nowSec } = rc;

  const claim = await rpc.getClaimInfo(market.adapter, query.ticketId, blockNumber);
  if (claim.isClaimed) {
    return errorResponse(404, "no_fillable_quote", "Ticket is already claimed", cors);
  }
  if (BigInt(claim.faceValue) === 0n) {
    return errorResponse(404, "no_fillable_quote", "Ticket has zero face value", cors);
  }

  const matched = await book.match(
    { claim, ticketId: query.ticketId.toString(), limit: SIMULATE_TOP_N, nowSec },
    { chainId: cfg.chainId, adapter: market.adapter, payoutToken: market.payoutToken },
  );
  if (matched.candidates.length === 0) {
    return noQuote("No live bid matches this ticket", matched.bestRejectionReason ?? "no_live_bids", cors);
  }

  const simFrom = query.seller ?? claim.owner;
  const face = BigInt(claim.faceValue);
  let bestReject: string | null = null;

  for (const cand of matched.candidates) {
    const liveFilled = await rpc.readFilledFaceValue(cfg.queueRfq, cand.bidHash, blockNumber);
    if (liveFilled > BigInt(cand.filledFace)) {
      ctx.waitUntil(book.setFilledFace(cand.bidHash, liveFilled.toString(), blockNumber));
    }
    if (liveFilled + face > BigInt(cand.bid.maxTotalFace)) {
      bestReject ??= "budget_exceeded";
      continue;
    }

    let payout;
    try {
      payout = quotePayout(face, cand.bid.discountCbp, cfg.protocolFeeCbp);
    } catch {
      bestReject ??= "FeeExceedsPayout";
      continue;
    }

    const sim = await rpc.simulateFillBid(
      cfg.queueRfq,
      simFrom,
      cand.bid,
      cand.signature,
      query.ticketId,
      payout.sellerPayout,
      blockNumber,
    );
    if (sim.ok) {
      return jsonResponse(
        {
          bidHash: cand.bidHash,
          bid: cand.bid,
          signature: cand.signature,
          faceValue: face.toString(),
          grossPayout: payout.grossPayout.toString(),
          fee: payout.fee.toString(),
          sellerPayout: payout.sellerPayout.toString(),
          minSellerPayout: payout.sellerPayout.toString(),
          call: { to: cfg.queueRfq, data: sim.data },
          blockNumber,
          validUntil: cand.bid.deadline,
          simulated: true,
        },
        200,
        cors,
      );
    }

    bestReject ??= sim.reason;
    if (!SELLER_ATTRIBUTED_REVERTS.has(sim.reason)) {
      ctx.waitUntil(
        recordMakerFailure(
          env,
          cfg.chainId,
          cand.bid.maker,
          limits.failScorePauseThreshold,
          limits.defaultMaxLiveBids,
          nowSec,
        ),
      );
    }
  }

  return noQuote(
    "No candidate bid passed on-chain fill simulation",
    bestReject ?? "simulation_failed",
    cors,
  );
}

async function handleMapleSharesQuote(
  rc: RouteContext,
  query: Extract<QuoteQuery, { mode: "shares" }>,
  market: AdapterConfig,
  rpc: RpcQuorumClient,
  blockNumber: number,
  book: BidBookStub,
): Promise<Response> {
  const { ctx, cfg, cors, nowSec } = rc;

  if (market.kind !== "maple") {
    return errorResponse(
      422,
      "unsupported_liquid_exit",
      "shares liquid exit is only supported for MapleSyrupAdapter",
      cors,
    );
  }

  const poolRaw = await rpc.mustCall(
    {
      to: market.adapter,
      data: encodeFunctionData({ abi: MAPLE_ADAPTER_ABI, functionName: "pool" }),
    },
    blockNumber,
    "maple.pool",
  );
  const poolAddr = getAddress(
    decodeFunctionResult({ abi: MAPLE_ADAPTER_ABI, functionName: "pool", data: poolRaw }),
  );
  if (isZeroAddress(poolAddr)) {
    return errorResponse(404, "no_fillable_quote", "Maple pool address is zero", cors);
  }

  const [mgrOut, spotOut, exitOut, lossesOut] = await rpc.ethCallBatch(
    [
      {
        to: poolAddr,
        data: encodeFunctionData({ abi: MAPLE_POOL_ABI, functionName: "manager" }),
      },
      {
        to: poolAddr,
        data: encodeFunctionData({
          abi: MAPLE_POOL_ABI,
          functionName: "convertToAssets",
          args: [query.sharesAmount],
        }),
      },
      {
        to: poolAddr,
        data: encodeFunctionData({
          abi: MAPLE_POOL_ABI,
          functionName: "convertToExitAssets",
          args: [query.sharesAmount],
        }),
      },
      {
        to: poolAddr,
        data: encodeFunctionData({ abi: MAPLE_POOL_ABI, functionName: "unrealizedLosses" }),
      },
    ],
    blockNumber,
  );
  const mgrRaw = unwrapCallOutcome(mgrOut, "maple.manager");
  const spotRaw = unwrapCallOutcome(spotOut, "maple.convertToAssets");
  const exitRaw = unwrapCallOutcome(exitOut, "maple.convertToExitAssets");
  const lossesRaw = unwrapCallOutcome(lossesOut, "maple.unrealizedLosses");

  const mgrAddr = getAddress(
    decodeFunctionResult({ abi: MAPLE_POOL_ABI, functionName: "manager", data: mgrRaw }),
  );
  const spotAssets = decodeFunctionResult({
    abi: MAPLE_POOL_ABI,
    functionName: "convertToAssets",
    data: spotRaw,
  });
  const exitAssets = decodeFunctionResult({
    abi: MAPLE_POOL_ABI,
    functionName: "convertToExitAssets",
    data: exitRaw,
  });
  const unrealizedLosses = decodeFunctionResult({
    abi: MAPLE_POOL_ABI,
    functionName: "unrealizedLosses",
    data: lossesRaw,
  });

  const faceValue = exitAssets < spotAssets ? exitAssets : spotAssets;
  if (faceValue === 0n) {
    return errorResponse(
      404,
      "no_fillable_quote",
      "Maple shares convert to zero face value",
      cors,
    );
  }

  let active = false;
  let wmAddr: Address = zeroAddress;
  let globalsAddr: Address = zeroAddress;
  if (!isZeroAddress(mgrAddr)) {
    const [activeOut, wmOut, globalsOut] = await rpc.ethCallBatch(
      [
        {
          to: mgrAddr,
          data: encodeFunctionData({ abi: MAPLE_MANAGER_ABI, functionName: "active" }),
        },
        {
          to: mgrAddr,
          data: encodeFunctionData({
            abi: MAPLE_MANAGER_ABI,
            functionName: "withdrawalManager",
          }),
        },
        {
          to: mgrAddr,
          data: encodeFunctionData({ abi: MAPLE_MANAGER_ABI, functionName: "globals" }),
        },
      ],
      blockNumber,
    );
    const activeRaw = unwrapCallOutcome(activeOut, "maple.active");
    const wmRaw = unwrapCallOutcome(wmOut, "maple.withdrawalManager");
    const globalsRaw = unwrapCallOutcome(globalsOut, "maple.globals");
    active = decodeFunctionResult({
      abi: MAPLE_MANAGER_ABI,
      functionName: "active",
      data: activeRaw,
    });
    wmAddr = getAddress(
      decodeFunctionResult({
        abi: MAPLE_MANAGER_ABI,
        functionName: "withdrawalManager",
        data: wmRaw,
      }),
    );
    globalsAddr = getAddress(
      decodeFunctionResult({
        abi: MAPLE_MANAGER_ABI,
        functionName: "globals",
        data: globalsRaw,
      }),
    );
  }

  const round3Calls: { to: Address; data: Hex }[] = [];
  const queueIdx = !isZeroAddress(wmAddr) ? round3Calls.length : -1;
  if (queueIdx >= 0) {
    round3Calls.push({
      to: wmAddr,
      data: encodeFunctionData({ abi: MAPLE_WM_ABI, functionName: "queue" }),
    });
  }
  const globalsIdx = !isZeroAddress(globalsAddr) ? round3Calls.length : -1;
  if (globalsIdx >= 0) {
    round3Calls.push(
      {
        to: globalsAddr,
        data: encodeFunctionData({
          abi: MAPLE_GLOBALS_ABI,
          functionName: "protocolPaused",
        }),
      },
      {
        to: globalsAddr,
        data: encodeFunctionData({
          abi: MAPLE_GLOBALS_ABI,
          functionName: "isFunctionPaused",
          args: [MAPLE_PROCESS_REDEMPTIONS_SIG],
        }),
      },
    );
  }
  const round3 = round3Calls.length > 0 ? await rpc.ethCallBatch(round3Calls, blockNumber) : [];
  const queueRaw = queueIdx >= 0 ? unwrapCallOutcome(round3[queueIdx], "maple.queue") : null;
  const protoOut = globalsIdx >= 0 ? (round3[globalsIdx] ?? null) : null;
  const fnOut = globalsIdx >= 0 ? (round3[globalsIdx + 1] ?? null) : null;

  let queuePosition = 0n;
  if (queueRaw !== null) {
    const [, lastRequestId] = decodeFunctionResult({
      abi: MAPLE_WM_ABI,
      functionName: "queue",
      data: queueRaw,
    });
    queuePosition = lastRequestId + 1n;
  }

  let protoPaused = false;
  let fnPaused = false;
  if (protoOut !== null) {
    const parsedProto = parseStaticBool(protoOut);
    protoPaused = !parsedProto.ok || parsedProto.value;
  }
  if (fnOut !== null) {
    const parsedFn = parseStaticBool(fnOut);
    fnPaused = parsedFn.ok && parsedFn.value;
  }

  const syntheticClaim: ClaimInfo = {
    owner: query.seller ?? ("0x0000000000000000000000000000000000000001" as Address),
    payoutToken: market.payoutToken,
    faceValue: faceValue.toString(),
    queuePosition: queuePosition.toString(),
    isSafe:
      active &&
      !isZeroAddress(wmAddr) &&
      unrealizedLosses === 0n &&
      !protoPaused &&
      !fnPaused,
    isClaimable: false,
    isClaimed: false,
  };

  const matched = await book.match(
    { claim: syntheticClaim, ticketId: "0", limit: SIMULATE_TOP_N, nowSec },
    { chainId: cfg.chainId, adapter: market.adapter, payoutToken: market.payoutToken },
  );
  if (matched.candidates.length === 0) {
    const splitResp = await tryMultiBidSplit({
      rc,
      mode: "maple",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.sharesAmount,
      totalFaceValue: faceValue,
      startQueuePos: BigInt(syntheticClaim.queuePosition),
      isSafe: syntheticClaim.isSafe,
      seller: query.seller,
    });
    if (splitResp) return splitResp;
    return noQuote(
      "No live bid matches this Maple shares exit",
      matched.bestRejectionReason ?? "no_live_bids",
      cors,
    );
  }

  let bestReject: string | null = null;
  for (const cand of matched.candidates) {
    const liveFilled = await rpc.readFilledFaceValue(cfg.queueRfq, cand.bidHash, blockNumber);
    if (liveFilled > BigInt(cand.filledFace)) {
      ctx.waitUntil(book.setFilledFace(cand.bidHash, liveFilled.toString(), blockNumber));
    }
    if (liveFilled + faceValue > BigInt(cand.bid.maxTotalFace)) {
      bestReject ??= "budget_exceeded";
      continue;
    }
    let payout;
    try {
      payout = quotePayout(faceValue, cand.bid.discountCbp, cfg.protocolFeeCbp);
    } catch {
      bestReject ??= "FeeExceedsPayout";
      continue;
    }
    const data = encodeRequestAndFillMaple(
      query.sharesAmount,
      cand.bid,
      cand.signature,
      payout.sellerPayout,
      "0x",
    );

    if (query.seller) {
      const sim = await rpc.simulateRequestAndFillMaple(
        market.adapter,
        query.seller,
        query.sharesAmount,
        cand.bid,
        cand.signature,
        payout.sellerPayout,
        blockNumber,
      );
      if (!sim.ok) {
        bestReject ??= sim.reason;
        continue;
      }
    }

    return jsonResponse(
      {
        bidHash: cand.bidHash,
        bid: cand.bid,
        signature: cand.signature,
        faceValue: faceValue.toString(),
        grossPayout: payout.grossPayout.toString(),
        fee: payout.fee.toString(),
        sellerPayout: payout.sellerPayout.toString(),
        minSellerPayout: payout.sellerPayout.toString(),
        call: { to: market.adapter, data },
        blockNumber,
        validUntil: cand.bid.deadline,
        simulated: query.seller !== null,
      },
      200,
      cors,
    );
  }

  const splitMapleFallback = await tryMultiBidSplit({
    rc,
    mode: "maple",
    market,
    rpc,
    blockNumber,
    book,
    totalSellAmount: query.sharesAmount,
    totalFaceValue: faceValue,
    startQueuePos: BigInt(syntheticClaim.queuePosition),
    isSafe: syntheticClaim.isSafe,
    seller: query.seller,
  });
  if (splitMapleFallback) return splitMapleFallback;

  return noQuote(
    "No candidate bid passed Maple shares simulation",
    bestReject ?? "simulation_failed",
    cors,
  );
}

async function handleStEthQuote(
  rc: RouteContext,
  query: Extract<QuoteQuery, { mode: "stETH" }>,
  market: AdapterConfig,
  rpc: RpcQuorumClient,
  blockNumber: number,
  book: BidBookStub,
): Promise<Response> {
  const { ctx, cfg, cors, nowSec } = rc;

  if (market.kind !== "lido") {
    return errorResponse(
      422,
      "unsupported_liquid_exit",
      "stETH liquid exit is only supported for LidoWithdrawalAdapter",
      cors,
    );
  }
  if (query.stETHAmount < LIDO_MIN_STETH_PER_REQUEST) {
    return errorResponse(
      422,
      "amount_too_small",
      "stETH amount must be at least 100 wei (LidoWithdrawalAdapter minimum)",
      cors,
    );
  }

  const isBatch = query.stETHAmount > LIDO_MAX_STETH_PER_REQUEST;
  const chunks = isBatch ? computeStEthBatchChunks(query.stETHAmount) : [query.stETHAmount];
  if (!chunks) {
    return errorResponse(
      422,
      "amount_exceeds_batch_cap",
      "stETH batch exit exceeds LidoWithdrawalAdapter cap (20,000 stETH across 20 chunks)",
      cors,
    );
  }
  const queuedTotal = chunks.reduce((acc, c) => acc + c, 0n);
  const maxChunk = chunks[0]!;
  const minChunk = chunks[chunks.length - 1]!;

  const [lastOut, bunkerOut, pausedOut] = await rpc.ethCallBatch(
    [
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId" }) },
      {
        to: cfg.lidoWq,
        data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive" }),
      },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isPaused" }) },
    ],
    blockNumber,
  );
  const lastRaw = unwrapCallOutcome(lastOut, "lido.getLastRequestId");
  const bunkerRaw = unwrapCallOutcome(bunkerOut, "lido.isBunkerModeActive");
  const pausedRaw = unwrapCallOutcome(pausedOut, "lido.isPaused");
  const lastId = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "getLastRequestId",
    data: lastRaw,
  });
  const bunker = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "isBunkerModeActive",
    data: bunkerRaw,
  });
  const paused = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "isPaused",
    data: pausedRaw,
  });
  if (paused) {
    return errorResponse(404, "no_fillable_quote", "Lido withdrawal queue is paused", cors);
  }

  const syntheticClaim: ClaimInfo = {
    owner: query.seller ?? ("0x0000000000000000000000000000000000000001" as Address),
    payoutToken: market.payoutToken,
    faceValue: maxChunk.toString(),
    queuePosition: (lastId + BigInt(chunks.length)).toString(),
    isSafe: !bunker && !paused,
    isClaimable: false,
    isClaimed: false,
  };

  const matched = await book.match(
    { claim: syntheticClaim, ticketId: "0", limit: SIMULATE_TOP_N, nowSec },
    { chainId: cfg.chainId, adapter: market.adapter, payoutToken: market.payoutToken },
  );
  if (matched.candidates.length === 0) {
    const splitResp = await tryMultiBidSplit({
      rc,
      mode: "stETH",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.stETHAmount,
      totalFaceValue: query.stETHAmount,
      startQueuePos: lastId + 1n,
      isSafe: syntheticClaim.isSafe,
      seller: query.seller,
    });
    if (splitResp) return splitResp;
    return noQuote(
      "No live bid matches this stETH exit",
      matched.bestRejectionReason ?? "no_live_bids",
      cors,
    );
  }

  let bestReject: string | null = null;
  for (const cand of matched.candidates) {
    if (isBatch && minChunk < BigInt(cand.bid.minFaceValue)) {
      bestReject ??= "batch_tail_below_min_face";
      continue;
    }
    const liveFilled = await rpc.readFilledFaceValue(cfg.queueRfq, cand.bidHash, blockNumber);
    if (liveFilled > BigInt(cand.filledFace)) {
      ctx.waitUntil(book.setFilledFace(cand.bidHash, liveFilled.toString(), blockNumber));
    }
    if (liveFilled + queuedTotal > BigInt(cand.bid.maxTotalFace)) {
      bestReject ??= "budget_exceeded";
      continue;
    }

    let grossTotal = 0n;
    let feeTotal = 0n;
    let sellerTotal = 0n;
    try {
      for (const c of chunks) {
        const p = quotePayout(c, cand.bid.discountCbp, cfg.protocolFeeCbp);
        grossTotal += p.grossPayout;
        feeTotal += p.fee;
        sellerTotal += p.sellerPayout;
      }
    } catch {
      bestReject ??= "FeeExceedsPayout";
      continue;
    }
    // Account for up to 4 wei stETH share-rounding slack per Lido withdrawal request chunk.
    const slack = STETH_ROUNDING_SLACK_WEI * BigInt(chunks.length);
    const minSellerPayout = sellerTotal > slack ? sellerTotal - slack : 0n;
    const data = isBatch
      ? encodeRequestAndFillStETHBatch(
          query.stETHAmount,
          cand.bid,
          cand.signature,
          minSellerPayout,
          "0x",
        )
      : encodeRequestAndFillStETH(
          query.stETHAmount,
          cand.bid,
          cand.signature,
          minSellerPayout,
          "0x",
        );

    if (query.seller) {
      const sim = isBatch
        ? await rpc.simulateRequestAndFillStETHBatch(
            market.adapter,
            query.seller,
            query.stETHAmount,
            cand.bid,
            cand.signature,
            minSellerPayout,
            blockNumber,
          )
        : await rpc.simulateRequestAndFillStETH(
            market.adapter,
            query.seller,
            query.stETHAmount,
            cand.bid,
            cand.signature,
            minSellerPayout,
            blockNumber,
          );
      if (!sim.ok) {
        bestReject ??= sim.reason;
        continue;
      }
    }

    return jsonResponse(
      {
        bidHash: cand.bidHash,
        bid: cand.bid,
        signature: cand.signature,
        faceValue: queuedTotal.toString(),
        grossPayout: grossTotal.toString(),
        fee: feeTotal.toString(),
        sellerPayout: sellerTotal.toString(),
        minSellerPayout: minSellerPayout.toString(),
        call: { to: market.adapter, data },
        blockNumber,
        validUntil: cand.bid.deadline,
        simulated: query.seller !== null,
      },
      200,
      cors,
    );
  }

  const splitStEthFallback = await tryMultiBidSplit({
    rc,
    mode: "stETH",
    market,
    rpc,
    blockNumber,
    book,
    totalSellAmount: query.stETHAmount,
    totalFaceValue: query.stETHAmount,
    startQueuePos: lastId + 1n,
    isSafe: syntheticClaim.isSafe,
    seller: query.seller,
  });
  if (splitStEthFallback) return splitStEthFallback;

  return noQuote(
    "No candidate bid passed stETH simulation",
    bestReject ?? "simulation_failed",
    cors,
  );
}

async function handleWstEthQuote(
  rc: RouteContext,
  query: Extract<QuoteQuery, { mode: "wstETH" }>,
  market: AdapterConfig,
  rpc: RpcQuorumClient,
  blockNumber: number,
  book: BidBookStub,
): Promise<Response> {
  const { ctx, cfg, cors, nowSec } = rc;

  if (market.kind !== "lido") {
    return errorResponse(
      422,
      "unsupported_liquid_exit",
      "wstETH liquid exit is only supported for LidoWithdrawalAdapter",
      cors,
    );
  }
  if (query.wstETHAmount < LIDO_MIN_STETH_PER_REQUEST) {
    return errorResponse(
      422,
      "amount_too_small",
      "wstETH amount must be at least 100 wei (LidoWithdrawalAdapter minimum)",
      cors,
    );
  }

  const [wstAddrOut, lastOut, bunkerOut, pausedOut] = await rpc.ethCallBatch(
    [
      { to: market.adapter, data: encodeFunctionData({ abi: LIDO_ADAPTER_ABI, functionName: "wstETH" }) },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId" }) },
      {
        to: cfg.lidoWq,
        data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive" }),
      },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isPaused" }) },
    ],
    blockNumber,
  );
  const wstAddr = getAddress(
    decodeFunctionResult({
      abi: LIDO_ADAPTER_ABI,
      functionName: "wstETH",
      data: unwrapCallOutcome(wstAddrOut, "lidoAdapter.wstETH"),
    }),
  );
  const lastId = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "getLastRequestId",
    data: unwrapCallOutcome(lastOut, "lido.getLastRequestId"),
  });
  const bunker = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "isBunkerModeActive",
    data: unwrapCallOutcome(bunkerOut, "lido.isBunkerModeActive"),
  });
  const paused = decodeFunctionResult({
    abi: LIDO_WQ_ABI,
    functionName: "isPaused",
    data: unwrapCallOutcome(pausedOut, "lido.isPaused"),
  });
  if (paused) {
    return errorResponse(404, "no_fillable_quote", "Lido withdrawal queue is paused", cors);
  }

  // Prefer canonical wstETH.getStETHByWstETH; fall back to stEthPerToken for TestnetToken mocks.
  const [byWstOut, rateOut] = await rpc.ethCallBatch(
    [
      {
        to: wstAddr,
        data: encodeFunctionData({
          abi: WSTETH_ABI,
          functionName: "getStETHByWstETH",
          args: [query.wstETHAmount],
        }),
      },
      {
        to: wstAddr,
        data: encodeFunctionData({ abi: WSTETH_ABI, functionName: "stEthPerToken" }),
      },
    ],
    blockNumber,
  );
  let faceValue: bigint;
  if (byWstOut?.ok && byWstOut.data !== "0x") {
    faceValue = decodeFunctionResult({
      abi: WSTETH_ABI,
      functionName: "getStETHByWstETH",
      data: byWstOut.data,
    });
  } else {
    const rate = decodeFunctionResult({
      abi: WSTETH_ABI,
      functionName: "stEthPerToken",
      data: unwrapCallOutcome(rateOut, "wstETH.stEthPerToken"),
    });
    faceValue = (query.wstETHAmount * rate) / 10n ** 18n;
  }
  if (faceValue === 0n) {
    return errorResponse(404, "no_fillable_quote", "wstETH converts to zero stETH face value", cors);
  }
  if (faceValue > LIDO_MAX_STETH_PER_REQUEST) {
    const splitWstResp = await tryMultiBidSplit({
      rc,
      mode: "wstETH",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.wstETHAmount,
      totalFaceValue: faceValue,
      startQueuePos: lastId + 1n,
      isSafe: !bunker && !paused,
      seller: query.seller,
    });
    if (splitWstResp) return splitWstResp;
    return errorResponse(
      422,
      "amount_exceeds_single_request_cap",
      "Converted stETH exceeds single Lido request cap (1,000 stETH); configure multiBidRouter or use stETH batch exit",
      cors,
    );
  }

  const syntheticClaim: ClaimInfo = {
    owner: query.seller ?? ("0x0000000000000000000000000000000000000001" as Address),
    payoutToken: market.payoutToken,
    faceValue: faceValue.toString(),
    queuePosition: (lastId + 1n).toString(),
    isSafe: !bunker && !paused,
    isClaimable: false,
    isClaimed: false,
  };

  const matched = await book.match(
    { claim: syntheticClaim, ticketId: "0", limit: SIMULATE_TOP_N, nowSec },
    { chainId: cfg.chainId, adapter: market.adapter, payoutToken: market.payoutToken },
  );
  if (matched.candidates.length === 0) {
    const splitResp = await tryMultiBidSplit({
      rc,
      mode: "wstETH",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.wstETHAmount,
      totalFaceValue: faceValue,
      startQueuePos: lastId + 1n,
      isSafe: syntheticClaim.isSafe,
      seller: query.seller,
    });
    if (splitResp) return splitResp;
    return noQuote(
      "No live bid matches this wstETH exit",
      matched.bestRejectionReason ?? "no_live_bids",
      cors,
    );
  }

  let bestReject: string | null = null;
  for (const cand of matched.candidates) {
    const liveFilled = await rpc.readFilledFaceValue(cfg.queueRfq, cand.bidHash, blockNumber);
    if (liveFilled > BigInt(cand.filledFace)) {
      ctx.waitUntil(book.setFilledFace(cand.bidHash, liveFilled.toString(), blockNumber));
    }
    if (liveFilled + faceValue > BigInt(cand.bid.maxTotalFace)) {
      bestReject ??= "budget_exceeded";
      continue;
    }
    let payout;
    try {
      payout = quotePayout(faceValue, cand.bid.discountCbp, cfg.protocolFeeCbp);
    } catch {
      bestReject ??= "FeeExceedsPayout";
      continue;
    }
    const minSellerPayout =
      payout.sellerPayout > STETH_ROUNDING_SLACK_WEI
        ? payout.sellerPayout - STETH_ROUNDING_SLACK_WEI
        : 0n;
    const data = encodeRequestAndFillWstETH(
      query.wstETHAmount,
      cand.bid,
      cand.signature,
      minSellerPayout,
      "0x",
    );

    if (query.seller) {
      const sim = await rpc.simulateRequestAndFillWstETH(
        market.adapter,
        query.seller,
        query.wstETHAmount,
        cand.bid,
        cand.signature,
        minSellerPayout,
        blockNumber,
      );
      if (!sim.ok) {
        bestReject ??= sim.reason;
        continue;
      }
    }

    return jsonResponse(
      {
        bidHash: cand.bidHash,
        bid: cand.bid,
        signature: cand.signature,
        faceValue: faceValue.toString(),
        grossPayout: payout.grossPayout.toString(),
        fee: payout.fee.toString(),
        sellerPayout: payout.sellerPayout.toString(),
        minSellerPayout: minSellerPayout.toString(),
        call: { to: market.adapter, data },
        blockNumber,
        validUntil: cand.bid.deadline,
        simulated: query.seller !== null,
      },
      200,
      cors,
    );
  }

  const splitWstFallback = await tryMultiBidSplit({
    rc,
    mode: "wstETH",
    market,
    rpc,
    blockNumber,
    book,
    totalSellAmount: query.wstETHAmount,
    totalFaceValue: faceValue,
    startQueuePos: lastId + 1n,
    isSafe: syntheticClaim.isSafe,
    seller: query.seller,
  });
  if (splitWstFallback) return splitWstFallback;

  return noQuote(
    "No candidate bid passed wstETH simulation",
    bestReject ?? "simulation_failed",
    cors,
  );
}

function isEtherFiTargetPaused(
  pausedOut: EthCallOutcome | undefined,
  untilOut: EthCallOutcome | undefined,
  nowSec: number,
): boolean {
  if (!pausedOut) return true;
  const p = parseStaticBool(pausedOut);
  if (!p.ok || p.value) return true;
  if (!untilOut?.ok || untilOut.data.length !== 66) return true;
  return BigInt(untilOut.data) >= BigInt(nowSec);
}

async function handleWeEthQuote(
  rc: RouteContext,
  query: Extract<QuoteQuery, { mode: "weETH" }>,
  market: AdapterConfig,
  rpc: RpcQuorumClient,
  blockNumber: number,
  book: BidBookStub,
): Promise<Response> {
  const { ctx, cfg, cors, nowSec } = rc;

  if (market.kind !== "etherfi" || !market.weETHRouter) {
    return errorResponse(
      422,
      "unsupported_liquid_exit",
      "weETH liquid exit requires an ether.fi adapter with weETHRouter configured",
      cors,
    );
  }

  const router = market.weETHRouter;
  const [weOut, eOut, lpOut, nftOut] = await rpc.ethCallBatch(
    [
      { to: router, data: encodeFunctionData({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "weETH" }) },
      { to: router, data: encodeFunctionData({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "eETH" }) },
      {
        to: router,
        data: encodeFunctionData({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "liquidityPool" }),
      },
      {
        to: router,
        data: encodeFunctionData({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "withdrawNFT" }),
      },
    ],
    blockNumber,
  );
  const weAddr = getAddress(
    decodeFunctionResult({
      abi: WEETH_EXIT_ROUTER_ABI,
      functionName: "weETH",
      data: unwrapCallOutcome(weOut, "weETHRouter.weETH"),
    }),
  );
  const eAddr = getAddress(
    decodeFunctionResult({
      abi: WEETH_EXIT_ROUTER_ABI,
      functionName: "eETH",
      data: unwrapCallOutcome(eOut, "weETHRouter.eETH"),
    }),
  );
  const lpAddr = getAddress(
    decodeFunctionResult({
      abi: WEETH_EXIT_ROUTER_ABI,
      functionName: "liquidityPool",
      data: unwrapCallOutcome(lpOut, "weETHRouter.liquidityPool"),
    }),
  );
  const nftAddr = getAddress(
    decodeFunctionResult({
      abi: WEETH_EXIT_ROUTER_ABI,
      functionName: "withdrawNFT",
      data: unwrapCallOutcome(nftOut, "weETHRouter.withdrawNFT"),
    }),
  );

  const pausedData = encodeFunctionData({ abi: ETHERFI_PAUSABLE_ABI, functionName: "paused" });
  const untilData = encodeFunctionData({ abi: ETHERFI_PAUSABLE_ABI, functionName: "pausedUntil" });
  const [byWeOut, rateOut, nextIdOut, nftP, nftU, lpP, lpU, eP, eU] = await rpc.ethCallBatch(
    [
      {
        to: weAddr,
        data: encodeFunctionData({
          abi: WEETH_ABI,
          functionName: "getEETHByWeETH",
          args: [query.weETHAmount],
        }),
      },
      { to: weAddr, data: encodeFunctionData({ abi: WEETH_ABI, functionName: "getRate" }) },
      { to: nftAddr, data: encodeFunctionData({ abi: ETHERFI_WQ_ABI, functionName: "nextRequestId" }) },
      { to: nftAddr, data: pausedData },
      { to: nftAddr, data: untilData },
      { to: lpAddr, data: pausedData },
      { to: lpAddr, data: untilData },
      { to: eAddr, data: pausedData },
      { to: eAddr, data: untilData },
    ],
    blockNumber,
  );

  let faceValue: bigint;
  if (byWeOut?.ok && byWeOut.data !== "0x") {
    faceValue = decodeFunctionResult({
      abi: WEETH_ABI,
      functionName: "getEETHByWeETH",
      data: byWeOut.data,
    });
  } else {
    const rate = decodeFunctionResult({
      abi: WEETH_ABI,
      functionName: "getRate",
      data: unwrapCallOutcome(rateOut, "weETH.getRate"),
    });
    faceValue = (query.weETHAmount * rate) / 10n ** 18n;
  }
  if (faceValue === 0n) {
    return errorResponse(404, "no_fillable_quote", "weETH converts to zero eETH face value", cors);
  }

  const nextId = BigInt(
    decodeFunctionResult({
      abi: ETHERFI_WQ_ABI,
      functionName: "nextRequestId",
      data: unwrapCallOutcome(nextIdOut, "etherfi.nextRequestId"),
    }),
  );
  const isSafe =
    !isEtherFiTargetPaused(nftP, nftU, nowSec) &&
    !isEtherFiTargetPaused(lpP, lpU, nowSec) &&
    !isEtherFiTargetPaused(eP, eU, nowSec);

  if (faceValue > UINT96_MAX) {
    const splitResp = await tryMultiBidSplit({
      rc,
      mode: "weETH",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.weETHAmount,
      totalFaceValue: faceValue,
      startQueuePos: nextId,
      isSafe,
      seller: query.seller,
    });
    if (splitResp) return splitResp;
    return errorResponse(
      422,
      "amount_exceeds_single_request_cap",
      "Converted eETH exceeds ether.fi uint96 request ceiling",
      cors,
    );
  }

  const syntheticClaim: ClaimInfo = {
    owner: query.seller ?? ("0x0000000000000000000000000000000000000001" as Address),
    payoutToken: market.payoutToken,
    faceValue: faceValue.toString(),
    queuePosition: nextId.toString(),
    isSafe,
    isClaimable: false,
    isClaimed: false,
  };

  const matched = await book.match(
    { claim: syntheticClaim, ticketId: "0", limit: SIMULATE_TOP_N, nowSec },
    { chainId: cfg.chainId, adapter: market.adapter, payoutToken: market.payoutToken },
  );
  if (matched.candidates.length === 0) {
    const splitResp = await tryMultiBidSplit({
      rc,
      mode: "weETH",
      market,
      rpc,
      blockNumber,
      book,
      totalSellAmount: query.weETHAmount,
      totalFaceValue: faceValue,
      startQueuePos: nextId,
      isSafe,
      seller: query.seller,
    });
    if (splitResp) return splitResp;
    return noQuote(
      "No live bid matches this weETH exit",
      matched.bestRejectionReason ?? "no_live_bids",
      cors,
    );
  }

  let bestReject: string | null = null;
  for (const cand of matched.candidates) {
    const liveFilled = await rpc.readFilledFaceValue(cfg.queueRfq, cand.bidHash, blockNumber);
    if (liveFilled > BigInt(cand.filledFace)) {
      ctx.waitUntil(book.setFilledFace(cand.bidHash, liveFilled.toString(), blockNumber));
    }
    if (liveFilled + faceValue > BigInt(cand.bid.maxTotalFace)) {
      bestReject ??= "budget_exceeded";
      continue;
    }
    let payout;
    try {
      payout = quotePayout(faceValue, cand.bid.discountCbp, cfg.protocolFeeCbp);
    } catch {
      bestReject ??= "FeeExceedsPayout";
      continue;
    }
    const minSellerPayout =
      payout.sellerPayout > STETH_ROUNDING_SLACK_WEI
        ? payout.sellerPayout - STETH_ROUNDING_SLACK_WEI
        : 0n;
    const data = encodeRequestAndFillWeETH(
      query.weETHAmount,
      cand.bid,
      cand.signature,
      minSellerPayout,
      "0x",
    );

    if (query.seller) {
      const sim = await rpc.simulateRequestAndFillWeETH(
        router,
        query.seller,
        query.weETHAmount,
        cand.bid,
        cand.signature,
        minSellerPayout,
        blockNumber,
      );
      if (!sim.ok) {
        bestReject ??= sim.reason;
        continue;
      }
    }

    return jsonResponse(
      {
        bidHash: cand.bidHash,
        bid: cand.bid,
        signature: cand.signature,
        faceValue: faceValue.toString(),
        grossPayout: payout.grossPayout.toString(),
        fee: payout.fee.toString(),
        sellerPayout: payout.sellerPayout.toString(),
        minSellerPayout: minSellerPayout.toString(),
        call: { to: router, data },
        blockNumber,
        validUntil: cand.bid.deadline,
        simulated: query.seller !== null,
      },
      200,
      cors,
    );
  }

  const splitWeFallback = await tryMultiBidSplit({
    rc,
    mode: "weETH",
    market,
    rpc,
    blockNumber,
    book,
    totalSellAmount: query.weETHAmount,
    totalFaceValue: faceValue,
    startQueuePos: nextId,
    isSafe,
    seller: query.seller,
  });
  if (splitWeFallback) return splitWeFallback;

  return noQuote(
    "No candidate bid passed weETH simulation",
    bestReject ?? "simulation_failed",
    cors,
  );
}
