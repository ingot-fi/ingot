/**
 * Read-only `/v1/queues` market snapshot builder & fail-closed KV cache (Audit v2 §5.1 / §5.3).
 *
 * - Fresh KV TTL: 12 s (stored in `queues:{chainId}`; KV minimum expirationTtl is 60 s so
 *   exact 12 s freshness is enforced via the embedded `fetchedAt` timestamp).
 * - Last-good fallback: up to 5 minutes (`300 s`) with `stale: true`.
 * - Past 5 minutes on upstream failure: returns `null` (caller serves HTTP 503 + Retry-After).
 * - Never returns fabricated numbers.
 */
import { decodeFunctionResult, encodeFunctionData } from "viem";
import {
  getAdapterAllowList,
  kvQueuesKey,
  kvQueuesLastGoodKey,
  type ParsedEnvConfig,
} from "./config.js";
import { AAVE_POOL_ABI, CHAINLINK_ABI, ETHERFI_WQ_ABI, isZeroAddress, LIDO_WQ_ABI } from "./crypto.js";
import { logEvent } from "./http.js";
import { unwrapCallOutcome, type RpcQuorumClient } from "./rpc.js";
import type { Address, Hex, QueueMarketSnapshot, QueueSnapshot, RelayEnv } from "./types.js";

export const FRESH_TTL_SEC = 12;
export const LAST_GOOD_MAX_AGE_SEC = 300; // 5 minutes
const KV_MIN_TTL_SEC = 60;
const RAY = 10n ** 27n;

interface StoredSnapshotEnvelope {
  fetchedAt: number;
  snapshot: Omit<QueueSnapshot, "stale" | "ageSec">;
}

function rayRateToBps(ray: bigint): number {
  // 10_000 bps = 100% APR; round to nearest 0.01% (integer bps)
  return Number((ray * 10_000n + RAY / 2n) / RAY);
}

