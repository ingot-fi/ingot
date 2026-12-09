/**
 * Runtime configuration, KV allow-list loading, and maker admission/pause helpers
 * matching Audit v2 §5.3.
 */
import { getAddress } from "viem";
import { bidBookKey } from "./bid-book.js";
import type {
  AdapterConfig,
  Address,
  MakerRecord,
  MakerStatus,
  RelayEnv,
  RelayLimits,
} from "./types.js";

const MAKER_CACHE_TTL_SEC = 60;

export interface ParsedEnvConfig {
  chainId: number;
  queueRfq: Address;
  protocolFeeCbp: bigint;
  lidoWq: Address;
  etherFiWq: Address;
  aavePool: Address;
  weth: Address;
  usdc: Address;
  chainlinkEthUsd: Address;
  lidoAccountingOracle: Address;
  rpcQuorum: number;
  finalityBlocks: number;
  defaultLimits: RelayLimits;
}

export function parseEnvConfig(env: RelayEnv): ParsedEnvConfig {
  const chainId = Number.parseInt(env.CHAIN_ID, 10);
  const protocolFeeCbp = BigInt(env.PROTOCOL_FEE_CBP);
  const rpcQuorum = Math.max(1, Number.parseInt(env.RPC_QUORUM, 10) || 2);
  const finalityBlocks = Math.max(0, Number.parseInt(env.FINALITY_BLOCKS, 10) || 2);
  const minTtlSec = Math.max(1, Number.parseInt(env.DEFAULT_MIN_TTL_SEC, 10) || 15);
  const maxTtlSec = Math.max(minTtlSec + 1, Number.parseInt(env.DEFAULT_MAX_TTL_SEC, 10) || 300);
  const failScorePauseThreshold = Math.max(
    1,
    Number.parseInt(env.FAIL_SCORE_PAUSE_THRESHOLD, 10) || 5,
  );

  return {
    chainId,
    queueRfq: getAddress(env.QUEUE_RFQ_ADDRESS),
    protocolFeeCbp,
    lidoWq: getAddress(env.LIDO_WQ_ADDRESS),
    etherFiWq: getAddress(env.ETHERFI_WQ_ADDRESS),
    aavePool: getAddress(env.AAVE_POOL_ADDRESS),
    weth: getAddress(env.WETH_ADDRESS),
    usdc: getAddress(env.USDC_ADDRESS),
    chainlinkEthUsd: getAddress(env.CHAINLINK_ETH_USD),
    lidoAccountingOracle: getAddress(env.LIDO_ACCOUNTING_ORACLE),
    rpcQuorum,
    finalityBlocks,
    defaultLimits: {
      minTtlSec,
      maxTtlSec,
      defaultMaxLiveBids: 200,
      failScorePauseThreshold,
      reportWindowPauseSec: 90,
    },
  };
}

export function kvAdaptersKey(chainId: number): string {
  return `cfg:adapters:${chainId}`;
}

export function kvLimitsKey(): string {
  return "cfg:limits";
}

export function kvMakerKey(address: Address): string {
  return `maker:${address}`;
}

export function kvQueuesKey(chainId: number): string {
  return `queues:${chainId}`;
}

export function kvQueuesLastGoodKey(chainId: number): string {
  return `queues:${chainId}:last_good`;
}

export function kvBenchLastRunKey(chainId: number): string {
  return `bench:last_run:${chainId}`;
}

export async function getAdapterAllowList(
  env: RelayEnv,
  chainId: number,
): Promise<AdapterConfig[]> {
  let raw: unknown = null;
  if (typeof env.ADAPTERS_JSON === "string" && env.ADAPTERS_JSON.trim() !== "") {
    try {
      raw = JSON.parse(env.ADAPTERS_JSON);
    } catch {
      raw = null;
    }
  }
  if (!Array.isArray(raw)) {
    raw = await env.RELAY_KV.get(kvAdaptersKey(chainId), "json");
  }
  if (!Array.isArray(raw)) return [];
  const out: AdapterConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o["adapter"] === "string" &&
      typeof o["payoutToken"] === "string" &&
      (o["kind"] === "lido" ||
        o["kind"] === "etherfi" ||
        o["kind"] === "erc7540" ||
        o["kind"] === "maple") &&
      typeof o["enabled"] === "boolean"
    ) {
      const entry: AdapterConfig = {
        adapter: getAddress(o["adapter"]),
        payoutToken: getAddress(o["payoutToken"]),
        kind: o["kind"],
        symbol: typeof o["symbol"] === "string" ? o["symbol"] : "WETH",
        decimals: typeof o["decimals"] === "number" ? o["decimals"] : 18,
        enabled: o["enabled"],
      };
      if (typeof o["label"] === "string") entry.label = o["label"];
      if (typeof o["weETHRouter"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(o["weETHRouter"])) {
        entry.weETHRouter = getAddress(o["weETHRouter"]);
      }
      if (
        typeof o["multiBidRouter"] === "string" &&
        /^0x[0-9a-fA-F]{40}$/.test(o["multiBidRouter"])
      ) {
        entry.multiBidRouter = getAddress(o["multiBidRouter"]);
      }
      if (typeof o["aavePool"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(o["aavePool"])) {
        entry.aavePool = getAddress(o["aavePool"]);
      }
      out.push(entry);
    }
  }
  return out;
}

