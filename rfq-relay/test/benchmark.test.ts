import { describe, expect, it } from "vitest";
import {
  BENCH_INTERVAL_SEC,
  BENCH_RETENTION_SEC,
  DEFAULT_WAIT_DAYS,
  estimateWaitDays,
  fetchDexQuotes,
  ingotAllInBps,
  maybeRecordHourlyBenchmark,
  quoteDiscountBps,
} from "../src/benchmark.js";
import { kvBenchLastRunKey, parseEnvConfig } from "../src/config.js";
import { handleFetch } from "../src/index.js";
import { runScheduledSync } from "../src/indexer.js";
import type { FetchLike, RpcQuorumClient } from "../src/rpc.js";
import type { BenchmarkResponse, QueueSnapshot } from "../src/types.js";
import { createTestHarness, TEST_LIDO_ADAPTER, TEST_WETH } from "./mocks/env.js";

const WEI = 10n ** 18n;
const NOW = 1_765_000_000;
const BLOCK = 22_000_100;

function makeSnapshot(estWaitDays: number | null = null, ethUsd: string | null = "3120.45"): QueueSnapshot {
  return {
    chainId: 1,
    blockNumber: BLOCK,
    fetchedAt: NOW,
    ethUsd,
    aave: { wethSupplyAprBps: 185, usdcSupplyAprBps: 420 },
    markets: [
      {
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        kind: "lido",
        label: "Lido unstETH",
        pendingCount: 42,
        pendingFaceWei: (15_000n * WEI).toString(),
        lastRequestId: "142",
        lastFinalizedId: "100",
        estWaitDays,
        bunker: false,
        paused: false,
      },
    ],
    stale: false,
    ageSec: 0,
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeVenueFetch(opts: {
  cow?: (sellWei: bigint, init?: RequestInit) => Response | Promise<Response>;
  kyber?: (amountIn: bigint, init?: RequestInit) => Response | Promise<Response>;
}): FetchLike {
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.startsWith("https://api.cow.fi/")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { sellAmountBeforeFee: string };
      if (!opts.cow) return new Response(null, { status: 503 });
      return opts.cow(BigInt(parsed.sellAmountBeforeFee), init);
    }
    if (rawUrl.startsWith("https://aggregator-api.kyberswap.com/")) {
      const u = new URL(rawUrl);
      const amountIn = BigInt(u.searchParams.get("amountIn") ?? "0");
      if (!opts.kyber) return new Response(null, { status: 503 });
      return opts.kyber(amountIn, init);
    }
    throw new Error(`Unexpected benchmark fetch URL: ${rawUrl}`);
  };
}

describe("benchmark math", () => {
  it("computes exact BigInt discount bps without float truncation on huge wei values", () => {
    expect(quoteDiscountBps(100n * WEI, 99_900_000_000_000_000_000n)).toBe(10);
    expect(quoteDiscountBps(1000n * WEI, 999_999_000_000_000_000_000n)).toBe(0.01);
    expect(quoteDiscountBps(100n * WEI, 100n * WEI)).toBe(0);

    // Slight DEX premium yields negative discount bps.
    expect(quoteDiscountBps(100n * WEI, 100_025_000_000_000_000_000n)).toBe(-2.5);

    // Half-tie rounding away from zero.
    expect(quoteDiscountBps(2_000_000n, 1_999_999n)).toBe(0.01);
    expect(quoteDiscountBps(2_000_000n, 2_000_001n)).toBe(-0.01);

    // Huge wei values beyond IEEE-754 double precision and near/above 2^200.
    const hugeFace = 1n << 200n;
    const exact1234Cbp = hugeFace - (hugeFace * 1234n) / 1_000_000n;
    expect(quoteDiscountBps(hugeFace, exact1234Cbp)).toBe(12.34);

    // Beyond Number.MAX_VALUE (~1.8e308) where Number(faceWei) becomes Infinity.
    const beyondFloat = 10n ** 320n;
    const oneCbpDrop = beyondFloat - 10n ** 314n;
    expect(quoteDiscountBps(beyondFloat, oneCbpDrop)).toBe(0.01);

    expect(() => quoteDiscountBps(0n, 0n)).toThrow(RangeError);
    expect(() => quoteDiscountBps(100n, -1n)).toThrow(RangeError);
  });

  it("matches QueueRFQ all-in bps math cleanly", () => {
    expect(ingotAllInBps(8, 4)).toBe(10.77);
    expect(ingotAllInBps(10, 4)).toBe(12.96);
    expect(ingotAllInBps(12, 4)).toBe(15.15);
    expect(ingotAllInBps(10, 0, 2)).toBe(2);
    expect(ingotAllInBps(10, 1, 0)).toBe(2.74);
    expect(estimateWaitDays(makeSnapshot(null))).toBe(DEFAULT_WAIT_DAYS);
    expect(estimateWaitDays(makeSnapshot(6.5))).toBe(6.5);
  });
});

