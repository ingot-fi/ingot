import { describe, expect, it } from "vitest";
import { decodeFunctionData, parseAbi } from "viem";
import {
  COW_SETTLEMENT_MAINNET,
  IngotRelayClient,
  IngotSolverAdapter,
  QuoteVerificationError,
  computeBidDigest,
  computeBidHash,
  domainSeparator,
  encodeLiquidExitCalldata,
  encodeMultiBidSplitCalldata,
  encodeTicketFillCalldata,
  quotePayout,
  verifyRelayQuote,
  type FetchLike,
  type LiquidExitRoute,
  type QueueBid,
  type RelayQuoteResponse,
} from "../src/index.js";

const RFQ = "0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8" as const;
const LIDO_ADAPTER = "0x8A209466a22d6C43c1305B5391D91De6F719Ffd4" as const;
const MAPLE_USDC_ADAPTER = "0x1111111111111111111111111111111111111111" as const;
const MAPLE_USDT_ADAPTER = "0x2222222222222222222222222222222222222222" as const;
const STETH = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84" as const;
const WSTETH = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0" as const;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as const;
const SYRUP_USDC = "0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b" as const;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
const SYRUP_USDT = "0x356B8d89c1e1239Cbbb9dE4815c39A1474d5BA7D" as const;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as const;
const MAKER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SIG = `0x${"11".repeat(64)}1b` as const;

const NOW = 1_796_710_000;

const ROUTES: LiquidExitRoute[] = [
  {
    id: "lido-steth-weth",
    kind: "lido-steth",
    sellToken: STETH,
    buyToken: WETH,
    adapter: LIDO_ADAPTER,
    estimatedGas: 725_000n,
    roundingSlackWei: 4n, // stETH 1-4 wei share rounding
  },
  {
    id: "lido-wsteth-weth",
    kind: "lido-wsteth",
    sellToken: WSTETH,
    buyToken: WETH,
    adapter: LIDO_ADAPTER,
    estimatedGas: 740_000n,
    roundingSlackWei: 4n,
  },
  {
    id: "maple-syrupusdc-usdc",
    kind: "maple-syrup",
    sellToken: SYRUP_USDC,
    buyToken: USDC,
    adapter: MAPLE_USDC_ADAPTER,
    estimatedGas: 1_850_000n,
    roundingSlackWei: 0n,
  },
  {
    id: "maple-syrupusdt-usdt",
    kind: "maple-syrup",
    sellToken: SYRUP_USDT,
    buyToken: USDT,
    adapter: MAPLE_USDT_ADAPTER,
    estimatedGas: 1_850_000n,
    roundingSlackWei: 0n,
    resetAllowanceFirst: true,
  },
];

function makeQuote(
  route: LiquidExitRoute,
  sellAmount: bigint,
  faceValue: bigint,
  discountCbp: number,
  deadline = NOW + 120,
): RelayQuoteResponse {
  const bid: QueueBid = {
    maker: MAKER,
    recipient: MAKER,
    adapter: route.adapter,
    payoutToken: route.buyToken,
    discountCbp,
    maxQueuePos: "200000",
    minFaceValue: "1",
    maxFaceValue: (10n ** 27n).toString(),
    maxTotalFace: (10n ** 27n).toString(),
    deadline,
    nonce: "1",
    requireSafe: true,
    allowClaimable: false,
    useCallback: true,
  };
  const bidHash = computeBidHash(bid);
  const p = quotePayout(faceValue, discountCbp, 200n);
  const data = encodeLiquidExitCalldata(route.kind, sellAmount, bid, SIG, p.sellerPayout);
  return {
    bidHash,
    bid,
    signature: SIG,
    faceValue: faceValue.toString(),
    grossPayout: p.grossPayout.toString(),
    fee: p.fee.toString(),
    sellerPayout: p.sellerPayout.toString(),
    minSellerPayout: p.sellerPayout.toString(),
    call: { to: route.adapter, data },
    blockNumber: 26_583_426,
    validUntil: deadline,
    simulated: true,
  };
}

