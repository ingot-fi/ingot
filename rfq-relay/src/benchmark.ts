/**
 * Hourly mainnet DEX vs Ingot benchmark math, multi-asset venue fetchers, and D1 persistence.
 * Tracks stETH, weETH, syrupUSDC, and syrupUSDT exit discounts vs on-chain redemption NAV.
 *
 * SECURITY INVARIANT (P-07): Read-only public quote fetches only; zero keys or signing.
 */
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { kvBenchLastRunKey, type ParsedEnvConfig } from "./config.js";
import { CBP_DENOM, MAPLE_POOL_ABI, WEETH_ABI } from "./crypto.js";
import { logEvent } from "./http.js";
import type { FetchLike, RpcQuorumClient } from "./rpc.js";
import type {
  Address,
  BenchmarkAsset,
  BenchmarkSizeUnit,
  QueueSnapshot,
  RelayEnv,
} from "./types.js";
import { parseDecimalUint256 } from "./validation.js";

export const BENCH_INTERVAL_SEC = 3600;
export const BENCH_RETENTION_SEC = 30 * 86_400;
export const BENCH_FEE_BPS = 2.0;
export const BENCH_SIZES_ETH = [100, 500, 1000] as const;
export const BENCH_STETH_EXTRA_SIZES_ETH = [5000, 25000] as const;
export const BENCH_WEETH_SIZES_ETH = [100, 1000, 5000, 10000] as const;
export const BENCH_SYRUP_USDC_SIZES_USD = [500_000, 1_000_000, 5_000_000, 10_000_000] as const;
export const BENCH_SYRUP_USDT_SIZES_USD = [1_000_000, 5_000_000] as const;
export const DEFAULT_WAIT_DAYS = 4.0;
export const DEFAULT_VAULT_WAIT_DAYS = 7.0;
export const DEX_FLAG_THRESHOLD_BPS = 500;

const DEX_TIMEOUT_MS = 4500;
const WEI_PER_ETH = 10n ** 18n;
const UNIT_USD6 = 10n ** 6n;
const MAX_QUOTE_RATIO = 100n;

const STETH_MAINNET: Address = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84";
const WETH_MAINNET: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const WEETH_MAINNET: Address = "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee";
const SYRUP_USDC_MAINNET: Address = "0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b";
const USDC_MAINNET: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SYRUP_USDT_MAINNET: Address = "0x356B8d89c1e1239Cbbb9dE4815c39A1474d5BA7D";
const USDT_MAINNET: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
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

export interface MainnetVaultRates {
  weEthRate: bigint | null;
  syrupUsdcRate: bigint | null;
  syrupUsdtRate: bigint | null;
}

export type BenchmarkRunResult =
  | { recorded: false; reason: "interval_not_elapsed" }
  | { recorded: true; rowsInserted: number; rowsPruned: number; waitDays: number };

export function benchmarkSizeUnit(asset: BenchmarkAsset): BenchmarkSizeUnit {
  return asset === "syrupUSDC" || asset === "syrupUSDT" ? "USD" : "ETH";
}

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
  // Exact BigInt division at 1_000_000 scale (0.01 bps) avoids float truncation on large amounts.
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

function toBoundedDiscountBps(navOut: bigint, actualOut: bigint | null): number | null {
  if (actualOut === null || actualOut <= 0n || actualOut > navOut * MAX_QUOTE_RATIO) return null;
  const bps = quoteDiscountBps(navOut, actualOut);
  return Number.isFinite(bps) ? bps : null;
}

async function fetchPairCowDiscountBps(
  sellToken: Address,
  buyToken: Address,
  sellAmount: bigint,
  navOut: bigint,
  fetchFn: FetchLike,
): Promise<number | null> {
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
        sellToken,
        buyToken,
        kind: "sell",
        sellAmountBeforeFee: sellAmount.toString(),
        from: QUOTE_FROM_MAINNET,
        priceQuality: "fast",
      }),
    },
    fetchFn,
  );
  return toBoundedDiscountBps(navOut, extractCowBuyAmount(payload));
}

