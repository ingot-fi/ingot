/**
 * Hourly mainnet DEX vs Ingot benchmark math, venue fetchers, and D1 persistence.
 *
 * SECURITY INVARIANT (P-07): Read-only public quote fetches only; zero keys or signing.
 */
import { kvBenchLastRunKey, type ParsedEnvConfig } from "./config.js";
import { CBP_DENOM } from "./crypto.js";
import { logEvent } from "./http.js";
import type { FetchLike } from "./rpc.js";
import type { BenchmarkAsset, QueueSnapshot, RelayEnv } from "./types.js";
import { parseDecimalUint256 } from "./validation.js";

export const BENCH_INTERVAL_SEC = 3600;
export const BENCH_RETENTION_SEC = 30 * 86_400;
export const BENCH_FEE_BPS = 2.0;
export const BENCH_SIZES_ETH = [100, 500, 1000] as const;
export const DEFAULT_WAIT_DAYS = 4.0;
export const DEX_FLAG_THRESHOLD_BPS = 500;

const BENCH_ASSET_STETH: BenchmarkAsset = "stETH";
const DEX_TIMEOUT_MS = 4500;
const WEI_PER_ETH = 10n ** 18n;
const MAX_QUOTE_RATIO = 100n;

const STETH_MAINNET = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84";
const WETH_MAINNET = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const QUOTE_FROM_MAINNET = "0x0000000000000000000000000000000000000001";
const COW_QUOTE_URL = "https://api.cow.fi/mainnet/api/v1/quote";
const KYBER_ROUTES_URL = "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes";

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export interface DexQuoteResult {
  cowDiscountBps: number | null;
  kyberDiscountBps: number | null;
  bestDexBps: number | null;
  dexFlagged: boolean;
}

export type BenchmarkRunResult =
  | { recorded: false; reason: "interval_not_elapsed" }
  | { recorded: true; rowsInserted: number; rowsPruned: number; waitDays: number };

export function ingotAllInBps(
  aprPct: number,
  waitDays: number,
  feeBps = BENCH_FEE_BPS,
): number {
  if (!Number.isFinite(aprPct) || !Number.isFinite(waitDays) || !Number.isFinite(feeBps)) {
    throw new RangeError("ingotAllInBps inputs must be finite numbers");
  }
  const discountCbp = Math.round((aprPct / 100) * (waitDays / 365) * 1_000_000);
  // QueueRFQ fees resolve in integer centi-basis-points (0.01 bps).
  return (discountCbp + Math.round(feeBps * 100)) / 100;
}

export function quoteDiscountBps(faceWei: bigint, outWei: bigint): number {
  if (faceWei <= 0n) {
    throw new RangeError("faceWei must be positive");
  }
  if (outWei < 0n) {
    throw new RangeError("outWei must be non-negative");
  }
  // Exact BigInt division at 1_000_000 scale (0.01 bps) avoids float truncation on large wei amounts.
  const scaled = (faceWei - outWei) * CBP_DENOM;
  const half = faceWei / 2n;
  const cbp = scaled >= 0n ? (scaled + half) / faceWei : (scaled - half) / faceWei;
  return Number(cbp) / 100;
}

export function computeBestDex(
  cowDiscountBps: number | null,
  kyberDiscountBps: number | null,
): { bestDexBps: number | null; dexFlagged: boolean } {
  let bestDexBps: number | null = null;
  if (cowDiscountBps !== null && kyberDiscountBps !== null) {
    bestDexBps = Math.min(cowDiscountBps, kyberDiscountBps);
  } else if (cowDiscountBps !== null) {
    bestDexBps = cowDiscountBps;
  } else if (kyberDiscountBps !== null) {
    bestDexBps = kyberDiscountBps;
  }
  return {
    bestDexBps,
    dexFlagged: bestDexBps !== null && bestDexBps > DEX_FLAG_THRESHOLD_BPS,
  };
}

export function estimateWaitDays(snapshot: Pick<QueueSnapshot, "markets">): number {
  const lido = snapshot.markets.find((m) => m.kind === "lido");
  const est = lido?.estWaitDays ?? null;
  return est !== null && Number.isFinite(est) && est > 0 ? est : DEFAULT_WAIT_DAYS;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  fetchFn: FetchLike,
  timeoutMs = DEX_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(url, { ...init, signal: controller.signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractCowBuyAmount(payload: unknown): bigint | null {
  if (!payload || typeof payload !== "object") return null;
  const quote = (payload as Record<string, unknown>)["quote"];
  if (!quote || typeof quote !== "object") return null;
  const buyAmount = parseDecimalUint256((quote as Record<string, unknown>)["buyAmount"]);
  return buyAmount !== null && buyAmount > 0n ? buyAmount : null;
}

function extractKyberAmountOut(payload: unknown): bigint | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  if (root["code"] !== undefined && root["code"] !== 0) return null;
  const data = root["data"];
  if (!data || typeof data !== "object") return null;
  const summary = (data as Record<string, unknown>)["routeSummary"];
  if (!summary || typeof summary !== "object") return null;
  const amountOut = parseDecimalUint256((summary as Record<string, unknown>)["amountOut"]);
  return amountOut !== null && amountOut > 0n ? amountOut : null;
}

function toBoundedDiscountBps(faceWei: bigint, outWei: bigint | null): number | null {
  if (outWei === null || outWei <= 0n || outWei > faceWei * MAX_QUOTE_RATIO) return null;
  const bps = quoteDiscountBps(faceWei, outWei);
  return Number.isFinite(bps) ? bps : null;
}

async function fetchCowDiscountBps(faceWei: bigint, fetchFn: FetchLike): Promise<number | null> {
  const payload = await fetchJsonWithTimeout(
    COW_QUOTE_URL,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "IngotRelay/1.0",
      },
      body: JSON.stringify({
        sellToken: STETH_MAINNET,
        buyToken: WETH_MAINNET,
        kind: "sell",
        sellAmountBeforeFee: faceWei.toString(),
        from: QUOTE_FROM_MAINNET,
        priceQuality: "fast",
      }),
    },
    fetchFn,
  );
  return toBoundedDiscountBps(faceWei, extractCowBuyAmount(payload));
}