describe("@ingot-fi/solver-sdk", () => {
  it("matches canonical Ingot EIP-712 Solidity/Python/Relay hashes byte-for-byte", () => {
    expect(domainSeparator(1, RFQ)).toBe(
      "0x4929669eb5d321ce246a56033d9fc36f287c335ddffa9b40b90386151431b094",
    );
    const bid: QueueBid = {
      maker: MAKER,
      recipient: MAKER,
      adapter: "0x2703aE10BAB4FD1976671b245A74aCB59fAd7896",
      payoutToken: WETH,
      discountCbp: 1179,
      maxQueuePos: "144187",
      minFaceValue: (10n ** 18n).toString(),
      maxFaceValue: (500n * 10n ** 18n).toString(),
      maxTotalFace: (1000n * 10n ** 18n).toString(),
      deadline: 1900000000,
      nonce: "7",
      requireSafe: true,
      allowClaimable: false,
      useCallback: false,
    };
    expect(computeBidHash(bid)).toBe(
      "0x7ada9a03a8e7dd5e8ad5b971c76db03a712591894e852b03b0250013284e6afd",
    );
    expect(computeBidDigest(31337, "0x5FbDB2315678afecb367f032d93F642f64180aa3", bid)).toBe(
      "0xa8fd1e7c60c3bba74b2f5f49da11931b7d701f819fbaab1936aa3dc61e296095",
    );
  });

  it("rejects tampered relay quotes (bidHash, payout math, target, calldata, short TTL)", () => {
    const route = ROUTES[0]!;
    const sell = 100n * 10n ** 18n;
    const base = makeQuote(route, sell, sell, 1000);
    const opts = {
      protocolFeeCbp: 200n,
      nowSec: NOW,
      minRemainingTtlSec: 12,
      requireSimulated: true,
      expected: {
        mode: "liquid" as const,
        kind: route.kind,
        sellAmount: sell,
        adapter: route.adapter,
        payoutToken: route.buyToken,
        roundingSlackWei: 4n,
      },
    };

    const ok = verifyRelayQuote(base, opts);
    expect(ok.minSellerPayout).toBe(ok.sellerPayout - 4n);

    // Relay response already incorporating exact 4-wei rounding slack verifies cleanly; 5-wei slack rejects.
    const minOut4 = BigInt(base.sellerPayout) - 4n;
    const withSlack4: RelayQuoteResponse = {
      ...base,
      minSellerPayout: minOut4.toString(),
      call: {
        to: route.adapter,
        data: encodeLiquidExitCalldata(route.kind, sell, base.bid, SIG, minOut4),
      },
    };
    expect(verifyRelayQuote(withSlack4, opts).minSellerPayout).toBe(minOut4);

    const minOut5 = BigInt(base.sellerPayout) - 5n;
    const withSlack5: RelayQuoteResponse = {
      ...base,
      minSellerPayout: minOut5.toString(),
      call: {
        to: route.adapter,
        data: encodeLiquidExitCalldata(route.kind, sell, base.bid, SIG, minOut5),
      },
    };
    expect(() => verifyRelayQuote(withSlack5, opts)).toThrow(QuoteVerificationError);

    expect(() =>
      verifyRelayQuote({ ...base, bidHash: `0x${"00".repeat(32)}` }, opts),
    ).toThrow(QuoteVerificationError);

    expect(() =>
      verifyRelayQuote({ ...base, sellerPayout: (BigInt(base.sellerPayout) - 1n).toString() }, opts),
    ).toThrow(QuoteVerificationError);

    expect(() =>
      verifyRelayQuote({ ...base, call: { ...base.call, to: MAKER } }, opts),
    ).toThrow(QuoteVerificationError);

    expect(() =>
      verifyRelayQuote({ ...base, call: { ...base.call, data: `${base.call.data.slice(0, -2)}ff` as `0x${string}` } }, opts),
    ).toThrow(QuoteVerificationError);

    const short = makeQuote(route, sell, sell, 1000, NOW + 5);
    expect(() => verifyRelayQuote(short, opts)).toThrow(QuoteVerificationError);
  });

  it("solves a 500 stETH CoW auction omitting stateless GPv2Settlement by default and supports opt-in simulateAsSeller", async () => {
    const route = ROUTES[0]!;
    const sell = 500n * 10n ** 18n;
    const raw = { ...makeQuote(route, sell, sell, 950), simulated: false };
    const seenUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const u = String(input);
      seenUrls.push(u);
      const isSim = u.includes("seller=");
      return new Response(JSON.stringify({ ...raw, simulated: isSim }), { status: 200 });
    };

    const client = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn,
      nowSec: () => NOW,
    });
    const solver = new IngotSolverAdapter(client, ROUTES);

    // Competing DEX benchmark loses 18.50 bps (499.075 WETH)
    const dexBench = (sell * 998_150n) / 1_000_000n;
    const sol = await solver.solveCowOrder(
      {
        uid: "0xabc",
        sellToken: STETH,
        buyToken: WETH,
        sellAmount: sell.toString(),
        buyAmount: dexBench.toString(),
        kind: "sell",
        validTo: NOW + 600,
        partiallyFillable: false,
      },
      { benchmarkBuyAmount: dexBench, requireBeatBenchmark: true },
    );

    // Default skips seller=GPv2Settlement so pre-settlement zero balances do not falsely return null.
    expect(seenUrls[0]).not.toContain("seller=");
    expect(sol).not.toBeNull();
    expect(sol!.simulated).toBe(false);
    expect(sol!.interactions.length).toBe(2); // approve + requestAndFillStETH
    expect(sol!.interactions[0]!.target).toBe(STETH);
    expect(sol!.interactions[1]!.target).toBe(LIDO_ADAPTER);
    expect(sol!.savingsVsBenchmarkBps!).toBeCloseTo(7.01, 1);

    // Opt-in simulateAsSeller passes seller=GPv2Settlement and requires simulated=true.
    const simSol = await solver.solveCowOrder(
      {
        uid: "0xsim",
        sellToken: STETH,
        buyToken: WETH,
        sellAmount: sell.toString(),
        buyAmount: dexBench.toString(),
        kind: "sell",
        validTo: NOW + 600,
        partiallyFillable: false,
      },
      { simulateAsSeller: true },
    );
    expect(seenUrls[1]).toContain(`seller=${COW_SETTLEMENT_MAINNET}`);
    expect(simSol!.simulated).toBe(true);

    // Verify locally re-encoded minSellerPayout includes 4 wei stETH rounding slack
    const decoded = decodeFunctionData({
      abi: parseAbi([
        "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
        "function requestAndFillStETH(uint256,QueueBid,bytes,uint256,bytes)",
      ]),
      data: sol!.interactions[1]!.callData,
    });
    expect(decoded.args[3]).toBe(BigInt(raw.sellerPayout) - 4n);
  });

  it("verifies lido-wsteth and >1,000 stETH whale batch calldata (requestAndFillStETHBatch)", async () => {
    const wstRoute = ROUTES[1]!;
    const wstSell = 100n * 10n ** 18n;
    const stEthFace = 120n * 10n ** 18n;
    const rawWst = { ...makeQuote(wstRoute, wstSell, stEthFace, 400), simulated: false };
    let seenWstUrl = "";
    const wstClient = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async (u) => {
        seenWstUrl = String(u);
        return new Response(JSON.stringify(rawWst), { status: 200 });
      },
      nowSec: () => NOW,
    });
    const wstSol = await new IngotSolverAdapter(wstClient, ROUTES).solveCowOrder({
      uid: "0xwst",
      sellToken: WSTETH,
      buyToken: WETH,
      sellAmount: wstSell.toString(),
      buyAmount: "1",
      kind: "sell",
      validTo: NOW + 600,
      partiallyFillable: false,
    });
    expect(seenWstUrl).toContain(`wstETH=${wstSell.toString()}`);
    expect(wstSol).not.toBeNull();
    const decWst = decodeFunctionData({
      abi: parseAbi([
        "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
        "function requestAndFillWstETH(uint256,QueueBid,bytes,uint256,bytes)",
      ]),
      data: wstSol!.interactions[1]!.callData,
    });
    expect(decWst.functionName).toBe("requestAndFillWstETH");
    expect(decWst.args[0]).toBe(wstSell);

    // 2,500 stETH batch -> 3 chunks [1000, 1000, 500], 3 * 4 = 12 wei rounding slack
    const stRoute = ROUTES[0]!;
    const batchSell = 2500n * 10n ** 18n;
    const c1 = quotePayout(1000n * 10n ** 18n, 500, 200n);
    const c3 = quotePayout(500n * 10n ** 18n, 500, 200n);
    const grossSum = c1.grossPayout * 2n + c3.grossPayout;
    const feeSum = c1.fee * 2n + c3.fee;
    const sellerSum = c1.sellerPayout * 2n + c3.sellerPayout;
    const minBatchOut = sellerSum - 12n;
    const baseBid = makeQuote(stRoute, 100n * 10n ** 18n, 100n * 10n ** 18n, 500).bid;
    const batchResp: RelayQuoteResponse = {
      bidHash: computeBidHash(baseBid),
      bid: baseBid,
      signature: SIG,
      faceValue: batchSell.toString(),
      grossPayout: grossSum.toString(),
      fee: feeSum.toString(),
      sellerPayout: sellerSum.toString(),
      minSellerPayout: minBatchOut.toString(),
      call: {
        to: stRoute.adapter,
        data: encodeLiquidExitCalldata("lido-steth", batchSell, baseBid, SIG, minBatchOut),
      },
      blockNumber: 26_583_426,
      validUntil: NOW + 120,
      simulated: false,
    };
    const verifiedBatch = verifyRelayQuote(batchResp, {
      protocolFeeCbp: 200n,
      nowSec: NOW,
      requireSimulated: false,
      expected: {
        mode: "liquid",
        kind: "lido-steth",
        sellAmount: batchSell,
        adapter: stRoute.adapter,
        payoutToken: WETH,
        roundingSlackWei: 4n,
      },
    });
    expect(verifiedBatch.minSellerPayout).toBe(minBatchOut);
    const decBatch = decodeFunctionData({
      abi: parseAbi([
        "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
        "function requestAndFillStETHBatch(uint256,QueueBid,bytes,uint256,bytes)",
      ]),
      data: verifiedBatch.call.data,
    });
    expect(decBatch.functionName).toBe("requestAndFillStETHBatch");
    expect(decBatch.args[3]).toBe(minBatchOut);
  });

  it("solves a 5M syrupUSDC exit beating -52% DEX quote and supports resetAllowanceFirst on syrupUSDT", async () => {
    const usdcRoute = ROUTES[2]!;
    const shares = 5_000_000_000_000n; // 5M shares (6 dec)
    const face = 5_984_985_000_000n;   // ~$5.98M USDC face
    const raw = makeQuote(usdcRoute, shares, face, 2000); // 20 bp maker + 2 bp fee = 22 bp

    const client = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async () => new Response(JSON.stringify(raw), { status: 200 }),
      nowSec: () => NOW,
    });
    const solver = new IngotSolverAdapter(client, ROUTES);

    const dexOut = (face * 477_200n) / 1_000_000n; // -5,228 bp DEX crash
    const agg = await solver.quoteForAggregator({
      sellToken: SYRUP_USDC,
      buyToken: USDC,
      amountIn: shares,
      spotBenchmarkOut: dexOut,
      requireSimulated: false,
    });
    expect(agg).not.toBeNull();
    expect(agg!.allInDiscountBps).toBe(22);
    expect(agg!.savingsVsSpotBps!).toBeGreaterThan(10_000); // > +100% more USDC than broken DEX pool!

    // syrupUSDT emits approve(0) -> approve(amount) -> requestAndFill
    const usdtRoute = ROUTES[3]!;
    const rawT = makeQuote(usdtRoute, 100_000_000_000n, 115_000_000_000n, 2500);
    const clientT = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async () => new Response(JSON.stringify(rawT), { status: 200 }),
      nowSec: () => NOW,
    });
    const solT = await new IngotSolverAdapter(clientT, ROUTES).solveCowOrder({
      uid: "0xusdt",
      sellToken: SYRUP_USDT,
      buyToken: USDT,
      sellAmount: BigInt(100_000e6).toString(),
      buyAmount: "1",
      kind: "sell",
      validTo: NOW + 600,
      partiallyFillable: false,
    });
    expect(solT!.interactions.length).toBe(3);
  });

  it("verifies ticket-mode quote via QueueRFQ.fillBid and returns null on 404", async () => {
    const bid: QueueBid = {
      maker: MAKER,
      recipient: MAKER,
      adapter: LIDO_ADAPTER,
      payoutToken: WETH,
      discountCbp: 1000,
      maxQueuePos: "145000",
      minFaceValue: "1",
      maxFaceValue: (1000n * 10n ** 18n).toString(),
      maxTotalFace: (1000n * 10n ** 18n).toString(),
      deadline: NOW + 120,
      nonce: "2",
      requireSafe: true,
      allowClaimable: false,
      useCallback: false,
    };
    const face = 100n * 10n ** 18n;
    const p = quotePayout(face, 1000, 200n);
    const resp: RelayQuoteResponse = {
      bidHash: computeBidHash(bid),
      bid,
      signature: SIG,
      faceValue: face.toString(),
      grossPayout: p.grossPayout.toString(),
      fee: p.fee.toString(),
      sellerPayout: p.sellerPayout.toString(),
      minSellerPayout: p.sellerPayout.toString(),
      call: { to: RFQ, data: encodeTicketFillCalldata(bid, SIG, 143580n, p.sellerPayout) },
      blockNumber: 26_583_426,
      validUntil: NOW + 120,
      simulated: true,
    };
    const client = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async (u) =>
        String(u).includes("ticketId=999")
          ? new Response(JSON.stringify({ error: { code: "no_fillable_quote", message: "none" } }), { status: 404 })
          : new Response(JSON.stringify(resp), { status: 200 }),
      nowSec: () => NOW,
    });

    const q = await client.quoteTicket({ adapter: LIDO_ADAPTER, payoutToken: WETH, ticketId: 143580n });
    expect(q!.sellerPayout).toBe(p.sellerPayout);
    expect(await client.quoteTicket({ adapter: LIDO_ADAPTER, payoutToken: WETH, ticketId: 999n })).toBeNull();
  });

  it("verifies etherfi-weeth and approves WeETHExitRouter instead of adapter", async () => {
    const EF_ADAPTER = "0xC2501280F1579A62C127883C615720CE8ec737A5" as const;
    const WEETH = "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee" as const;
    const WEETH_ROUTER = "0x3333333333333333333333333333333333333333" as const;
    const weRoute: LiquidExitRoute = {
      id: "etherfi-weeth-weth",
      kind: "etherfi-weeth",
      sellToken: WEETH,
      buyToken: WETH,
      adapter: EF_ADAPTER,
      router: WEETH_ROUTER,
      estimatedGas: 770_000n,
      roundingSlackWei: 4n,
    };
    const sellAmt = 100n * 10n ** 18n;
    const face = 111n * 10n ** 18n;
    const p = quotePayout(face, 850, 200n);
    const minOut = p.sellerPayout - 4n;
    const bid: QueueBid = {
      ...makeQuote(ROUTES[0]!, sellAmt, face, 850).bid,
      adapter: EF_ADAPTER,
    };
    const resp: RelayQuoteResponse = {
      bidHash: computeBidHash(bid),
      bid,
      signature: SIG,
      faceValue: face.toString(),
      grossPayout: p.grossPayout.toString(),
      fee: p.fee.toString(),
      sellerPayout: p.sellerPayout.toString(),
      minSellerPayout: minOut.toString(),
      call: {
        to: WEETH_ROUTER,
        data: encodeLiquidExitCalldata("etherfi-weeth", sellAmt, bid, SIG, minOut),
      },
      blockNumber: 26_583_426,
      validUntil: NOW + 120,
      simulated: false,
    };

    let seenUrl = "";
    const client = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async (u) => {
        seenUrl = String(u);
        return new Response(JSON.stringify(resp), { status: 200 });
      },
      nowSec: () => NOW,
    });
    const solver = new IngotSolverAdapter(client, [weRoute]);
    const sol = await solver.solveCowOrder({
      uid: "0xweeth",
      sellToken: WEETH,
      buyToken: WETH,
      sellAmount: sellAmt.toString(),
      buyAmount: "1",
      kind: "sell",
      validTo: NOW + 600,
      partiallyFillable: false,
    });
    expect(seenUrl).toContain(`weETH=${sellAmt.toString()}`);
    expect(sol).not.toBeNull();
    expect(sol!.interactions[1]!.target).toBe(WEETH_ROUTER);
    const decApprove = decodeFunctionData({
      abi: parseAbi(["function approve(address spender, uint256 amount)"]),
      data: sol!.interactions[0]!.callData,
    });
    expect(decApprove.args[0]).toBe(WEETH_ROUTER);

    const agg = await solver.quoteForAggregator({
      sellToken: WEETH,
      buyToken: WETH,
      amountIn: sellAmt,
    });
    expect(agg!.approvalTarget).toBe(WEETH_ROUTER);
    expect(agg!.target).toBe(WEETH_ROUTER);
  });

  it("verifies multi-maker splitStETH quote, approves MultiBidRouter, and rejects tampered legs", async () => {
    const MULTI_ROUTER = "0x4444444444444444444444444444444444444444" as const;
    const splitRoute: LiquidExitRoute = {
      ...ROUTES[0]!,
      multiBidRouter: MULTI_ROUTER,
    };
    const amtA = 800n * 10n ** 18n;
    const amtB = 500n * 10n ** 18n;
    const totalSell = amtA + amtB;
    const bidA = makeQuote(ROUTES[0]!, amtA, amtA, 600).bid;
    const bidB: QueueBid = { ...makeQuote(ROUTES[0]!, amtB, amtB, 900).bid, nonce: "2" };
    const pA = quotePayout(amtA, 600, 200n);
    const pB = quotePayout(amtB, 900, 200n);
    const sumGross = pA.grossPayout + pB.grossPayout;
    const sumFee = pA.fee + pB.fee;
    const sumSeller = pA.sellerPayout + pB.sellerPayout;
    const minOut = sumSeller - 8n; // 2 chunks * 4 wei

    const splitResp: RelayQuoteResponse = {
      bidHash: computeBidHash(bidA),
      bid: bidA,
      signature: SIG,
      faceValue: totalSell.toString(),
      grossPayout: sumGross.toString(),
      fee: sumFee.toString(),
      sellerPayout: sumSeller.toString(),
      minSellerPayout: minOut.toString(),
      call: {
        to: MULTI_ROUTER,
        data: encodeMultiBidSplitCalldata(
          "lido-steth",
          LIDO_ADAPTER,
          [
            { amount: amtA, bid: bidA, signature: SIG },
            { amount: amtB, bid: bidB, signature: SIG },
          ],
          minOut,
        ),
      },
      blockNumber: 26_583_426,
      validUntil: NOW + 120,
      simulated: false,
      split: true,
      legs: [
        {
          amount: amtA.toString(),
          bidHash: computeBidHash(bidA),
          bid: bidA,
          signature: SIG,
          faceValue: amtA.toString(),
          grossPayout: pA.grossPayout.toString(),
          fee: pA.fee.toString(),
          sellerPayout: pA.sellerPayout.toString(),
        },
        {
          amount: amtB.toString(),
          bidHash: computeBidHash(bidB),
          bid: bidB,
          signature: SIG,
          faceValue: amtB.toString(),
          grossPayout: pB.grossPayout.toString(),
          fee: pB.fee.toString(),
          sellerPayout: pB.sellerPayout.toString(),
        },
      ],
    };

    const client = new IngotRelayClient({
      relayUrl: "https://api.ingot.fi",
      queueRfq: RFQ,
      fetchFn: async () => new Response(JSON.stringify(splitResp), { status: 200 }),
      nowSec: () => NOW,
    });
    const solver = new IngotSolverAdapter(client, [splitRoute]);
    const sol = await solver.solveCowOrder({
      uid: "0xsplit",
      sellToken: STETH,
      buyToken: WETH,
      sellAmount: totalSell.toString(),
      buyAmount: "1",
      kind: "sell",
      validTo: NOW + 600,
      partiallyFillable: false,
    });
    expect(sol).not.toBeNull();
    expect(sol!.quote.split).toBe(true);
    expect(sol!.quote.legs).toHaveLength(2);
    expect(sol!.interactions[1]!.target).toBe(MULTI_ROUTER);
    const decApp = decodeFunctionData({
      abi: parseAbi(["function approve(address spender, uint256 amount)"]),
      data: sol!.interactions[0]!.callData,
    });
    expect(decApp.args[0]).toBe(MULTI_ROUTER);

    // Reject when multiBidRouter is not explicitly configured on route (fail-closed)
    expect(() =>
      verifyRelayQuote(splitResp, {
        protocolFeeCbp: 200n,
        nowSec: NOW,
        requireSimulated: false,
        expected: {
          mode: "liquid",
          kind: "lido-steth",
          sellAmount: totalSell,
          adapter: LIDO_ADAPTER,
          payoutToken: WETH,
          roundingSlackWei: 4n,
        },
      }),
    ).toThrow(QuoteVerificationError);

    // Reject tampered second leg sellerPayout
    const tampered: RelayQuoteResponse = {
      ...splitResp,
      legs: [
        splitResp.legs![0]!,
        { ...splitResp.legs![1]!, sellerPayout: (pB.sellerPayout + 1n).toString() },
      ],
    };
    expect(() =>
      verifyRelayQuote(tampered, {
        protocolFeeCbp: 200n,
        nowSec: NOW,
        requireSimulated: false,
        expected: {
          mode: "liquid",
          kind: "lido-steth",
          sellAmount: totalSell,
          adapter: LIDO_ADAPTER,
          payoutToken: WETH,
          roundingSlackWei: 4n,
          multiBidRouter: MULTI_ROUTER,
        },
      }),
    ).toThrow(QuoteVerificationError);
  });
});