describe("fetchDexQuotes", () => {
  it("sends required CoW and KyberSwap parameters and picks the lower discount", async () => {
    let cowSeen = false;
    let kyberSeen = false;

    const mockFetch = makeVenueFetch({
      cow: (sellWei, init) => {
        cowSeen = true;
        const headers = new Headers(init?.headers);
        expect(init?.method).toBe("POST");
        expect(headers.get("user-agent")).toBe("IngotRelay/1.0");
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        expect(body).toEqual({
          sellToken: "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
          buyToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
          kind: "sell",
          sellAmountBeforeFee: (100n * WEI).toString(),
          from: "0x0000000000000000000000000000000000000001",
          priceQuality: "fast",
        });
        const out = (sellWei * 999_150n) / 1_000_000n;
        return jsonResp({ quote: { buyAmount: out.toString() } });
      },
      kyber: (amountIn, init) => {
        kyberSeen = true;
        const headers = new Headers(init?.headers);
        expect(init?.method).toBe("GET");
        expect(headers.get("x-client-id")).toBe("ingot-relay");
        expect(amountIn).toBe(100n * WEI);
        const out = (amountIn * 998_800n) / 1_000_000n;
        return jsonResp({ code: 0, data: { routeSummary: { amountOut: out.toString() } } });
      },
    });

    const res = await fetchDexQuotes(100, mockFetch);
    expect(cowSeen).toBe(true);
    expect(kyberSeen).toBe(true);
    expect(res).toEqual({
      cowDiscountBps: 8.5,
      kyberDiscountBps: 12,
      bestDexBps: 8.5,
      dexFlagged: false,
    });
  });

  it("flags dexFlagged strictly when bestDexBps > 500 bps", async () => {
    const exact500 = await fetchDexQuotes(
      100,
      makeVenueFetch({
        cow: (w) => jsonResp({ quote: { buyAmount: ((w * 950_000n) / 1_000_000n).toString() } }),
        kyber: (w) =>
          jsonResp({
            code: 0,
            data: { routeSummary: { amountOut: ((w * 940_000n) / 1_000_000n).toString() } },
          }),
      }),
    );
    expect(exact500.bestDexBps).toBe(500);
    expect(exact500.dexFlagged).toBe(false);

    const over500 = await fetchDexQuotes(
      100,
      makeVenueFetch({
        cow: (w) => jsonResp({ quote: { buyAmount: ((w * 949_999n) / 1_000_000n).toString() } }),
        kyber: (w) =>
          jsonResp({
            code: 0,
            data: { routeSummary: { amountOut: ((w * 930_000n) / 1_000_000n).toString() } },
          }),
      }),
    );
    expect(over500.bestDexBps).toBe(500.01);
    expect(over500.dexFlagged).toBe(true);
  });

  it("handles partial venue failure (cow null, kyber succeeds)", async () => {
    const mockFetch = makeVenueFetch({
      cow: () => new Response("rate limited", { status: 429 }),
      kyber: (w) =>
        jsonResp({
          code: 0,
          data: { routeSummary: { amountOut: ((w * 998_525n) / 1_000_000n).toString() } },
        }),
    });

    const res = await fetchDexQuotes(500, mockFetch);
    expect(res).toEqual({
      cowDiscountBps: null,
      kyberDiscountBps: 14.75,
      bestDexBps: 14.75,
      dexFlagged: false,
    });
  });

  it("returns null bestDexBps without throwing when both venues fail", async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("cow.fi")) throw new Error("network timeout");
      return jsonResp({ code: 4001, message: "no route" }, 200);
    };

    const res = await fetchDexQuotes(1000, mockFetch);
    expect(res).toEqual({
      cowDiscountBps: null,
      kyberDiscountBps: null,
      bestDexBps: null,
      dexFlagged: false,
    });
  });
});