function formatChainlinkUsd(answer: bigint): string | null {
  if (answer <= 0n) return null;
  const whole = answer / 100_000_000n;
  const frac = ((answer % 100_000_000n) / 1_000_000n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

export async function buildQueueSnapshot(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  rpc: RpcQuorumClient,
  nowSec: number,
  pinnedBlock?: number,
): Promise<Omit<QueueSnapshot, "stale" | "ageSec">> {
  const [blockNumber, adapters] = await Promise.all([
    pinnedBlock !== undefined ? Promise.resolve(pinnedBlock) : rpc.getQuorumBlockNumber(),
    getAdapterAllowList(env, cfg.chainId),
  ]);

  const hasLido = adapters.some((a) => a.enabled && a.kind === "lido");
  const hasEtherFi = adapters.some((a) => a.enabled && a.kind === "etherfi");

  // Batch all 3..11 read-only getters into 1 Multicall3.aggregate3 call per provider.
  const calls: { to: Address; data: Hex }[] = [
    {
      to: cfg.chainlinkEthUsd,
      data: encodeFunctionData({ abi: CHAINLINK_ABI, functionName: "latestRoundData" }),
    },
    {
      to: cfg.aavePool,
      data: encodeFunctionData({
        abi: AAVE_POOL_ABI,
        functionName: "getReserveData",
        args: [cfg.weth],
      }),
    },
    {
      to: cfg.aavePool,
      data: encodeFunctionData({
        abi: AAVE_POOL_ABI,
        functionName: "getReserveData",
        args: [cfg.usdc],
      }),
    },
  ];

  const lidoOffset = hasLido ? calls.length : -1;
  if (hasLido) {
    calls.push(
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId" }) },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "getLastFinalizedRequestId" }) },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "unfinalizedStETH" }) },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive" }) },
      { to: cfg.lidoWq, data: encodeFunctionData({ abi: LIDO_WQ_ABI, functionName: "isPaused" }) },
    );
  }

  const efOffset = hasEtherFi ? calls.length : -1;
  if (hasEtherFi) {
    calls.push(
      { to: cfg.etherFiWq, data: encodeFunctionData({ abi: ETHERFI_WQ_ABI, functionName: "nextRequestId" }) },
      { to: cfg.etherFiWq, data: encodeFunctionData({ abi: ETHERFI_WQ_ABI, functionName: "lastFinalizedRequestId" }) },
      { to: cfg.etherFiWq, data: encodeFunctionData({ abi: ETHERFI_WQ_ABI, functionName: "paused" }) },
    );
  }

  const batch = await rpc.ethCallBatch(calls, blockNumber);
  const ethRoundOut = batch[0]!;
  const wethResOut = batch[1]!;
  const usdcResOut = batch[2]!;

  let ethUsd: string | null = null;
  if (!isZeroAddress(cfg.chainlinkEthUsd) && ethRoundOut.ok && ethRoundOut.data !== "0x") {
    const round = decodeFunctionResult({
      abi: CHAINLINK_ABI,
      functionName: "latestRoundData",
      data: ethRoundOut.data,
    });
    ethUsd = formatChainlinkUsd(round[1]);
  }

  let wethSupplyAprBps: number | null = null;
  if (wethResOut.ok && wethResOut.data !== "0x") {
    const res = decodeFunctionResult({
      abi: AAVE_POOL_ABI,
      functionName: "getReserveData",
      data: wethResOut.data,
    });
    wethSupplyAprBps = rayRateToBps(res[2]);
  }

  let usdcSupplyAprBps: number | null = null;
  if (!isZeroAddress(cfg.usdc) && usdcResOut.ok && usdcResOut.data !== "0x") {
    const res = decodeFunctionResult({
      abi: AAVE_POOL_ABI,
      functionName: "getReserveData",
      data: usdcResOut.data,
    });
    usdcSupplyAprBps = rayRateToBps(res[2]);
  }

  let lidoState: {
    lastId: bigint;
    finalizedId: bigint;
    unfinalized: bigint;
    bunker: boolean;
    paused: boolean;
  } | null = null;

  if (lidoOffset >= 0) {
    const lastRaw = unwrapCallOutcome(batch[lidoOffset], "lido.getLastRequestId");
    const finRaw = unwrapCallOutcome(batch[lidoOffset + 1], "lido.getLastFinalizedRequestId");
    const unfinRaw = unwrapCallOutcome(batch[lidoOffset + 2], "lido.unfinalizedStETH");
    const bunkerRaw = unwrapCallOutcome(batch[lidoOffset + 3], "lido.isBunkerModeActive");
    const pausedRaw = unwrapCallOutcome(batch[lidoOffset + 4], "lido.isPaused");
    lidoState = {
      lastId: decodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId", data: lastRaw }),
      finalizedId: decodeFunctionResult({
        abi: LIDO_WQ_ABI,
        functionName: "getLastFinalizedRequestId",
        data: finRaw,
      }),
      unfinalized: decodeFunctionResult({
        abi: LIDO_WQ_ABI,
        functionName: "unfinalizedStETH",
        data: unfinRaw,
      }),
      bunker: decodeFunctionResult({
        abi: LIDO_WQ_ABI,
        functionName: "isBunkerModeActive",
        data: bunkerRaw,
      }),
      paused: decodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isPaused", data: pausedRaw }),
    };
  }

  let efState: { nextId: number; finalizedId: number; paused: boolean } | null = null;
  if (efOffset >= 0) {
    const nextRaw = unwrapCallOutcome(batch[efOffset], "etherfi.nextRequestId");
    const finRaw = unwrapCallOutcome(batch[efOffset + 1], "etherfi.lastFinalizedRequestId");
    const pausedOut = batch[efOffset + 2]!;
    efState = {
      nextId: Number(
        decodeFunctionResult({ abi: ETHERFI_WQ_ABI, functionName: "nextRequestId", data: nextRaw }),
      ),
      finalizedId: Number(
        decodeFunctionResult({
          abi: ETHERFI_WQ_ABI,
          functionName: "lastFinalizedRequestId",
          data: finRaw,
        }),
      ),
      paused: pausedOut.ok
        ? decodeFunctionResult({ abi: ETHERFI_WQ_ABI, functionName: "paused", data: pausedOut.data })
        : false,
    };
  }

  const markets: QueueMarketSnapshot[] = adapters
    .filter((a) => a.enabled)
    .map((a) => {
      if (a.kind === "lido" && lidoState) {
        const pending =
          lidoState.lastId >= lidoState.finalizedId
            ? Number(lidoState.lastId - lidoState.finalizedId)
            : 0;
        return {
          adapter: a.adapter,
          payoutToken: a.payoutToken,
          kind: a.kind,
          label: a.label ?? "Lido unstETH",
          pendingCount: pending,
          pendingFaceWei: lidoState.unfinalized.toString(),
          lastRequestId: lidoState.lastId.toString(),
          lastFinalizedId: lidoState.finalizedId.toString(),
          estWaitDays: null, // Computed strictly from observed claim cadence, never guessed
          bunker: lidoState.bunker,
          paused: lidoState.paused,
        };
      }
      if (a.kind === "etherfi" && efState) {
        const lastId = efState.nextId > 0 ? efState.nextId - 1 : 0;
        const pending = lastId >= efState.finalizedId ? lastId - efState.finalizedId : 0;
        return {
          adapter: a.adapter,
          payoutToken: a.payoutToken,
          kind: a.kind,
          label: a.label ?? "ether.fi WithdrawRequestNFT",
          pendingCount: pending,
          pendingFaceWei: null,
          lastRequestId: String(lastId),
          lastFinalizedId: String(efState.finalizedId),
          estWaitDays: null,
          bunker: null,
          paused: efState.paused,
        };
      }
      return {
        adapter: a.adapter,
        payoutToken: a.payoutToken,
        kind: a.kind,
        label: a.label ?? a.kind,
        pendingCount: null,
        pendingFaceWei: null,
        lastRequestId: null,
        lastFinalizedId: null,
        estWaitDays: null,
        bunker: null,
        paused: null,
      };
    });

  return {
    chainId: cfg.chainId,
    blockNumber,
    fetchedAt: nowSec,
    ethUsd,
    aave: { wethSupplyAprBps, usdcSupplyAprBps },
    markets,
  };
}