async function fetchPairKyberDiscountBps(
  sellToken: Address,
  buyToken: Address,
  sellAmount: bigint,
  navOut: bigint,
  fetchFn: FetchLike,
): Promise<number | null> {
  const params = new URLSearchParams({
    tokenIn: sellToken,
    tokenOut: buyToken,
    amountIn: sellAmount.toString(),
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
  return toBoundedDiscountBps(navOut, extractKyberAmountOut(payload));
}

export async function fetchPairDexQuotes(
  sellToken: Address,
  buyToken: Address,
  sellAmount: bigint,
  navOut: bigint,
  fetchFn: FetchLike = defaultFetch,
): Promise<DexQuoteResult> {
  if (sellAmount <= 0n || navOut <= 0n) {
    return { cowDiscountBps: null, kyberDiscountBps: null, bestDexBps: null, dexFlagged: false };
  }
  const [cowDiscountBps, kyberDiscountBps] = await Promise.all([
    fetchPairCowDiscountBps(sellToken, buyToken, sellAmount, navOut, fetchFn),
    fetchPairKyberDiscountBps(sellToken, buyToken, sellAmount, navOut, fetchFn),
  ]);
  const { bestDexBps, dexFlagged } = computeBestDex(cowDiscountBps, kyberDiscountBps);
  return { cowDiscountBps, kyberDiscountBps, bestDexBps, dexFlagged };
}

export async function fetchDexQuotes(
  sizeEth: number,
  fetchFn: FetchLike = defaultFetch,
): Promise<DexQuoteResult> {
  if (!Number.isSafeInteger(sizeEth) || sizeEth <= 0) {
    return { cowDiscountBps: null, kyberDiscountBps: null, bestDexBps: null, dexFlagged: false };
  }
  const faceWei = BigInt(sizeEth) * WEI_PER_ETH;
  return fetchPairDexQuotes(STETH_MAINNET, WETH_MAINNET, faceWei, faceWei, fetchFn);
}

/** Batch-read live NAV conversion rates for weETH, syrupUSDC, and syrupUSDT in one Multicall3 call. */
export async function fetchMainnetVaultRates(
  rpc: RpcQuorumClient,
  blockNumber: number,
): Promise<MainnetVaultRates> {
  try {
    const [weOut, usdcOut, usdtOut] = await rpc.ethCallBatch(
      [
        {
          to: WEETH_MAINNET,
          data: encodeFunctionData({ abi: WEETH_ABI, functionName: "getRate" }),
        },
        {
          to: SYRUP_USDC_MAINNET,
          data: encodeFunctionData({
            abi: MAPLE_POOL_ABI,
            functionName: "convertToAssets",
            args: [UNIT_USD6],
          }),
        },
        {
          to: SYRUP_USDT_MAINNET,
          data: encodeFunctionData({
            abi: MAPLE_POOL_ABI,
            functionName: "convertToAssets",
            args: [UNIT_USD6],
          }),
        },
      ],
      blockNumber,
    );
    const decodeRate = (
      out: typeof weOut,
      fn: "getRate" | "convertToAssets",
    ): bigint | null => {
      if (!out?.ok || out.data === "0x") return null;
      const val =
        fn === "getRate"
          ? decodeFunctionResult({ abi: WEETH_ABI, functionName: "getRate", data: out.data })
          : decodeFunctionResult({
              abi: MAPLE_POOL_ABI,
              functionName: "convertToAssets",
              data: out.data,
            });
      return val > 0n ? val : null;
    };
    return {
      weEthRate: decodeRate(weOut, "getRate"),
      syrupUsdcRate: decodeRate(usdcOut, "convertToAssets"),
      syrupUsdtRate: decodeRate(usdtOut, "convertToAssets"),
    };
  } catch {
    return { weEthRate: null, syrupUsdcRate: null, syrupUsdtRate: null };
  }
}

interface BenchmarkJob {
  asset: BenchmarkAsset;
  sizeNominal: number;
  sellToken: Address;
  buyToken: Address;
  sellAmount: bigint;
  navOut: bigint;
  waitDays: number;
}

function buildRateScaledJobs(
  asset: BenchmarkAsset,
  sizes: readonly number[],
  unitScale: bigint,
  rate: bigint | null,
  sellToken: Address,
  buyToken: Address,
  waitDays: number,
): BenchmarkJob[] {
  if (rate === null || rate <= 0n) return [];
  const jobs: BenchmarkJob[] = [];
  for (const sizeNominal of sizes) {
    const targetNav = BigInt(sizeNominal) * unitScale;
    const sellAmount = (targetNav * unitScale) / rate;
    const navOut = (sellAmount * rate) / unitScale;
    if (sellAmount <= 0n || navOut <= 0n) continue;
    jobs.push({ asset, sizeNominal, sellToken, buyToken, sellAmount, navOut, waitDays });
  }
  return jobs;
}

export async function maybeRecordHourlyBenchmark(
  env: RelayEnv,
  cfg: ParsedEnvConfig,
  snapshot: Pick<QueueSnapshot, "blockNumber" | "ethUsd" | "markets">,
  nowSec: number,
  fetchFn: FetchLike = defaultFetch,
  vaultRates?: MainnetVaultRates,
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

  const jobs: BenchmarkJob[] = BENCH_SIZES_ETH.map((sizeEth) => {
    const wei = BigInt(sizeEth) * WEI_PER_ETH;
    return {
      asset: "stETH",
      sizeNominal: sizeEth,
      sellToken: STETH_MAINNET,
      buyToken: WETH_MAINNET,
      sellAmount: wei,
      navOut: wei,
      waitDays,
    };
  });

  if (vaultRates) {
    for (const sizeEth of BENCH_STETH_EXTRA_SIZES_ETH) {
      const wei = BigInt(sizeEth) * WEI_PER_ETH;
      jobs.push({
        asset: "stETH",
        sizeNominal: sizeEth,
        sellToken: STETH_MAINNET,
        buyToken: WETH_MAINNET,
        sellAmount: wei,
        navOut: wei,
        waitDays,
      });
    }
    jobs.push(
      ...buildRateScaledJobs(
        "weETH",
        BENCH_WEETH_SIZES_ETH,
        WEI_PER_ETH,
        vaultRates.weEthRate,
        WEETH_MAINNET,
        WETH_MAINNET,
        DEFAULT_VAULT_WAIT_DAYS,
      ),
      ...buildRateScaledJobs(
        "syrupUSDC",
        BENCH_SYRUP_USDC_SIZES_USD,
        UNIT_USD6,
        vaultRates.syrupUsdcRate,
        SYRUP_USDC_MAINNET,
        USDC_MAINNET,
        DEFAULT_VAULT_WAIT_DAYS,
      ),
      ...buildRateScaledJobs(
        "syrupUSDT",
        BENCH_SYRUP_USDT_SIZES_USD,
        UNIT_USD6,
        vaultRates.syrupUsdtRate,
        SYRUP_USDT_MAINNET,
        USDT_MAINNET,
        DEFAULT_VAULT_WAIT_DAYS,
      ),
    );
  }

  const stmts: D1PreparedStatement[] = [];
  let flaggedCount = 0;
  let missingDexCount = 0;

  // Fetch in small parallel waves so a single slow upstream cannot stall all 15 multi-asset quotes.
  const WAVE_SIZE = 5;
  const quotes: DexQuoteResult[] = [];
  for (let i = 0; i < jobs.length; i += WAVE_SIZE) {
    const wave = jobs.slice(i, i + WAVE_SIZE);
    const waveQuotes = await Promise.all(
      wave.map((job) =>
        fetchPairDexQuotes(job.sellToken, job.buyToken, job.sellAmount, job.navOut, fetchFn),
      ),
    );
    quotes.push(...waveQuotes);
  }

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    const quote = quotes[i]!;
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
        job.asset,
        job.sizeNominal,
        quote.cowDiscountBps,
        quote.kyberDiscountBps,
        quote.bestDexBps,
        quote.dexFlagged ? 1 : 0,
        job.waitDays,
        ingotAllInBps(8, job.waitDays, feeBps),
        ingotAllInBps(10, job.waitDays, feeBps),
        ingotAllInBps(12, job.waitDays, feeBps),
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
  for (let i = 0; i < jobs.length; i++) {
    rowsInserted += results[i]?.meta.changes ?? 0;
  }
  const rowsPruned = results[jobs.length]?.meta.changes ?? 0;

  logEvent("info", "benchmark_recorded", {
    chainId: cfg.chainId,
    blockNumber: snapshot.blockNumber,
    asset: vaultRates ? "multi" : "stETH",
    waitDays,
    rowsInserted,
    rowsPruned,
    flaggedCount,
    missingDexCount,
  });

  return { recorded: true, rowsInserted, rowsPruned, waitDays };
}
