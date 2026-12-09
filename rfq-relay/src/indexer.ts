/**
 * Scheduled 1-minute indexer & oracle-report safety watcher (Audit v2 §5, §5.6, N-14).
 *
 * Responsibilities:
 *  1. Detect reorgs across `indexed_blocks`, roll back reorged `fills`, recompute
 *     `filled_face`, and restore still-live bids back into D1 and `BidBook`.
 *  2. Advance `cursor` up to `latestBlock - finalityBlocks` (2-block finality),
 *     applying `BidFilled`, `NonceCancelled`, and `MinNonceUpdated` logs to D1,
 *     `BidBook`, and `MakerGate`.
 *  3. Check Lido bunker mode / pause / AccountingOracle report submission window (N-14)
 *     and pause Lido `BidBook` instances automatically.
 *  4. Refresh `/v1/queues` KV snapshot proactively.
 */
import { decodeFunctionResult, encodeFunctionData, zeroHash } from "viem";
import { fetchMainnetVaultRates, maybeRecordHourlyBenchmark } from "./benchmark.js";
import { bidBookKey } from "./bid-book.js";
import { getAdapterAllowList, getRelayLimits, type ParsedEnvConfig } from "./config.js";
import {
  decodeRfqLog,
  isZeroAddress,
  LIDO_ORACLE_ABI,
  LIDO_WQ_ABI,
  TOPIC_BID_FILLED,
  TOPIC_MIN_NONCE_UPDATED,
  TOPIC_NONCE_CANCELLED,
} from "./crypto.js";
import { logEvent } from "./http.js";
import { refreshAndCacheQueues } from "./queues.js";
import type { FetchLike, RpcQuorumClient } from "./rpc.js";
import type {
  AdapterConfig,
  Address,
  BidHash,
  Hex,
  QueueBidInput,
  QueueSnapshot,
  RelayEnv,
  StoredBid,
} from "./types.js";

// Cap per-tick catch-up at 50 blocks (toBlock - fromBlock <= 49) so strict RPC log-range limits never deadlock sync.
const MAX_BLOCKS_PER_TICK = 50;
const REORG_LOOKBACK = 8;

interface CursorRow {
  chain_id: number;
  last_block: number;
  last_block_hash: string;
}

interface IndexedBlockRow {
  block_number: number;
  block_hash: string;
}

interface D1BidFull {
  bid_hash: string;
  chain_id: number;
  maker: string;
  recipient: string;
  adapter: string;
  payout_token: string;
  discount_cbp: number;
  max_queue_pos: string;
  min_face: string;
  max_face: string;
  max_total_face: string;
  filled_face: string;
  deadline: number;
  nonce: string;
  require_safe: number;
  allow_claimable: number;
  use_callback: number;
  signature: string;
  status: string;
  received_at: number;
  updated_at: number;
}

export interface IndexerSummary {
  reorgRolledBackFrom: number | null;
  fromBlock: number | null;
  toBlock: number | null;
  fillsProcessed: number;
  noncesProcessed: number;
  lidoPausedBunker: boolean;
  lidoPausedOracle: boolean;
  queuesRefreshed: boolean;
}