describe("maybeRecordHourlyBenchmark and GET /v1/benchmark", () => {
  it("records [100, 500, 1000] rows, enforces 3600 s KV gate, and prunes rows older than 30 days", async () => {
    const h = createTestHarness();
    const cfg = parseEnvConfig(h.env);

    // Seed one expired row (> 30 days old) and one retained row (29 days old).
    const staleTs = NOW - BENCH_RETENTION_SEC - 1;
    const keptTs = NOW - BENCH_RETENTION_SEC + 86_400;
    h.d1Raw
      .prepare(
        `INSERT INTO benchmarks (
           chain_id, ts, block_number, asset, size_eth,
           cow_discount_bps, kyber_discount_bps, best_dex_bps, dex_flagged,
           wait_days, ingot_8pct_bps, ingot_10pct_bps, ingot_12pct_bps, eth_usd
         ) VALUES (?, ?, ?, 'stETH', 100, 10, 11, 10, 0, 4, 10.77, 12.96, 15.15, '3000.00')`,
      )
      .run(1, staleTs, BLOCK - 200_000);
    h.d1Raw
      .prepare(
        `INSERT INTO benchmarks (
           chain_id, ts, block_number, asset, size_eth,
           cow_discount_bps, kyber_discount_bps, best_dex_bps, dex_flagged,
           wait_days, ingot_8pct_bps, ingot_10pct_bps, ingot_12pct_bps, eth_usd
         ) VALUES (?, ?, ?, 'stETH', 100, 9, 10, 9, 0, 4, 10.77, 12.96, 15.15, '3050.00')`,
      )
      .run(1, keptTs, BLOCK - 190_000);

    let fetchCalls = 0;
    const benchFetch = makeVenueFetch({
      cow: (w) => {
        fetchCalls += 1;
        const sizeEth = Number(w / WEI);
        if (sizeEth === 1000) {
          return jsonResp({ quote: { buyAmount: ((w * 940_000n) / 1_000_000n).toString() } });
        }
        return jsonResp({ quote: { buyAmount: ((w * 999_000n) / 1_000_000n).toString() } });
      },
      kyber: (w) => {
        fetchCalls += 1;
        const sizeEth = Number(w / WEI);
        if (sizeEth === 500) return new Response(null, { status: 500 });
        if (sizeEth === 1000) {
          return jsonResp({
            code: 0,
            data: { routeSummary: { amountOut: ((w * 930_000n) / 1_000_000n).toString() } },
          });
        }
        return jsonResp({
          code: 0,
          data: { routeSummary: { amountOut: ((w * 999_200n) / 1_000_000n).toString() } },
        });
      },
    });

    const first = await maybeRecordHourlyBenchmark(h.env, cfg, makeSnapshot(null), NOW, benchFetch);
    expect(first).toEqual({
      recorded: true,
      rowsInserted: 3,
      rowsPruned: 1,
      waitDays: 4,
    });
    expect(fetchCalls).toBe(6);
    expect(h.kvStore.get(kvBenchLastRunKey(1))).toBe(String(NOW));

    // Inside 3600 s window: skipped immediately with zero external requests.
    const skipped = await maybeRecordHourlyBenchmark(
      h.env,
      cfg,
      makeSnapshot(null),
      NOW + BENCH_INTERVAL_SEC - 1,
      benchFetch,
    );
    expect(skipped).toEqual({ recorded: false, reason: "interval_not_elapsed" });
    expect(fetchCalls).toBe(6);

    // At exactly +3600 s: records again.
    const second = await maybeRecordHourlyBenchmark(
      h.env,
      cfg,
      makeSnapshot(5.0, "3150.00"),
      NOW + BENCH_INTERVAL_SEC,
      benchFetch,
    );
    expect(second).toEqual({
      recorded: true,
      rowsInserted: 3,
      rowsPruned: 0,
      waitDays: 5,
    });
    expect(fetchCalls).toBe(12);

    const remainingStale = h.d1Raw
      .prepare("SELECT COUNT(*) AS cnt FROM benchmarks WHERE ts = ?")
      .get(staleTs) as { cnt: number };
    expect(remainingStale.cnt).toBe(0);

    const resp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?asset=stETH&hours=24"),
      h.env,
      h.ctx,
      { nowSec: () => NOW + BENCH_INTERVAL_SEC },
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("access-control-allow-origin")).toBe("*");
    expect(resp.headers.get("cache-control")).toBe("public, max-age=60");

    const body = (await resp.json()) as BenchmarkResponse;
    expect(body.chainId).toBe(1);
    expect(body.asset).toBe("stETH");
    expect(body.feeBps).toBe(2);
    expect(body.updatedAt).toBe(NOW + BENCH_INTERVAL_SEC);
    expect(body.latest.map((p) => p.sizeEth)).toEqual([100, 500, 1000]);
    expect(body.latest[0]).toMatchObject({
      cowDiscountBps: 10,
      kyberDiscountBps: 8,
      bestDexBps: 8,
      dexFlagged: false,
      waitDays: 5,
      ethUsd: "3150.00",
    });
    expect(body.latest[1]).toMatchObject({
      cowDiscountBps: 10,
      kyberDiscountBps: null,
      bestDexBps: 10,
      dexFlagged: false,
    });
    expect(body.latest[2]).toMatchObject({
      cowDiscountBps: 600,
      kyberDiscountBps: 700,
      bestDexBps: 600,
      dexFlagged: true,
    });
    // 24h window excludes the 29-day-old row and keeps both recorded snapshots (6 rows).
    expect(body.series).toHaveLength(6);
    expect(body.series[0]?.ts).toBe(NOW);
    expect(body.series[5]?.ts).toBe(NOW + BENCH_INTERVAL_SEC);

    // 720h window includes the retained 29-day-old row (7 rows total).
    const fullResp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?hours=720"),
      h.env,
      h.ctx,
      { nowSec: () => NOW + BENCH_INTERVAL_SEC },
    );
    expect(fullResp.status).toBe(200);
    const fullBody = (await fullResp.json()) as BenchmarkResponse;
    expect(fullBody.series).toHaveLength(7);
    expect(fullBody.series[0]?.ts).toBe(keptTs);

    // When the requested window is newer than the latest snapshot, series is empty but latest still resolves.
    const futureResp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?hours=1"),
      h.env,
      h.ctx,
      { nowSec: () => NOW + BENCH_INTERVAL_SEC + 7200 },
    );
    expect(futureResp.status).toBe(200);
    const futureBody = (await futureResp.json()) as BenchmarkResponse;
    expect(futureBody.series).toEqual([]);
    expect(futureBody.latest).toHaveLength(3);
    expect(futureBody.updatedAt).toBe(NOW + BENCH_INTERVAL_SEC);
  });

  it("returns 200 with empty arrays when no benchmark rows exist", async () => {
    const h = createTestHarness();
    const resp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await resp.json()).toEqual({
      chainId: 1,
      asset: "stETH",
      sizeUnit: "ETH",
      feeBps: 2,
      latest: [],
      series: [],
      updatedAt: null,
    });
  });

  it("rejects unknown or invalid query params with 400 and enforces RL_READ", async () => {
    const h = createTestHarness();

    const unknown = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?foo=bar"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({
      error: { code: "unknown_query_param", message: "Unknown query parameter" },
    });

    const badAsset = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?asset=rETH"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(badAsset.status).toBe(400);
    expect((await badAsset.json() as { error: { code: string } }).error.code).toBe("invalid_asset");

    for (const q of ["hours=0", "hours=721", "hours=abc", "hours=24&hours=48"]) {
      const badHours = await handleFetch(
        new Request(`https://relay.ingot.fi/v1/benchmark?${q}`),
        h.env,
        h.ctx,
        { nowSec: () => NOW },
      );
      expect(badHours.status).toBe(400);
      expect((await badHours.json() as { error: { code: string } }).error.code).toBe("invalid_hours");
    }

    h.rlRead.setLimit(0);
    const limited = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("10");
  });

  it("keeps runScheduledSync fail-open when benchmark DEX fetch fails", async () => {
    const h = createTestHarness();
    const cfg = parseEnvConfig(h.env);
    const stubRpc = {
      getQuorumBlockNumber: async () => BLOCK,
      getBlockHeader: async (n: number) => ({
        number: n,
        hash: `0x${"ab".repeat(32)}` as const,
        timestamp: NOW,
      }),
      ethCallBatch: async (calls: unknown[]) =>
        calls.map(() => ({ ok: false as const, revertData: null, reason: "stub" })),
    } as unknown as RpcQuorumClient;

    const failingFetch: FetchLike = async () => {
      throw new Error("upstream unreachable");
    };

    const summary = await runScheduledSync(h.env, cfg, stubRpc, NOW, failingFetch);
    expect(summary.queuesRefreshed).toBe(true);

    const rows = h.d1Raw
      .prepare("SELECT size_eth, best_dex_bps, dex_flagged FROM benchmarks ORDER BY size_eth ASC")
      .all() as Array<{ size_eth: number; best_dex_bps: number | null; dex_flagged: number }>;
    expect(rows).toEqual([
      { size_eth: 100, best_dex_bps: null, dex_flagged: 0 },
      { size_eth: 500, best_dex_bps: null, dex_flagged: 0 },
      { size_eth: 1000, best_dex_bps: null, dex_flagged: 0 },
      { size_eth: 5000, best_dex_bps: null, dex_flagged: 0 },
      { size_eth: 25000, best_dex_bps: null, dex_flagged: 0 },
    ]);
  });

  it("records multi-asset stETH, weETH, syrupUSDC, and syrupUSDT rows with ETH/USD sizeUnit", async () => {
    const h = createTestHarness();
    const cfg = parseEnvConfig(h.env);
    const rates = {
      weEthRate: 1_110_000_000_000_000_000n, // 1.11 eETH / weETH
      syrupUsdcRate: 1_200_000n,             // 1.20 USDC / syrupUSDC
      syrupUsdtRate: 1_150_000n,             // 1.15 USDT / syrupUSDT
    };
    const multiFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("api.cow.fi")) {
        const body = JSON.parse(String(init?.body)) as { sellToken: string; sellAmountBeforeFee: string };
        const amt = BigInt(body.sellAmountBeforeFee);
        // Simulate 10 bps discount on ETH assets and 25 bps discount on Maple assets vs rate-adjusted NAV
        let nav = amt;
        let keepBps = 999_000n;
        if (body.sellToken.toLowerCase().includes("cd5fe23c")) {
          nav = (amt * rates.weEthRate) / WEI;
        } else if (body.sellToken.toLowerCase().includes("80ac24aa")) {
          nav = (amt * rates.syrupUsdcRate) / 1_000_000n;
          keepBps = 997_500n;
        } else if (body.sellToken.toLowerCase().includes("356b8d89")) {
          nav = (amt * rates.syrupUsdtRate) / 1_000_000n;
          keepBps = 997_500n;
        }
        return jsonResp({ quote: { buyAmount: ((nav * keepBps) / 1_000_000n).toString() } });
      }
      return new Response(null, { status: 500 });
    };

    const res = await maybeRecordHourlyBenchmark(h.env, cfg, makeSnapshot(4), NOW, multiFetch, rates);
    expect(res).toEqual({ recorded: true, rowsInserted: 15, rowsPruned: 0, waitDays: 4 });

    const usdcResp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?asset=syrupUSDC&hours=24"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(usdcResp.status).toBe(200);
    const usdcBody = (await usdcResp.json()) as {
      asset: string;
      sizeUnit: string;
      latest: Array<{ sizeEth: number; bestDexBps: number }>;
    };
    expect(usdcBody.asset).toBe("syrupUSDC");
    expect(usdcBody.sizeUnit).toBe("USD");
    expect(usdcBody.latest.map((r) => r.sizeEth)).toEqual([500_000, 1_000_000, 5_000_000, 10_000_000]);
    expect(usdcBody.latest[0]!.bestDexBps).toBeCloseTo(25, 1);

    const weResp = await handleFetch(
      new Request("https://relay.ingot.fi/v1/benchmark?asset=weETH&hours=24"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(weResp.status).toBe(200);
    const weBody = (await weResp.json()) as { asset: string; sizeUnit: string; latest: unknown[] };
    expect(weBody.asset).toBe("weETH");
    expect(weBody.sizeUnit).toBe("ETH");
    expect(weBody.latest).toHaveLength(4);
  });
});
