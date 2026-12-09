export const RELAY_BASE = "https://relay.ingot.fi";
export const SEPOLIA_GENESIS_TX =
  "0xcef9658afd4c763892b5cfd10056093a30077a65bf877be46a38b103c051bef4";
export const SEPOLIA_GENESIS_URL = `https://sepolia.etherscan.io/tx/${SEPOLIA_GENESIS_TX}`;
export const SEPOLIA_APP_URL = "/app/?net=sepolia#exit";

export const CBP_DENOM = 1_000_000n;
export const PROTOCOL_FEE_CBP = 200n; // 0.02%
export const DEFAULT_ETH_SPREAD_PCT = 2.0;
export const DEFAULT_USD_SPREAD_PCT = 5.0;
export const FALLBACK_ETH_APR_PCT = 3.5; // Mirrors Aave v3 WETH ~1.5% + 2.0% carry spread
export const FALLBACK_USD_APR_PCT = 8.1; // Mirrors Aave v3 USDC ~3.1% + 5.0% carry spread

export type BenchmarkAssetKey = "stETH" | "weETH" | "syrupUSDC" | "syrupUSDT";

export interface LiveBenchmarkRow {
  asset: BenchmarkAssetKey;
  sizeNominal: number;
  sizeUnit: "ETH" | "USD";
  bestDexBps: number | null;
  cowBps: number | null;
  kyberBps: number | null;
  ingot8pctBps: number | null;
  ingot10pctBps: number | null;
  waitDays: number;
}

export interface LiveRelayData {
  relayOnline: boolean;
  blockNumber: number | null;
  ethUsd: number | null;
  aaveWethAprPct: number | null;
  aaveUsdcAprPct: number | null;
  lidoPendingCount: number | null;
  lidoPendingEth: number | null;
  benchmarks: LiveBenchmarkRow[];
  assetBenchmarks: Record<BenchmarkAssetKey, LiveBenchmarkRow[]>;
  benchmarkBlock: number | null;
}

/** Exact QueueRFQ all-in exit cost (maker discount + protocol fee) in basis points. */
export function computeIngotAllInBps(
  aprPct: number,
  waitDays: number,
  feeCbp = Number(PROTOCOL_FEE_CBP),
): number {
  if (!Number.isFinite(aprPct) || !Number.isFinite(waitDays)) return 0;
  const discountCbp = Math.round((aprPct / 100) * (waitDays / 365) * 1_000_000);
  return (discountCbp + feeCbp) / 100;
}