function rowToStoredBid(row: D1BidFull, filledFace: string): StoredBid {
  const bid: QueueBidInput = {
    maker: row.maker as Address,
    recipient: row.recipient as Address,
    adapter: row.adapter as Address,
    payoutToken: row.payout_token as Address,
    discountCbp: row.discount_cbp,
    maxQueuePos: row.max_queue_pos,
    minFaceValue: row.min_face,
    maxFaceValue: row.max_face,
    maxTotalFace: row.max_total_face,
    deadline: row.deadline,
    nonce: row.nonce,
    requireSafe: row.require_safe === 1,
    allowClaimable: row.allow_claimable === 1,
    useCallback: row.use_callback === 1,
  };
  return {
    bidHash: row.bid_hash.toLowerCase() as BidHash,
    chainId: row.chain_id,
    bid,
    signature: row.signature as Hex,
    filledFace,
    status: "live",
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Check recent `indexed_blocks` against canonical quorum headers.
 * If a hash mismatch is found, delete reorged fills from `forkBlock` onward,
 * recompute `filled_face` for affected bids, and restore unexpired bids to `BidBook`.
 */
export async function detectAndHandleReorg(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  rpc: RpcQuorumClient,
  nowSec: number,
): Promise<{ rolledBackFrom: number | null; newCursorBlock: number | null; newCursorHash: Hex | null }> {
  const recent = await env.DB.prepare(
    "SELECT block_number, block_hash FROM indexed_blocks WHERE chain_id = ? ORDER BY block_number DESC LIMIT ?",
  )
    .bind(cfg.chainId, REORG_LOOKBACK)
    .all<IndexedBlockRow>();

  if (recent.results.length === 0) {
    return { rolledBackFrom: null, newCursorBlock: null, newCursorHash: null };
  }

  let forkBlock: number | null = null;
  let lastGood: IndexedBlockRow | null = null;

  // Walk newest -> oldest to find lowest mismatched block inside lookback window.
  for (const row of recent.results) {
    const hdr = await rpc.getBlockHeader(row.block_number);
    if (hdr.hash.toLowerCase() !== row.block_hash.toLowerCase()) {
      forkBlock = row.block_number;
    } else if (forkBlock !== null) {
      lastGood = row;
      break;
    } else {
      // Latest indexed block still matches canonical chain — no reorg.
      return { rolledBackFrom: null, newCursorBlock: null, newCursorHash: null };
    }
  }

  if (forkBlock === null) {
    return { rolledBackFrom: null, newCursorBlock: null, newCursorHash: null };
  }

  const rollbackFrom = lastGood ? lastGood.block_number + 1 : forkBlock;

  const affected = await env.DB.prepare(
    "SELECT DISTINCT bid_hash FROM fills WHERE block_number >= ?",
  )
    .bind(rollbackFrom)
    .all<{ bid_hash: string }>();

  await env.DB.batch([
    env.DB.prepare("DELETE FROM fills WHERE block_number >= ?").bind(rollbackFrom),
    env.DB.prepare("DELETE FROM indexed_blocks WHERE chain_id = ? AND block_number >= ?").bind(
      cfg.chainId,
      rollbackFrom,
    ),
  ]);

  // Recompute filled_face from surviving fills and restore unexpired bids (Audit v2 §5.6)
  for (const item of affected.results) {
    const bidHash = item.bid_hash.toLowerCase() as BidHash;
    const surviving = await env.DB.prepare("SELECT face FROM fills WHERE bid_hash = ?")
      .bind(bidHash)
      .all<{ face: string }>();
    let total = 0n;
    for (const s of surviving.results) total += BigInt(s.face);

    const row = await env.DB.prepare("SELECT * FROM bids WHERE bid_hash = ?")
      .bind(bidHash)
      .first<D1BidFull>();
    if (!row) continue;

    const maxTotal = BigInt(row.max_total_face);
    const shouldRestore =
      (row.status === "filled" || row.status === "live") &&
      row.deadline > nowSec &&
      total < maxTotal;
    const nextStatus = shouldRestore
      ? "live"
      : total >= maxTotal
        ? "filled"
        : row.deadline <= nowSec && row.status === "live"
          ? "expired"
          : row.status;

    await env.DB.prepare(
      "UPDATE bids SET filled_face = ?, status = ?, updated_at = ? WHERE bid_hash = ?",
    )
      .bind(total.toString(), nextStatus, nowSec, bidHash)
      .run();

    if (shouldRestore) {
      const stored = rowToStoredBid(row, total.toString());
      const book = env.BID_BOOK.getByName(
        bidBookKey(cfg.chainId, stored.bid.adapter, stored.bid.payoutToken),
      );
      await book.restoreBid(stored, nowSec);
      await env.MAKER_GATE.getByName(stored.bid.maker).reserveBidSlot(
        bidHash,
        stored.bid.deadline,
        1_000_000, // already admitted before reorg
        nowSec,
      );
    }
  }

  if (lastGood) {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO cursor (chain_id, last_block, last_block_hash) VALUES (?, ?, ?)",
    )
      .bind(cfg.chainId, lastGood.block_number, lastGood.block_hash)
      .run();
    return {
      rolledBackFrom: rollbackFrom,
      newCursorBlock: lastGood.block_number,
      newCursorHash: lastGood.block_hash as Hex,
    };
  }

  const prevNum = Math.max(0, rollbackFrom - 1);
  const prevHdr = await rpc.getBlockHeader(prevNum);
  await env.DB.prepare(
    "INSERT OR REPLACE INTO cursor (chain_id, last_block, last_block_hash) VALUES (?, ?, ?)",
  )
    .bind(cfg.chainId, prevHdr.number, prevHdr.hash)
    .run();
  return {
    rolledBackFrom: rollbackFrom,
    newCursorBlock: prevHdr.number,
    newCursorHash: prevHdr.hash,
  };
}

async function syncLidoSafetyPauses(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  rpc: RpcQuorumClient,
  lidoAdapters: readonly AdapterConfig[],
  blockNumber: number,
  reportPauseSec: number,
  nowMs: number,
): Promise<{ bunker: boolean; oracle: boolean }> {
  if (lidoAdapters.length === 0) return { bunker: false, oracle: false };

  const checkOracle = !isZeroAddress(cfg.lidoAccountingOracle);
  const calls: { to: Address; data: Hex }[] = [
    {
      to: cfg.lidoWq,
      data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive" }),
    },
    { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isPaused" }) },
  ];
  if (checkOracle) {
    calls.push({
      to: cfg.lidoAccountingOracle,
      data: encodeFunctionData({ abi: LIDO_ORACLE_ABI, functionName: "getProcessingState" }),
    });
  }
  const batch = await rpc.ethCallBatch(calls, blockNumber);
  const bunkerOut = batch[0];
  const pausedOut = batch[1];
  const oracleOut = checkOracle ? batch[2] : undefined;
  if (!bunkerOut || !pausedOut) {
    return { bunker: false, oracle: false };
  }

  const bunker =
    (bunkerOut.ok &&
      bunkerOut.data !== "0x" &&
      decodeFunctionResult({
        abi: LIDO_WQ_ABI,
        functionName: "isBunkerModeActive",
        data: bunkerOut.data,
      })) ||
    (pausedOut.ok &&
      pausedOut.data !== "0x" &&
      decodeFunctionResult({
        abi: LIDO_WQ_ABI,
        functionName: "isPaused",
        data: pausedOut.data,
      }));

  let oracleInProgress = false;
  if (oracleOut?.ok && oracleOut.data !== "0x") {
    const st = decodeFunctionResult({
      abi: LIDO_ORACLE_ABI,
      functionName: "getProcessingState",
      data: oracleOut.data,
    });
    const mainDataHash = st[2];
    const mainSubmitted = st[3];
    const extraSubmitted = st[6];
    // Pause during active AccountingOracle report window, including zero-extra-data and pre-submission consensus.
    oracleInProgress =
      (mainSubmitted && !extraSubmitted) || (mainDataHash !== zeroHash && !mainSubmitted);
  }

  const pauseUntilMs = nowMs + reportPauseSec * 1000;
  await Promise.all(
    lidoAdapters.map(async (a) => {
      const book = env.BID_BOOK.getByName(bidBookKey(cfg.chainId, a.adapter, a.payoutToken));
      if (bunker) await book.pause("bunker", nowMs + 180_000);
      else await book.unpause("bunker");

      if (oracleInProgress) await book.pause("oracle-report", pauseUntilMs);
      else await book.unpause("oracle-report");
    }),
  );

  return { bunker, oracle: oracleInProgress };
}

export async function runScheduledSync(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  rpc: RpcQuorumClient,
  nowSec = Math.floor(Date.now() / 1000),
  benchFetch?: FetchLike,
): Promise<IndexerSummary> {
  const [latestBlock, adapters, limits] = await Promise.all([
    rpc.getQuorumBlockNumber(),
    getAdapterAllowList(env, cfg.chainId),
    getRelayLimits(env, cfg.defaultLimits),
  ]);

  const safeHead = Math.max(0, latestBlock - cfg.finalityBlocks);
  const reorg = await detectAndHandleReorg(env, cfg, rpc, nowSec);

  let cursor = await env.DB.prepare(
    "SELECT chain_id, last_block, last_block_hash FROM cursor WHERE chain_id = ?",
  )
    .bind(cfg.chainId)
    .first<CursorRow>();

  let fillsProcessed = 0;
  let noncesProcessed = 0;
  let fromBlock: number | null = null;
  let toBlock: number | null = null;

  if (!cursor) {
    // First boot: initialize cursor at safeHead so we don't scan from genesis.
    const hdr = await rpc.getBlockHeader(safeHead);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR REPLACE INTO cursor (chain_id, last_block, last_block_hash) VALUES (?, ?, ?)",
      ).bind(cfg.chainId, hdr.number, hdr.hash),
      env.DB.prepare(
        "INSERT OR REPLACE INTO indexed_blocks (chain_id, block_number, block_hash) VALUES (?, ?, ?)",
      ).bind(cfg.chainId, hdr.number, hdr.hash),
    ]);
  } else if (safeHead > cursor.last_block) {
    fromBlock = cursor.last_block + 1;
    toBlock = Math.min(safeHead, fromBlock + MAX_BLOCKS_PER_TICK - 1);

    const logs = await rpc.getLogs(cfg.queueRfq, fromBlock, toBlock, [
      [TOPIC_BID_FILLED, TOPIC_NONCE_CANCELLED, TOPIC_MIN_NONCE_UPDATED],
    ]);
    const fillBlockHashes = new Map<number, Hex>();

    for (const log of logs) {
      if (log.removed) continue;
      const ev = decodeRfqLog(log.topics, log.data);
      if (!ev) continue;

      if (ev.kind === "BidFilled") {
        fillBlockHashes.set(log.blockNumber, log.blockHash);
        // Resolve ticket recipient from bids table if known (falls back to maker)
        const bidRow = await env.DB.prepare(
          "SELECT recipient, filled_face, max_total_face FROM bids WHERE bid_hash = ?",
        )
          .bind(ev.bidHash)
          .first<{ recipient: string; filled_face: string; max_total_face: string }>();
        const ticketRecipient = (bidRow?.recipient as Address | undefined) ?? ev.maker;

        const ins = await env.DB.prepare(
          `INSERT OR IGNORE INTO fills (
             tx_hash, log_index, block_number, block_hash, bid_hash, maker, recipient,
             seller, payout_recipient, adapter, ticket_id, payout_token,
             face, gross, seller_payout, fee, claimed
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
          .bind(
            log.transactionHash,
            log.logIndex,
            log.blockNumber,
            log.blockHash,
            ev.bidHash,
            ev.maker,
            ticketRecipient,
            ev.seller,
            ev.payoutRecipient,
            ev.adapter,
            ev.ticketId,
            ev.payoutToken,
            ev.faceValue,
            ev.grossPayout,
            ev.sellerPayout,
            ev.protocolFee,
          )
          .run();

        // Only mutate bid budget if this (tx_hash, log_index) was not already indexed
        if ((ins.meta.changes ?? 0) > 0) {
          fillsProcessed += 1;
          let d1Exhausted = false;
          if (bidRow) {
            const nextFilled = BigInt(bidRow.filled_face) + BigInt(ev.faceValue);
            d1Exhausted = nextFilled >= BigInt(bidRow.max_total_face);
            await env.DB.prepare(
              "UPDATE bids SET filled_face = ?, status = CASE WHEN ? = 1 THEN 'filled' ELSE status END, updated_at = ? WHERE bid_hash = ?",
            )
              .bind(nextFilled.toString(), d1Exhausted ? 1 : 0, nowSec, ev.bidHash)
              .run();
          }
          const book = env.BID_BOOK.getByName(
            bidBookKey(cfg.chainId, ev.adapter, ev.payoutToken),
          );
          const res = await book.onFill(ev.bidHash, ev.faceValue, log.blockNumber);
          if (res.exhausted || d1Exhausted) {
            await env.MAKER_GATE.getByName(ev.maker).releaseBidSlots([ev.bidHash]);
          }
          await env.MAKER_GATE.getByName(ev.maker).resetFailScore();
        }
      } else if (ev.kind === "NonceCancelled") {
        noncesProcessed += 1;
        const removed: BidHash[] = [];
        for (const a of adapters) {
          const r = await env.BID_BOOK.getByName(
            bidBookKey(cfg.chainId, a.adapter, a.payoutToken),
          ).onNonce(ev.maker, { kind: "cancel", nonce: ev.nonce });
          removed.push(...r);
        }
        await env.DB.prepare(
          "UPDATE bids SET status = 'cancelled', updated_at = ? WHERE maker = ? AND nonce = ? AND status = 'live'",
        )
          .bind(nowSec, ev.maker, ev.nonce)
          .run();
        if (removed.length > 0) {
          await env.MAKER_GATE.getByName(ev.maker).releaseBidSlots(removed);
        }
      } else if (ev.kind === "MinNonceUpdated") {
        noncesProcessed += 1;
        const minVal = BigInt(ev.newMinValidNonce);
        const removed: BidHash[] = [];
        for (const a of adapters) {
          const r = await env.BID_BOOK.getByName(
            bidBookKey(cfg.chainId, a.adapter, a.payoutToken),
          ).onNonce(ev.maker, { kind: "min", value: ev.newMinValidNonce });
          removed.push(...r);
        }
        // D1 stores nonce as decimal TEXT, so compare in BigInt cleanly for exact uint256 ordering
        const liveRows = await env.DB.prepare(
          "SELECT bid_hash, nonce FROM bids WHERE maker = ? AND status = 'live'",
        )
          .bind(ev.maker)
          .all<{ bid_hash: string; nonce: string }>();
        const stmts: D1PreparedStatement[] = [];
        for (const lr of liveRows.results) {
          if (BigInt(lr.nonce) < minVal) {
            stmts.push(
              env.DB.prepare(
                "UPDATE bids SET status = 'cancelled', updated_at = ? WHERE bid_hash = ?",
              ).bind(nowSec, lr.bid_hash),
            );
          }
        }
        if (stmts.length > 0) await env.DB.batch(stmts);
        if (removed.length > 0) {
          await env.MAKER_GATE.getByName(ev.maker).releaseBidSlots(removed);
        }
      }
    }

    const headerFrom = Math.max(fromBlock, toBlock - REORG_LOOKBACK + 1);
    const headerNums: number[] = [];
    for (let b = headerFrom; b <= toBlock; b++) headerNums.push(b);
    const hashMap = await rpc.getBlockHashes(headerNums, latestBlock);
    const headHash = hashMap.get(toBlock) ?? (await rpc.getBlockHeader(toBlock)).hash;

    const blocksToPersist = new Map<number, Hex>();
    for (const [b, h] of hashMap) {
      blocksToPersist.set(b, h);
    }
    blocksToPersist.set(toBlock, headHash);
    // Preserve exact log.blockHash for BidFilled blocks so a mid-sync reorg is caught next tick.
    for (const [blockNum, blockHash] of fillBlockHashes) {
      blocksToPersist.set(blockNum, blockHash);
    }

    const blockStmts: D1PreparedStatement[] = [
      env.DB.prepare(
        "INSERT OR REPLACE INTO cursor (chain_id, last_block, last_block_hash) VALUES (?, ?, ?)",
      ).bind(cfg.chainId, toBlock, headHash),
    ];
    for (const [blockNum, blockHash] of blocksToPersist) {
      blockStmts.push(
        env.DB.prepare(
          "INSERT OR REPLACE INTO indexed_blocks (chain_id, block_number, block_hash) VALUES (?, ?, ?)",
        ).bind(cfg.chainId, blockNum, blockHash),
      );
    }
    blockStmts.push(
      env.DB.prepare(
        "DELETE FROM indexed_blocks WHERE chain_id = ? AND block_number < ?",
      ).bind(cfg.chainId, toBlock - REORG_LOOKBACK * 2),
    );
    await env.DB.batch(blockStmts);
  }

  const lidoAdapters = adapters.filter((a) => a.enabled && a.kind === "lido");
  const lidoSafety = await syncLidoSafetyPauses(
    env,
    cfg,
    rpc,
    lidoAdapters,
    latestBlock,
    limits.reportWindowPauseSec,
    nowSec * 1000,
  );

  let queuesRefreshed = false;
  let queueSnapshot: QueueSnapshot | null = null;
  try {
    queueSnapshot = await refreshAndCacheQueues(env, cfg, rpc, nowSec, latestBlock);
    queuesRefreshed = true;
  } catch (err) {
    logEvent("warn", "cron_queues_refresh_failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    queuesRefreshed = false;
  }

  if (queueSnapshot && cfg.chainId === 1) {
    try {
      const vaultRates = await fetchMainnetVaultRates(rpc, latestBlock);
      await maybeRecordHourlyBenchmark(env, cfg, queueSnapshot, nowSec, benchFetch, vaultRates);
    } catch (err) {
      logEvent("warn", "cron_benchmark_failed", {
        reason: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  const summary: IndexerSummary = {
    reorgRolledBackFrom: reorg.rolledBackFrom,
    fromBlock,
    toBlock,
    fillsProcessed,
    noncesProcessed,
    lidoPausedBunker: lidoSafety.bunker,
    lidoPausedOracle: lidoSafety.oracle,
    queuesRefreshed,
  };
  logEvent("info", "cron_sync", { ...summary });
  return summary;
}
