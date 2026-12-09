import { benchmarkSizeUnit } from "../benchmark.js";
import { errorResponse, getClientIp, jsonResponse } from "../http.js";
import type { BenchmarkAsset, BenchmarkPoint, BenchmarkResponse } from "../types.js";
import { validateBenchmarkQuery } from "../validation.js";
import type { RouteContext } from "./context.js";

const MAX_SERIES_ROWS = 5000;

interface D1BenchmarkRow {
  ts: number;
  block_number: number;
  asset: string;
  size_eth: number;
  cow_discount_bps: number | null;
  kyber_discount_bps: number | null;
  best_dex_bps: number | null;
  dex_flagged: number;
  wait_days: number;
  ingot_8pct_bps: number;
  ingot_10pct_bps: number;
  ingot_12pct_bps: number;
  eth_usd: string | null;
}

function rowToPoint(row: D1BenchmarkRow, asset: BenchmarkAsset): BenchmarkPoint {
  return {
    ts: row.ts,
    blockNumber: row.block_number,
    asset,
    sizeEth: row.size_eth,
    cowDiscountBps: row.cow_discount_bps,
    kyberDiscountBps: row.kyber_discount_bps,
    bestDexBps: row.best_dex_bps,
    dexFlagged: row.dex_flagged === 1,
    waitDays: row.wait_days,
    ingot8pctBps: row.ingot_8pct_bps,
    ingot10pctBps: row.ingot_10pct_bps,
    ingot12pctBps: row.ingot_12pct_bps,
    ethUsd: row.eth_usd,
  };
}

export async function handleGetBenchmark(rc: RouteContext): Promise<Response> {
  const { request, url, env, cfg, cors, nowSec } = rc;

  const rl = await env.RL_READ.limit({ key: `b:${getClientIp(request)}` });
  if (!rl.success) {
    return errorResponse(429, "rate_limited", "Too many requests", {
      ...cors,
      "retry-after": "10",
    });
  }

  const qRes = validateBenchmarkQuery(url);
  if (!qRes.ok) {
    return errorResponse(qRes.status, qRes.code, qRes.message, cors);
  }
  const { asset, hours } = qRes.value;
  const sinceTs = nowSec - hours * 3600;

  const seriesRes = await env.DB.prepare(
    `SELECT ts, block_number, asset, size_eth, cow_discount_bps, kyber_discount_bps,
            best_dex_bps, dex_flagged, wait_days, ingot_8pct_bps, ingot_10pct_bps,
            ingot_12pct_bps, eth_usd
     FROM benchmarks
     WHERE chain_id = ? AND asset = ? AND ts >= ?
     ORDER BY ts ASC, size_eth ASC
     LIMIT ?`,
  )
    .bind(cfg.chainId, asset, sinceTs, MAX_SERIES_ROWS)
    .all<D1BenchmarkRow>();

  const series = seriesRes.results.map((row) => rowToPoint(row, asset));

  let latest: BenchmarkPoint[] = [];
  let updatedAt: number | null = null;
  if (series.length > 0) {
    const maxTs = series[series.length - 1]!.ts;
    updatedAt = maxTs;
    latest = series.filter((pt) => pt.ts === maxTs);
  } else {
    const latestRes = await env.DB.prepare(
      `SELECT ts, block_number, asset, size_eth, cow_discount_bps, kyber_discount_bps,
              best_dex_bps, dex_flagged, wait_days, ingot_8pct_bps, ingot_10pct_bps,
              ingot_12pct_bps, eth_usd
       FROM benchmarks
       WHERE chain_id = ? AND asset = ?
         AND ts = (SELECT MAX(ts) FROM benchmarks WHERE chain_id = ? AND asset = ?)
       ORDER BY size_eth ASC`,
    )
      .bind(cfg.chainId, asset, cfg.chainId, asset)
      .all<D1BenchmarkRow>();
    latest = latestRes.results.map((row) => rowToPoint(row, asset));
    updatedAt = latest[0]?.ts ?? null;
  }

  const payload: BenchmarkResponse = {
    chainId: cfg.chainId,
    asset,
    sizeUnit: benchmarkSizeUnit(asset),
    feeBps: Number(cfg.protocolFeeCbp) / 100,
    latest,
    series,
    updatedAt,
  };

  return jsonResponse(payload, 200, {
    ...cors,
    "cache-control": "public, max-age=60",
  });
}
