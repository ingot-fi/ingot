export const RELAY_BASE = "https://relay.ingot.fi";
export const SEPOLIA_GENESIS_TX =
  "0xcef9658afd4c763892b5cfd10056093a30077a65bf877be46a38b103c051bef4";
export const SEPOLIA_GENESIS_URL = `https://sepolia.etherscan.io/tx/${SEPOLIA_GENESIS_TX}`;

export const CBP_DENOM = 1_000_000n;
export const PROTOCOL_FEE_CBP = 200n; // 0.02%
export const DEFAULT_APR_PCT = 10;

export interface LiveBenchmarkRow {
  sizeEth: number;
  bestDexBps: number | null;
  cowBps: number | null;
  kyberBps: number | null;
  ingotBps: number;
  waitDays: number;
}

export interface LiveRelayData {
  relayOnline: boolean;
  blockNumber: number | null;
  ethUsd: number | null;
  lidoPendingCount: number | null;
  benchmarks: LiveBenchmarkRow[];
  benchmarkBlock: number | null;
}

/** Exact integer payout formula matching QueueRFQ.quotePayout (floor gross, ceil fee). */
export function computeExitQuote(faceEth: number, waitDays: number, aprPct = DEFAULT_APR_PCT) {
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

export async function fetchLiveRelayData(signal?: AbortSignal): Promise<LiveRelayData> {
  const result: LiveRelayData = {
    relayOnline: false,
    blockNumber: null,
    ethUsd: null,
    lidoPendingCount: null,
    benchmarks: [],
    benchmarkBlock: null,
  };

  const [healthRes, queuesRes, benchRes] = await Promise.allSettled([
    fetch(`${RELAY_BASE}/v1/health`, { headers: { Accept: "application/json" }, signal }),
    fetch(`${RELAY_BASE}/v1/queues`, { headers: { Accept: "application/json" }, signal }),
    fetch(`${RELAY_BASE}/v1/benchmark?hours=24`, { headers: { Accept: "application/json" }, signal }),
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
        const markets = Array.isArray(q["markets"]) ? q["markets"] : [];
        for (const item of markets) {
          const m = asRecord(item);
          if (m && m["kind"] === "lido") {
            result.lidoPendingCount = asNum(m["pendingCount"]);
          }
        }
      }
    } catch {
      // Fail open on malformed payload; homepage still shows static verified math.
    }
  }

  if (benchRes.status === "fulfilled" && benchRes.value.ok) {
    try {
      const b = asRecord(await benchRes.value.json());
      const rows = b && Array.isArray(b["latest"]) ? b["latest"] : b && Array.isArray(b["rows"]) ? b["rows"] : [];
      const bySize = new Map<number, LiveBenchmarkRow>();
      for (const item of rows) {
        const r = asRecord(item);
        if (!r) continue;
        const size = asNum(r["sizeEth"] ?? r["size_eth"]);
        if (size === null || bySize.has(size)) continue;
        const ingotBps = asNum(r["ingot10PctBps"] ?? r["ingot_10pct_bps"]) ?? 12.96;
        const waitDays = asNum(r["waitDays"] ?? r["wait_days"]) ?? 4;
        const blockNum = asNum(r["blockNumber"] ?? r["block_number"]);
        if (blockNum !== null && result.benchmarkBlock === null) {
          result.benchmarkBlock = blockNum;
        }
        bySize.set(size, {
          sizeEth: size,
          bestDexBps: asNum(r["bestDexBps"] ?? r["best_dex_bps"]),
          cowBps: asNum(r["cowDiscountBps"] ?? r["cow_discount_bps"]),
          kyberBps: asNum(r["kyberDiscountBps"] ?? r["kyber_discount_bps"]),
          ingotBps,
          waitDays,
        });
      }
      result.benchmarks = Array.from(bySize.values()).sort((a, b2) => a.sizeEth - b2.sizeEth);
    } catch {
      // Fail open cleanly.
    }
  }

  return result;
}
