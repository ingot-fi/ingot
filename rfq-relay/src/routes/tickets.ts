import { decodeGetClaimInfo, encodeGetClaimInfo } from "../crypto.js";
import { errorResponse, getClientIp, jsonResponse } from "../http.js";
import type { Address, ClaimInfo, Hex, MakerTicketItem } from "../types.js";
import { parseStrictAddress } from "../validation.js";
import type { RouteContext } from "./context.js";

const DEFAULT_TICKETS_PER_QUERY = 10;
const MAX_TICKETS_PER_QUERY = 15;
const TICKETS_LIMIT_RE = /^[1-9][0-9]*$/;

export async function handleMakerTickets(rc: RouteContext, rawAddress: string): Promise<Response> {
  const { request, url, env, ctx, cors } = rc;

  const rl = await env.RL_READ.limit({ key: `t:${getClientIp(request)}` });
  if (!rl.success) {
    return errorResponse(429, "rate_limited", "Too many requests", {
      ...cors,
      "retry-after": "10",
    });
  }
  const makerAddr = parseStrictAddress(rawAddress);
  if (!makerAddr) {
    return errorResponse(400, "invalid_address", "Maker/recipient address must be EIP-55", cors);
  }
  const statusFilter = url.searchParams.get("status") ?? "claimable";
  if (
    statusFilter !== "claimable" &&
    statusFilter !== "pending" &&
    statusFilter !== "claimed" &&
    statusFilter !== "all"
  ) {
    return errorResponse(
      400,
      "invalid_status",
      "status must be one of claimable, pending, claimed, all",
      cors,
    );
  }
  for (const k of url.searchParams.keys()) {
    if (k !== "status" && k !== "limit") {
      return errorResponse(400, "unknown_query_param", "Unknown query parameter", cors);
    }
  }
  let limit = DEFAULT_TICKETS_PER_QUERY;
  const limitValues = url.searchParams.getAll("limit");
  if (limitValues.length > 1) {
    return errorResponse(400, "invalid_limit", "Duplicate limit query parameter", cors);
  }
  const limitRaw = limitValues[0];
  if (limitRaw !== undefined) {
    if (!TICKETS_LIMIT_RE.test(limitRaw)) {
      return errorResponse(
        400,
        "invalid_limit",
        `limit must be an integer between 1 and ${MAX_TICKETS_PER_QUERY}`,
        cors,
      );
    }
    const parsedLimit = Number(limitRaw);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_TICKETS_PER_QUERY) {
      return errorResponse(
        400,
        "invalid_limit",
        `limit must be an integer between 1 and ${MAX_TICKETS_PER_QUERY}`,
        cors,
      );
    }
    limit = parsedLimit;
  }

  const includePersistedClaimed = statusFilter === "claimed" || statusFilter === "all";
  const rows = await env.DB.prepare(
    includePersistedClaimed
      ? `SELECT tx_hash, log_index, block_number, adapter, ticket_id, payout_token, face, recipient, maker, claimed
         FROM fills
         WHERE (recipient = ? OR maker = ?)
         ORDER BY block_number DESC, log_index DESC
         LIMIT ?`
      : `SELECT tx_hash, log_index, block_number, adapter, ticket_id, payout_token, face, recipient, maker, claimed
         FROM fills
         WHERE (recipient = ? OR maker = ?) AND claimed = 0
         ORDER BY block_number DESC, log_index DESC
         LIMIT ?`,
  )
    .bind(makerAddr, makerAddr, limit)
    .all<{
      tx_hash: Hex;
      log_index: number;
      block_number: number;
      adapter: Address;
      ticket_id: string;
      payout_token: Address;
      face: string;
      recipient: Address;
      maker: Address;
      claimed: number;
    }>();

  const rpc = rc.createRpc();
  const blockNumber = await rpc.getQuorumBlockNumber();

  const uncachedIndices: number[] = [];
  for (let i = 0; i < rows.results.length; i++) {
    if (rows.results[i]!.claimed === 0) uncachedIndices.push(i);
  }

  let batchOutcomes: Awaited<ReturnType<typeof rpc.ethCallBatch>> | null = null;
  if (uncachedIndices.length > 0) {
    try {
      batchOutcomes = await rpc.ethCallBatch(
        uncachedIndices.map((idx) => {
          const r = rows.results[idx]!;
          return { to: r.adapter, data: encodeGetClaimInfo(BigInt(r.ticket_id)) };
        }),
        blockNumber,
      );
    } catch {
      batchOutcomes = null;
    }
  }

  const outcomeByRow = new Map<number, (NonNullable<typeof batchOutcomes>)[number]>();
  if (batchOutcomes) {
    for (let j = 0; j < uncachedIndices.length; j++) {
      const outcome = batchOutcomes[j];
      if (outcome) outcomeByRow.set(uncachedIndices[j]!, outcome);
    }
  }

  const newlyClaimedStmts: D1PreparedStatement[] = [];
  const evaluated = rows.results.map((r, idx): MakerTicketItem => {
    if (r.claimed === 1) {
      return {
        txHash: r.tx_hash,
        logIndex: r.log_index,
        blockNumber: r.block_number,
        adapter: r.adapter,
        ticketId: r.ticket_id,
        payoutToken: r.payout_token,
        face: r.face,
        recipient: r.recipient,
        maker: r.maker,
        onchainStatus: "claimed",
        claimInfo: null,
      };
    }
    let claimInfo: ClaimInfo | null = null;
    let onchainStatus: MakerTicketItem["onchainStatus"] = "unknown";
    const outcome = outcomeByRow.get(idx);
    if (outcome?.ok) {
      try {
        claimInfo = decodeGetClaimInfo(outcome.data);
        if (claimInfo.isClaimed) {
          onchainStatus = "claimed";
          newlyClaimedStmts.push(
            env.DB.prepare(
              "UPDATE fills SET claimed = 1 WHERE tx_hash = ? AND log_index = ?",
            ).bind(r.tx_hash, r.log_index),
          );
        } else if (claimInfo.isClaimable) {
          onchainStatus = "claimable";
        } else {
          onchainStatus = "pending";
        }
      } catch {
        onchainStatus = "unknown";
      }
    }
    return {
      txHash: r.tx_hash,
      logIndex: r.log_index,
      blockNumber: r.block_number,
      adapter: r.adapter,
      ticketId: r.ticket_id,
      payoutToken: r.payout_token,
      face: r.face,
      recipient: r.recipient,
      maker: r.maker,
      onchainStatus,
      claimInfo,
    };
  });

  if (newlyClaimedStmts.length > 0) {
    ctx.waitUntil(env.DB.batch(newlyClaimedStmts));
  }

  const items = evaluated.filter(
    (item) => statusFilter === "all" || item.onchainStatus === statusFilter,
  );

  return jsonResponse(
    {
      address: makerAddr,
      filter: statusFilter,
      blockNumber,
      notice: "Advisory feed only; maker auto-claimer must verify claim status on chain.",
      tickets: items,
    },
    200,
    cors,
  );
}