async function fetchKyberDiscountBps(
  faceWei: bigint,
  fetchFn: FetchLike,
): Promise<number | null> {
  const params = new URLSearchParams({
    tokenIn: STETH_MAINNET,
    tokenOut: WETH_MAINNET,
    amountIn: faceWei.toString(),
  });
  const payload = await fetchJsonWithTimeout(
    `${KYBER_ROUTES_URL}?${params.toString()}`,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-client-id": "ingot-relay",
        "user-agent": "IngotRelay/1.0",
      },
    },
    fetchFn,
  );
  return toBoundedDiscountBps(faceWei, extractKyberAmountOut(payload));
}

export async function fetchDexQuotes(
  sizeEth: number,
  fetchFn: FetchLike = defaultFetch,
): Promise<DexQuoteResult> {
  if (!Number.isSafeInteger(sizeEth) || sizeEth <= 0) {
    return { cowDiscountBps: null, kyberDiscountBps: null, bestDexBps: null, dexFlagged: false };
  }
  const faceWei = BigInt(sizeEth) * WEI_PER_ETH;
  const [cowDiscountBps, kyberDiscountBps] = await Promise.all([
    fetchCowDiscountBps(faceWei, fetchFn),
    fetchKyberDiscountBps(faceWei, fetchFn),
  ]);
  const { bestDexBps, dexFlagged } = computeBestDex(cowDiscountBps, kyberDiscountBps);
  return { cowDiscountBps, kyberDiscountBps, bestDexBps, dexFlagged };
}

export async function maybeRecordHourlyBenchmark(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  snapshot: Pick<QueueSnapshot, "blockNumber" | "ethUsd" | "markets">,
  nowSec: number,
  fetchFn: FetchLike = defaultFetch,
): Promise<BenchmarkRunResult> {
  const gateKey = kvBenchLastRunKey(cfg.chainId);
  const lastRunRaw = await env.RELAY_KV.get(gateKey);
  if (lastRunRaw !== null) {
    const lastRun = Number(lastRunRaw);
    if (Number.isFinite(lastRun) && nowSec - lastRun < BENCH_INTERVAL_SEC) {
      return { recorded: false, reason: "interval_not_elapsed" };
    }
  }

  // Write the KV gate before external calls so a failing upstream does not trigger retries every minute.
  await env.RELAY_KV.put(gateKey, String(nowSec), {
    expirationTtl: BENCH_INTERVAL_SEC,
  });

  const waitDays = estimateWaitDays(snapshot);
  const feeBps = Number(cfg.protocolFeeCbp) / 100;
  const ingot8 = ingotAllInBps(8, waitDays, feeBps);
  const ingot10 = ingotAllInBps(10, waitDays, feeBps);
  const ingot12 = ingotAllInBps(12, waitDays, feeBps);

  const stmts: D1PreparedStatement[] = [];
  let flaggedCount = 0;
  let missingDexCount = 0;

  for (const sizeEth of BENCH_SIZES_ETH) {
    const quote = await fetchDexQuotes(sizeEth, fetchFn);
    if (quote.dexFlagged) flaggedCount += 1;
    if (quote.bestDexBps === null) missingDexCount += 1;

    stmts.push(
      env.DB.prepare(
        `INSERT INTO benchmarks (
           chain_id, ts, block_number, asset, size_eth,
           cow_discount_bps, kyber_discount_bps, best_dex_bps, dex_flagged,
           wait_days, ingot_8pct_bps, ingot_10pct_bps, ingot_12pct_bps, eth_usd
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        cfg.chainId,
        nowSec,
        snapshot.blockNumber,
        BENCH_ASSET_STETH,
        sizeEth,
        quote.cowDiscountBps,
        quote.kyberDiscountBps,
        quote.bestDexBps,
        quote.dexFlagged ? 1 : 0,
        waitDays,
        ingot8,
        ingot10,
        ingot12,
        snapshot.ethUsd,
      ),
    );
  }

  const pruneBeforeTs = nowSec - BENCH_RETENTION_SEC;
  stmts.push(
    env.DB.prepare("DELETE FROM benchmarks WHERE chain_id = ? AND ts < ?").bind(
      cfg.chainId,
      pruneBeforeTs,
    ),
  );

  const results = await env.DB.batch(stmts);
  let rowsInserted = 0;
  for (let i = 0; i < BENCH_SIZES_ETH.length; i++) {
    rowsInserted += results[i]?.meta.changes ?? 0;
  }
  const rowsPruned = results[BENCH_SIZES_ETH.length]?.meta.changes ?? 0;

  logEvent("info", "benchmark_recorded", {
    chainId: cfg.chainId,
    blockNumber: snapshot.blockNumber,
    asset: BENCH_ASSET_STETH,
    waitDays,
    rowsInserted,
    rowsPruned,
    flaggedCount,
    missingDexCount,
  });

  return { recorded: true, rowsInserted, rowsPruned, waitDays };
}