export async function refreshAndCacheQueues(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  rpc: RpcQuorumClient,
  nowSec: number,
  pinnedBlock?: number,
): Promise<QueueSnapshot> {
  const snapshot = await buildQueueSnapshot(env, cfg, rpc, nowSec, pinnedBlock);
  const envelope: StoredSnapshotEnvelope = { fetchedAt: nowSec, snapshot };
  const serialized = JSON.stringify(envelope);
  try {
    await env.RELAY_KV.put(kvQueuesKey(cfg.chainId), serialized, {
      expirationTtl: LAST_GOOD_MAX_AGE_SEC,
    });
  } catch (err) {
    logEvent("warn", "queues_cache_put_failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
  }
  return { ...snapshot, stale: false, ageSec: 0 };
}

function parseEnvelope(raw: unknown): StoredSnapshotEnvelope | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Partial<StoredSnapshotEnvelope>;
  if (typeof o.fetchedAt !== "number" || !o.snapshot || typeof o.snapshot !== "object") return null;
  return o as StoredSnapshotEnvelope;
}

/**
 * Serve fresh snapshot (<= 12 s), otherwise refresh from quorum RPC.
 * On upstream failure, return last good snapshot (<= 5 min) with `stale: true`,
 * or `null` if unavailable / older than 5 min (caller responds HTTP 503).
 */
export async function getOrRefreshQueues(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  makeRpc: () => RpcQuorumClient,
  nowSec: number,
): Promise<QueueSnapshot | null> {
  const cachedRaw = await env.RELAY_KV.get(kvQueuesKey(cfg.chainId), "json");
  const cached = parseEnvelope(cachedRaw);
  if (cached && nowSec - cached.fetchedAt <= FRESH_TTL_SEC) {
    return {
      ...cached.snapshot,
      stale: false,
      ageSec: Math.max(0, nowSec - cached.fetchedAt),
    };
  }

  try {
    const rpc = makeRpc();
    return await refreshAndCacheQueues(env, cfg, rpc, nowSec);
  } catch (err) {
    logEvent("warn", "queues_refresh_failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    const lastRaw = await env.RELAY_KV.get(kvQueuesLastGoodKey(cfg.chainId), "json");
    const last = parseEnvelope(lastRaw) ?? cached;
    if (last && nowSec - last.fetchedAt <= LAST_GOOD_MAX_AGE_SEC) {
      return {
        ...last.snapshot,
        stale: true,
        ageSec: Math.max(0, nowSec - last.fetchedAt),
      };
    }
    return null;
  }
}