export async function getRelayLimits(
  env: RelayEnv,
  defaults: RelayLimits,
): Promise<RelayLimits> {
  const raw = await env.RELAY_KV.get(kvLimitsKey(), "json");
  if (!raw || typeof raw !== "object") return defaults;
  const o = raw as Record<string, unknown>;
  const pickInt = (k: string, fallback: number, min: number, max: number): number => {
    const v = o[k];
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max) return v;
    return fallback;
  };
  const minTtlSec = pickInt("minTtlSec", defaults.minTtlSec, 1, 120);
  // Hard ceiling 300 s per Audit v2 N-14 (oracle-report option bound)
  const maxTtlSec = Math.max(
    minTtlSec + 1,
    pickInt("maxTtlSec", defaults.maxTtlSec, minTtlSec + 1, 300),
  );
  return {
    minTtlSec,
    maxTtlSec,
    defaultMaxLiveBids: pickInt("defaultMaxLiveBids", defaults.defaultMaxLiveBids, 1, 5000),
    failScorePauseThreshold: pickInt(
      "failScorePauseThreshold",
      defaults.failScorePauseThreshold,
      1,
      100,
    ),
    reportWindowPauseSec: pickInt("reportWindowPauseSec", defaults.reportWindowPauseSec, 15, 600),
  };
}

interface D1MakerRow {
  address: string;
  label: string | null;
  status: MakerStatus;
  max_live_bids: number;
  fail_score: number;
  created_at: number;
}

interface CachedMaker {
  status: MakerStatus;
  maxLiveBids: number;
}

export async function getMakerStatus(
  env: RelayEnv,
  address: Address,
): Promise<{ status: MakerStatus; maxLiveBids: number } | null> {
  const cached = await env.RELAY_KV.get(kvMakerKey(address), "json");
  if (cached && typeof cached === "object") {
    const c = cached as Partial<CachedMaker>;
    if (
      (c.status === "active" || c.status === "paused" || c.status === "revoked") &&
      typeof c.maxLiveBids === "number"
    ) {
      return { status: c.status, maxLiveBids: c.maxLiveBids };
    }
  }

  const row = await env.DB.prepare(
    "SELECT address, label, status, max_live_bids, fail_score, created_at FROM makers WHERE address = ?",
  )
    .bind(address)
    .first<D1MakerRow>();
  if (!row) return null;

  const summary: CachedMaker = { status: row.status, maxLiveBids: row.max_live_bids };
  try {
    await env.RELAY_KV.put(kvMakerKey(address), JSON.stringify(summary), {
      expirationTtl: MAKER_CACHE_TTL_SEC,
    });
  } catch {
    // Advisory read-through cache: never turn a valid D1 admission read into HTTP 500 on KV write error.
  }
  return summary;
}

export async function setMakerStatusAndPurge(
  env: RelayEnv,
  chainId: number,
  address: Address,
  status: MakerStatus,
  maxLiveBids: number,
  nowSec: number,
  failScore?: number,
): Promise<MakerRecord> {
  if (failScore !== undefined) {
    await env.DB.prepare(
      "UPDATE makers SET status = ?, fail_score = ?, max_live_bids = ? WHERE address = ?",
    )
      .bind(status, failScore, maxLiveBids, address)
      .run();
  } else {
    await env.DB.prepare(
      "UPDATE makers SET status = ?, max_live_bids = ? WHERE address = ?",
    )
      .bind(status, maxLiveBids, address)
      .run();
  }

  // Immediate cache update (Audit v2 §5.6)
  await env.RELAY_KV.put(
    kvMakerKey(address),
    JSON.stringify({ status, maxLiveBids }),
    { expirationTtl: MAKER_CACHE_TTL_SEC },
  );

  if (status !== "active") {
    const adapters = await getAdapterAllowList(env, chainId);
    await Promise.allSettled(
      adapters.map((a) =>
        env.BID_BOOK.getByName(bidBookKey(chainId, a.adapter, a.payoutToken)).removeMakerBids(
          address,
        ),
      ),
    );
    await env.DB.prepare(
      "UPDATE bids SET status = 'invalid', updated_at = ? WHERE maker = ? AND status = 'live'",
    )
      .bind(nowSec, address)
      .run();
    await env.MAKER_GATE.getByName(address).clearAllLiveBids();
  }

  const row = await env.DB.prepare(
    "SELECT address, label, status, max_live_bids, fail_score, created_at FROM makers WHERE address = ?",
  )
    .bind(address)
    .first<D1MakerRow>();
  return {
    address,
    label: row?.label ?? null,
    status: row?.status ?? status,
    maxLiveBids: row?.max_live_bids ?? maxLiveBids,
    failScore: row?.fail_score ?? failScore ?? 0,
    createdAt: row?.created_at ?? nowSec,
  };
}
