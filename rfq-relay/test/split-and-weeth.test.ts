import { describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeFunctionResult,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import {
  encodeRequestAndFillWeETH,
  encodeSplitMaple,
  encodeSplitStETH,
  ETHERFI_PAUSABLE_ABI,
  ETHERFI_WQ_ABI,
  hashBid,
  LIDO_MAX_STETH_PER_REQUEST,
  LIDO_WQ_ABI,
  MULTICALL3_ABI,
  MULTICALL3_ADDRESS,
  QUEUE_RFQ_ABI,
  quotePayout,
  WEETH_ABI,
  WEETH_EXIT_ROUTER_ABI,
} from "../src/crypto.js";
import { kvAdaptersKey } from "../src/config.js";
import { handleFetch } from "../src/index.js";
import { planMultiBidSplit, type SplitCandidate } from "../src/split.js";
import type { QueueBidInput, StoredBid } from "../src/types.js";
import { validateQuoteQuery } from "../src/validation.js";
import {
  createTestHarness,
  TEST_ETHERFI_ADAPTER,
  TEST_ETHERFI_WQ,
  TEST_LIDO_ADAPTER,
  TEST_LIDO_WQ,
  TEST_RFQ,
  TEST_USDC,
  TEST_WETH,
} from "./mocks/env.js";

const NOW = 1_796_800_000;
const BLOCK = 26_589_500;
const MAKER_A = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const MAKER_B = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const MAKER_C = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const WEETH_ROUTER = "0x1111111111111111111111111111111111111111" as Address;
const MULTI_ROUTER = "0x2222222222222222222222222222222222222222" as Address;
const WEETH_TOKEN = "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee" as Address;
const EETH_TOKEN = "0x35fA164735182de50811E8e2E824cFb9B6118ac2" as Address;
const ETHERFI_LP = "0x308861A430be4cce5502d0A12724771Fc6DaF216" as Address;
const MAPLE_ADAPTER = "0x4444444444444444444444444444444444444444" as Address;
const FAKE_SIG = `0x${"11".repeat(64)}1b` as Hex;

function mkStoredBid(overrides: Partial<QueueBidInput> & { maker: Address; discountCbp: number }): StoredBid {
  const bid: QueueBidInput = {
    maker: overrides.maker,
    recipient: overrides.recipient ?? overrides.maker,
    adapter: overrides.adapter ?? TEST_LIDO_ADAPTER,
    payoutToken: overrides.payoutToken ?? TEST_WETH,
    discountCbp: overrides.discountCbp,
    maxQueuePos: overrides.maxQueuePos ?? "1000000",
    minFaceValue: overrides.minFaceValue ?? (100n * 10n ** 18n).toString(),
    maxFaceValue: overrides.maxFaceValue ?? (1_000n * 10n ** 18n).toString(),
    maxTotalFace: overrides.maxTotalFace ?? (1_000n * 10n ** 18n).toString(),
    deadline: overrides.deadline ?? NOW + 240,
    nonce: overrides.nonce ?? "1",
    requireSafe: overrides.requireSafe ?? true,
    allowClaimable: overrides.allowClaimable ?? false,
    useCallback: overrides.useCallback ?? false,
  };
  return {
    bidHash: hashBid(bid),
    chainId: 1,
    bid,
    signature: FAKE_SIG,
    filledFace: "0",
    status: "live",
    receivedAt: NOW - 10,
    updatedAt: NOW - 10,
  };
}

describe("validateQuoteQuery weETH + planMultiBidSplit", () => {
  it("validates weETH query param and mutual exclusivity", () => {
    const ok = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_ETHERFI_ADAPTER}&weETH=5000000000000000000`),
    );
    expect(ok).toMatchObject({
      ok: true,
      value: { mode: "weETH", weETHAmount: 5_000_000_000_000_000_000n },
    });

    const zero = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_ETHERFI_ADAPTER}&weETH=0`),
    );
    expect(zero).toMatchObject({ ok: false, status: 400, code: "invalid_weeth_amount" });

    const conflict = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_ETHERFI_ADAPTER}&weETH=1&stETH=1`),
    );
    expect(conflict).toMatchObject({ ok: false, status: 400, code: "invalid_quote_mode" });
  });

  it("splits 10M USDC Maple exit across three makers and verifies encodeSplitMaple", () => {
    const cands: SplitCandidate[] = [
      {
        stored: mkStoredBid({
          maker: MAKER_A,
          adapter: MAPLE_ADAPTER,
          payoutToken: TEST_USDC,
          discountCbp: 1500,
          minFaceValue: (100_000n * 10n ** 6n).toString(),
          maxFaceValue: (4_000_000n * 10n ** 6n).toString(),
          maxTotalFace: (4_000_000n * 10n ** 6n).toString(),
        }),
        remainingFace: 4_000_000n * 10n ** 6n,
      },
      {
        stored: mkStoredBid({
          maker: MAKER_B,
          adapter: MAPLE_ADAPTER,
          payoutToken: TEST_USDC,
          discountCbp: 1800,
          minFaceValue: (100_000n * 10n ** 6n).toString(),
          maxFaceValue: (3_500_000n * 10n ** 6n).toString(),
          maxTotalFace: (3_500_000n * 10n ** 6n).toString(),
        }),
        remainingFace: 3_500_000n * 10n ** 6n,
      },
      {
        stored: mkStoredBid({
          maker: MAKER_C,
          adapter: MAPLE_ADAPTER,
          payoutToken: TEST_USDC,
          discountCbp: 2200,
          minFaceValue: (100_000n * 10n ** 6n).toString(),
          maxFaceValue: (5_000_000n * 10n ** 6n).toString(),
          maxTotalFace: (5_000_000n * 10n ** 6n).toString(),
        }),
        remainingFace: 5_000_000n * 10n ** 6n,
      },
    ];
    const totalShares = 10_000_000n * 10n ** 6n;
    const plan = planMultiBidSplit({
      totalSellAmount: totalShares,
      totalFaceValue: totalShares,
      candidates: cands,
      startQueuePos: 500n,
      isSafe: true,
      seller: null,
      payoutToken: TEST_USDC,
      nowSec: NOW,
      protocolFeeCbp: 200n,
      maxSingleRequestFace: null,
      autoChunkStEth: false,
      minSellUnit: 1n,
    });
    expect(plan).not.toBeNull();
    expect(plan!.legs).toHaveLength(3);
    expect(plan!.legs.map((l) => l.sellAmount)).toEqual([
      4_000_000n * 10n ** 6n,
      3_500_000n * 10n ** 6n,
      2_500_000n * 10n ** 6n,
    ]);
    const cd = encodeSplitMaple(
      MAPLE_ADAPTER,
      plan!.legs.map((l) => ({ amount: l.sellAmount, bid: l.stored.bid, signature: l.stored.signature })),
      plan!.sellerPayout,
    );
    expect(cd.startsWith("0x")).toBe(true);
  });

  it("rebalances tail remainder down from previous leg to meet next bid minFaceValue", () => {
    const cands: SplitCandidate[] = [
      {
        stored: mkStoredBid({
          maker: MAKER_A,
          discountCbp: 700,
          minFaceValue: (100n * 10n ** 18n).toString(),
          maxFaceValue: (500n * 10n ** 18n).toString(),
          maxTotalFace: (500n * 10n ** 18n).toString(),
        }),
        remainingFace: 500n * 10n ** 18n,
      },
      {
        stored: mkStoredBid({
          maker: MAKER_B,
          discountCbp: 1000,
          minFaceValue: (100n * 10n ** 18n).toString(),
          maxFaceValue: (500n * 10n ** 18n).toString(),
          maxTotalFace: (500n * 10n ** 18n).toString(),
        }),
        remainingFace: 500n * 10n ** 18n,
      },
    ];
    // 550 stETH: greedy takes 500 leaving 50 (< 100 minFace of makerB); rebalances to 450 + 100.
    const plan = planMultiBidSplit({
      totalSellAmount: 550n * 10n ** 18n,
      totalFaceValue: 550n * 10n ** 18n,
      candidates: cands,
      startQueuePos: 100n,
      isSafe: true,
      seller: null,
      payoutToken: TEST_WETH,
      nowSec: NOW,
      protocolFeeCbp: 200n,
      maxSingleRequestFace: null,
      autoChunkStEth: true,
      minSellUnit: 100n,
    });
    expect(plan).not.toBeNull();
    expect(plan!.legs.map((l) => l.sellAmount)).toEqual([
      450n * 10n ** 18n,
      100n * 10n ** 18n,
    ]);
  });

  it("splits > 1,000 stETH wstETH across multiple legs under Lido single-request cap", () => {
    const cands: SplitCandidate[] = [
      {
        stored: mkStoredBid({
          maker: MAKER_A,
          discountCbp: 800,
          minFaceValue: (100n * 10n ** 18n).toString(),
          maxFaceValue: LIDO_MAX_STETH_PER_REQUEST.toString(),
          maxTotalFace: (3_000n * 10n ** 18n).toString(),
        }),
        remainingFace: 3_000n * 10n ** 18n,
      },
    ];
    const plan = planMultiBidSplit({
      totalSellAmount: 2_000n * 10n ** 18n,
      totalFaceValue: 2_400n * 10n ** 18n, // 1.2 stETH / wstETH
      candidates: cands,
      startQueuePos: 1n,
      isSafe: true,
      seller: null,
      payoutToken: TEST_WETH,
      nowSec: NOW,
      protocolFeeCbp: 200n,
      maxSingleRequestFace: LIDO_MAX_STETH_PER_REQUEST,
      autoChunkStEth: false,
      minSellUnit: 100n,
    });
    expect(plan).not.toBeNull();
    expect(plan!.legs.length).toBe(3);
    expect(plan!.legs.reduce((a, l) => a + l.sellAmount, 0n)).toBe(2_000n * 10n ** 18n);
  });
});

describe("GET /v1/quote weETH and multi-maker split HTTP flows", () => {
  it("returns WeETHExitRouter calldata for GET /v1/quote?weETH=...", async () => {
    const h = createTestHarness();
    h.kvStore.set(
      kvAdaptersKey(1),
      JSON.stringify([
        {
          adapter: TEST_ETHERFI_ADAPTER,
          payoutToken: TEST_WETH,
          kind: "etherfi",
          symbol: "WETH",
          decimals: 18,
          enabled: true,
          weETHRouter: WEETH_ROUTER,
          multiBidRouter: MULTI_ROUTER,
        },
      ]),
    );

    const bid = mkStoredBid({
      maker: MAKER_A,
      adapter: TEST_ETHERFI_ADAPTER,
      discountCbp: 900,
      minFaceValue: (1n * 10n ** 18n).toString(),
      maxFaceValue: (500n * 10n ** 18n).toString(),
      maxTotalFace: (500n * 10n ** 18n).toString(),
    });
    const book = h.env.BID_BOOK.getByName(
      `1:${TEST_ETHERFI_ADAPTER.toLowerCase()}:${TEST_WETH.toLowerCase()}`,
    );
    await book.put(bid, NOW);

    const SEL_WEETH = toFunctionSelector("weETH()");
    const SEL_EETH = toFunctionSelector("eETH()");
    const SEL_LP = toFunctionSelector("liquidityPool()");
    const SEL_NFT = toFunctionSelector("withdrawNFT()");
    const SEL_NEXT_ID = toFunctionSelector("nextRequestId()");
    const SEL_PAUSED = toFunctionSelector("paused()");
    const SEL_PAUSED_UNTIL = toFunctionSelector("pausedUntil()");

    const weAmount = 100n * 10n ** 18n;
    const eAmount = 111n * 10n ** 18n;
    const dispatchCall = (toLower: string, data: Hex): Hex => {
      const sel = data.slice(0, 10).toLowerCase();
      if (toLower === MULTICALL3_ADDRESS.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MULTICALL3_ABI, data });
        if (dec.functionName === "aggregate3") {
          const results = dec.args[0].map((sub) => ({
            success: true,
            returnData: dispatchCall(sub.target.toLowerCase(), sub.callData),
          }));
          return encodeFunctionResult({
            abi: MULTICALL3_ABI,
            functionName: "aggregate3",
            result: results,
          });
        }
      }
      if (toLower === TEST_RFQ.toLowerCase()) {
        return encodeFunctionResult({ abi: QUEUE_RFQ_ABI, functionName: "filledFaceValue", result: 0n });
      }
      if (toLower === WEETH_TOKEN.toLowerCase()) {
        return encodeFunctionResult({ abi: WEETH_ABI, functionName: "getEETHByWeETH", result: eAmount });
      }
      if (toLower === TEST_ETHERFI_WQ.toLowerCase() && sel === SEL_NEXT_ID) {
        return encodeFunctionResult({ abi: ETHERFI_WQ_ABI, functionName: "nextRequestId", result: 85300 });
      }
      if (sel === SEL_PAUSED) {
        return encodeFunctionResult({ abi: ETHERFI_PAUSABLE_ABI, functionName: "paused", result: false });
      }
      if (sel === SEL_PAUSED_UNTIL) {
        return encodeFunctionResult({ abi: ETHERFI_PAUSABLE_ABI, functionName: "pausedUntil", result: 0n });
      }
      if (sel === SEL_WEETH) {
        return encodeFunctionResult({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "weETH", result: WEETH_TOKEN });
      }
      if (sel === SEL_EETH) {
        return encodeFunctionResult({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "eETH", result: EETH_TOKEN });
      }
      if (sel === SEL_LP) {
        return encodeFunctionResult({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "liquidityPool", result: ETHERFI_LP });
      }
      if (sel === SEL_NFT) {
        return encodeFunctionResult({ abi: WEETH_EXIT_ROUTER_ABI, functionName: "withdrawNFT", result: TEST_ETHERFI_WQ });
      }
      return ("0x" + "00".repeat(32)) as Hex;
    };

    const mockFetch: typeof fetch = async (_input, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (req.method === "eth_blockNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: `0x${BLOCK.toString(16)}` }), {
          status: 200,
        });
      }
      const call = req.params[0] as { to: string; data: Hex };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: req.id, result: dispatchCall(call.to.toLowerCase(), call.data) }),
        { status: 200 },
      );
    };

    const resp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_ETHERFI_ADAPTER}&weETH=${weAmount.toString()}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch: mockFetch },
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      faceValue: string;
      sellerPayout: string;
      minSellerPayout: string;
      call: { to: Address; data: Hex };
      simulated: boolean;
    };
    const expPayout = quotePayout(eAmount, 900, 200n);
    const expMin = expPayout.sellerPayout - 4n;
    expect(body.faceValue).toBe(eAmount.toString());
    expect(body.sellerPayout).toBe(expPayout.sellerPayout.toString());
    expect(body.call.to).toBe(WEETH_ROUTER);
    expect(body.call.data).toBe(
      encodeRequestAndFillWeETH(weAmount, bid.bid, bid.signature, expMin, "0x"),
    );
    expect(body.simulated).toBe(false);
  });

  it("falls back to MultiBidRouter.splitStETH when no single bid covers order size", async () => {
    const h = createTestHarness();
    h.kvStore.set(
      kvAdaptersKey(1),
      JSON.stringify([
        {
          adapter: TEST_LIDO_ADAPTER,
          payoutToken: TEST_WETH,
          kind: "lido",
          symbol: "WETH",
          decimals: 18,
          enabled: true,
          multiBidRouter: MULTI_ROUTER,
        },
      ]),
    );
    const bidA = mkStoredBid({
      maker: MAKER_A,
      discountCbp: 600,
      minFaceValue: (100n * 10n ** 18n).toString(),
      maxFaceValue: (1_000n * 10n ** 18n).toString(),
      maxTotalFace: (800n * 10n ** 18n).toString(),
    });
    const bidB = mkStoredBid({
      maker: MAKER_B,
      discountCbp: 900,
      minFaceValue: (100n * 10n ** 18n).toString(),
      maxFaceValue: (1_000n * 10n ** 18n).toString(),
      maxTotalFace: (700n * 10n ** 18n).toString(),
    });
    const book = h.env.BID_BOOK.getByName(
      `1:${TEST_LIDO_ADAPTER.toLowerCase()}:${TEST_WETH.toLowerCase()}`,
    );
    await book.put(bidA, NOW);
    await book.put(bidB, NOW);

    const SEL_LAST_REQ = toFunctionSelector("getLastRequestId()");
    const dispatchStEth = (toLower: string, data: Hex): Hex => {
      if (toLower === MULTICALL3_ADDRESS.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MULTICALL3_ABI, data });
        if (dec.functionName === "aggregate3") {
          const results = dec.args[0].map((sub) => ({
            success: true,
            returnData: dispatchStEth(sub.target.toLowerCase(), sub.callData),
          }));
          return encodeFunctionResult({
            abi: MULTICALL3_ABI,
            functionName: "aggregate3",
            result: results,
          });
        }
      }
      if (toLower === TEST_LIDO_WQ.toLowerCase()) {
        if (data.slice(0, 10).toLowerCase() === SEL_LAST_REQ) {
          return encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId", result: 145_000n });
        }
        return encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isPaused", result: false });
      }
      return encodeFunctionResult({ abi: QUEUE_RFQ_ABI, functionName: "filledFaceValue", result: 0n });
    };

    const mockFetch: typeof fetch = async (_input, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (req.method === "eth_blockNumber") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: `0x${BLOCK.toString(16)}` }), {
          status: 200,
        });
      }
      const call = req.params[0] as { to: string; data: Hex };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: req.id, result: dispatchStEth(call.to.toLowerCase(), call.data) }),
        { status: 200 },
      );
    };

    const sellAmount = 1_300n * 10n ** 18n;
    const resp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=${sellAmount.toString()}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch: mockFetch },
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      split: boolean;
      legs: Array<{ amount: string; bidHash: string }>;
      sellerPayout: string;
      minSellerPayout: string;
      call: { to: Address; data: Hex };
    };
    expect(body.split).toBe(true);
    expect(body.legs).toHaveLength(2);
    expect(body.legs[0]!.amount).toBe((800n * 10n ** 18n).toString());
    expect(body.legs[1]!.amount).toBe((500n * 10n ** 18n).toString());
    const pA = quotePayout(800n * 10n ** 18n, 600, 200n);
    const pB = quotePayout(500n * 10n ** 18n, 900, 200n);
    const expSeller = pA.sellerPayout + pB.sellerPayout;
    expect(body.sellerPayout).toBe(expSeller.toString());
    expect(body.call.to).toBe(MULTI_ROUTER);
    expect(body.call.data).toBe(
      encodeSplitStETH(
        [
          { amount: 800n * 10n ** 18n, bid: bidA.bid, signature: bidA.signature },
          { amount: 500n * 10n ** 18n, bid: bidB.bid, signature: bidB.signature },
        ],
        expSeller - 8n,
      ),
    );
  });
});