/** Exact integer payout formula matching QueueRFQ.quotePayout (floor gross, ceil fee). */
export function computeExitQuote(
  faceEth: number,
  waitDays: number,
  aprPct = FALLBACK_ETH_APR_PCT,
) {
  const safeFace = Number.isFinite(faceEth) && faceEth > 0 ? Math.min(faceEth, 100_000) : 0;
  const safeDays = Number.isFinite(waitDays) && waitDays >= 0 ? Math.min(waitDays, 60) : 0;
  const faceWei = BigInt(Math.round(safeFace * 1e6)) * 10n ** 12n;
  const discountCbp = BigInt(Math.round((aprPct / 100) * (safeDays / 365) * 1_000_000));
  const grossWei = (faceWei * (CBP_DENOM - discountCbp)) / CBP_DENOM;
  const feeWei = (faceWei * PROTOCOL_FEE_CBP + CBP_DENOM - 1n) / CBP_DENOM;
  const sellerWei = grossWei > feeWei ? grossWei - feeWei : 0n;
  const discountWei = faceWei - grossWei;

  const toEth = (w: bigint) => Number(w) / 1e18;
  const keptPct = safeFace > 0 ? (toEth(sellerWei) / safeFace) * 100 : 100;
  const totalCostPct = 100 - keptPct;
  const discountPct = Number(discountCbp) / 10_000;
  const feePct = Number(PROTOCOL_FEE_CBP) / 10_000;

  return {
    faceEth: safeFace,
    sellerEth: toEth(sellerWei),
    discountEth: toEth(discountWei),
    feeEth: toEth(feeWei),
    keptPct,
    totalCostPct,
    discountPct,
    feePct,
    conservationOk: sellerWei + feeWei === grossWei && grossWei <= faceWei,
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseBenchmarkPayload(
  asset: BenchmarkAssetKey,
  raw: unknown,
): { rows: LiveBenchmarkRow[]; block: number | null } {
  const b = asRecord(raw);
  const list =
    b && Array.isArray(b["latest"])
      ? b["latest"]
      : b && Array.isArray(b["rows"])
        ? b["rows"]
        : [];
  const sizeUnit: "ETH" | "USD" =
    asset === "syrupUSDC" || asset === "syrupUSDT" ? "USD" : "ETH";
  const bySize = new Map<number, LiveBenchmarkRow>();
  let block: number | null = null;
  for (const item of list) {
    const r = asRecord(item);
    if (!r) continue;
    const size = asNum(r["sizeEth"] ?? r["size_eth"]);
    if (size === null || bySize.has(size)) continue;
    const blockNum = asNum(r["blockNumber"] ?? r["block_number"]);
    if (blockNum !== null && block === null) block = blockNum;
    bySize.set(size, {
      asset,
      sizeNominal: size,
      sizeUnit,
      bestDexBps: asNum(r["bestDexBps"] ?? r["best_dex_bps"]),
      cowBps: asNum(r["cowDiscountBps"] ?? r["cow_discount_bps"]),
      kyberBps: asNum(r["kyberDiscountBps"] ?? r["kyber_discount_bps"]),
      ingot8pctBps: asNum(r["ingot8pctBps"] ?? r["ingot_8pct_bps"]),
      ingot10pctBps: asNum(r["ingot10pctBps"] ?? r["ingot_10pct_bps"]),
      waitDays: asNum(r["waitDays"] ?? r["wait_days"]) ?? (asset === "stETH" ? 4 : 7),
    });
  }
  return {
    rows: Array.from(bySize.values()).sort((a, c) => a.sizeNominal - c.sizeNominal),
    block,
  };
}

export function deriveEthMakerApr(aaveWethAprPct: number | null): number {
  if (aaveWethAprPct === null || !Number.isFinite(aaveWethAprPct) || aaveWethAprPct < 0) {
    return FALLBACK_ETH_APR_PCT;
  }
  return Number((aaveWethAprPct + DEFAULT_ETH_SPREAD_PCT).toFixed(2));
}

export function deriveUsdMakerApr(aaveUsdcAprPct: number | null): number {
  if (aaveUsdcAprPct === null || !Number.isFinite(aaveUsdcAprPct) || aaveUsdcAprPct < 0) {
    return FALLBACK_USD_APR_PCT;
  }
  return Number((aaveUsdcAprPct + DEFAULT_USD_SPREAD_PCT).toFixed(2));
}

export async function fetchLiveRelayData(signal?: AbortSignal): Promise<LiveRelayData> {
  const result: LiveRelayData = {
    relayOnline: false,
    blockNumber: null,
    ethUsd: null,
    aaveWethAprPct: null,
    aaveUsdcAprPct: null,
    lidoPendingCount: null,
    lidoPendingEth: null,
    benchmarks: [],
    assetBenchmarks: {
      stETH: [],
      weETH: [],
      syrupUSDC: [],
      syrupUSDT: [],
    },
    benchmarkBlock: null,
  };

  const assets: readonly BenchmarkAssetKey[] = ["stETH", "weETH", "syrupUSDC", "syrupUSDT"];
  const [healthRes, queuesRes, ...benchResults] = await Promise.allSettled([
    fetch(`${RELAY_BASE}/v1/health`, { headers: { Accept: "application/json" }, signal }),
    fetch(`${RELAY_BASE}/v1/queues`, { headers: { Accept: "application/json" }, signal }),
    ...assets.map((asset) =>
      fetch(`${RELAY_BASE}/v1/benchmark?asset=${asset}&hours=24`, {
        headers: { Accept: "application/json" },
        signal,
      }),
    ),
  ]);

  if (healthRes.status === "fulfilled" && healthRes.value.ok) {
    result.relayOnline = true;
  }

  if (queuesRes.status === "fulfilled" && queuesRes.value.ok) {
    try {
      const q = asRecord(await queuesRes.value.json());
      if (q) {
        result.relayOnline = true;
        result.blockNumber = asNum(q["blockNumber"]);
        result.ethUsd = asNum(q["ethUsd"]);
        const aave = asRecord(q["aave"]);
        if (aave) {
          const wBps = asNum(aave["wethSupplyAprBps"]);
          const uBps = asNum(aave["usdcSupplyAprBps"]);
          if (wBps !== null) result.aaveWethAprPct = wBps / 100;
          if (uBps !== null) result.aaveUsdcAprPct = uBps / 100;
        }
        const markets = Array.isArray(q["markets"]) ? q["markets"] : [];
        for (const item of markets) {
          const m = asRecord(item);
          if (m && m["kind"] === "lido") {
            result.lidoPendingCount = asNum(m["pendingCount"]);
            const weiStr = m["pendingFaceWei"];
            if (typeof weiStr === "string" && /^[0-9]+$/.test(weiStr)) {
              result.lidoPendingEth = Number(BigInt(weiStr) / 10n ** 14n) / 1e4;
            }
          }
        }
      }
    } catch {
      // Fail open on malformed payload; homepage still renders exact offline math.
    }
  }

  for (let i = 0; i < assets.length; i += 1) {
    const asset = assets[i]!;
    const res = benchResults[i];
    if (!res || res.status !== "fulfilled" || !res.value.ok) continue;
    try {
      const parsed = parseBenchmarkPayload(asset, await res.value.json());
      result.assetBenchmarks[asset] = parsed.rows;
      if (parsed.block !== null && result.benchmarkBlock === null) {
        result.benchmarkBlock = parsed.block;
      }
    } catch {
      // Fail open cleanly per asset.
    }
  }
  result.benchmarks = result.assetBenchmarks.stETH;

  return result;
}
