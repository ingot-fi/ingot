/**
 * Drop-in CoW Protocol batch-auction solver adapter & DEX aggregator quote adapter.
 *
 * Emits exact `GPv2Interaction.Data[]` (`approve` + `requestAndFill*`) routed from
 * `GPv2Settlement` (`0x9008D19f58AAbD9eD0D60971565AA8510560ab41`) so any CoW solver
 * can compete on large `stETH`, `syrupUSDC`, `syrupUSDT`, and `syrupUSDG` exit auctions
 * using Ingot maker bids backed JIT by Aave v3.
 */
import { getAddress } from "viem";
import type { IngotRelayClient } from "./client.js";
import type {
  Address,
  AggregatorQuote,
  CowAuctionOrder,
  CowInteraction,
  CowSolutionCandidate,
  LiquidExitRoute,
} from "./types.js";
import { encodeApprove } from "./verify.js";

/** Canonical Ethereum mainnet CoW Protocol GPv2Settlement contract. */
export const COW_SETTLEMENT_MAINNET: Address = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";

function computeSavingsBps(ingotOut: bigint, benchmarkOut: bigint): number | null {
  if (benchmarkOut <= 0n) return null;
  const diff = ingotOut - benchmarkOut;
  // Scale to 0.01 bp precision without float precision loss on large uint256
  const scaled = (diff * 1_000_000n) / benchmarkOut;
  return Number(scaled) / 100;
}

export class IngotSolverAdapter {
  private readonly client: IngotRelayClient;
  private readonly routesByPair = new Map<string, LiquidExitRoute>();
  private readonly settlementContract: Address;

  constructor(
    client: IngotRelayClient,
    routes: readonly LiquidExitRoute[],
    settlementContract: Address = COW_SETTLEMENT_MAINNET,
  ) {
    this.client = client;
    this.settlementContract = getAddress(settlementContract);
    for (const r of routes) {
      this.routesByPair.set(pairKey(r.sellToken, r.buyToken), r);
    }
  }

  findRoute(sellToken: Address, buyToken: Address): LiquidExitRoute | undefined {
    return this.routesByPair.get(pairKey(sellToken, buyToken));
  }

  listRoutes(): LiquidExitRoute[] {
    return Array.from(this.routesByPair.values());
  }

  /**
   * Evaluate a CoW Protocol sell order against Ingot's live RFQ relay.
   * Returns `null` if the pair is unsupported, no bid fills it, or output < `order.buyAmount`.
   *
   * Note: `GPv2Settlement` is stateless and holds zero user tokens between batches (tokens arrive
   * via `VaultRelayer` inside `settle()`). Passing `seller=GPv2Settlement` to `/v1/quote` without
   * state overrides reverts `BALANCE`/`ALLOWANCE`. By default `simulateAsSeller` is `false` so
   * CoW's own Driver simulates the complete `settle()` batch with inflows; set `simulateAsSeller: true`
   * only when quoting against a pre-funded, pre-approved settlement/solver address.
   */
  async solveCowOrder(
    order: CowAuctionOrder,
    opts: {
      benchmarkBuyAmount?: bigint;
      requireBeatBenchmark?: boolean;
      requireSimulated?: boolean;
      simulateAsSeller?: boolean;
    } = {},
  ): Promise<CowSolutionCandidate | null> {
    if (order.kind !== "sell") return null;
    const route = this.findRoute(order.sellToken, order.buyToken);
    if (!route) return null;

    const sellAmount = BigInt(order.sellAmount);
    const limitBuy = BigInt(order.buyAmount);
    if (sellAmount <= 0n) return null;

    const shouldSimAsSeller = Boolean(opts.simulateAsSeller || opts.requireSimulated);
    const reqParams: {
      route: LiquidExitRoute;
      sellAmount: bigint;
      seller?: Address;
      requireSimulated: boolean;
    } = {
      route,
      sellAmount,
      requireSimulated: opts.requireSimulated ?? shouldSimAsSeller,
    };
    if (shouldSimAsSeller) {
      reqParams.seller = this.settlementContract;
    }
    const quote = await this.client.quoteLiquidExit(reqParams);
    if (!quote) return null;

    // Must respect the user's CoW limit price using our verified `minSellerPayout`
    if (quote.minSellerPayout < limitBuy) return null;

    const bench = opts.benchmarkBuyAmount;
    const surplusOverBenchmark = bench !== undefined ? quote.minSellerPayout - bench : null;
    if (opts.requireBeatBenchmark && surplusOverBenchmark !== null && surplusOverBenchmark <= 0n) {
      return null;
    }

    const spender = getAddress(quote.call.to);
    const interactions: CowInteraction[] = [];
    if (route.resetAllowanceFirst) {
      interactions.push({
        target: getAddress(route.sellToken),
        value: "0",
        callData: encodeApprove(spender, 0n),
      });
    }
    interactions.push({
      target: getAddress(route.sellToken),
      value: "0",
      callData: encodeApprove(spender, sellAmount),
    });
    interactions.push({
      target: quote.call.to,
      value: "0",
      callData: quote.call.data,
    });

    return {
      orderUid: order.uid,
      routeId: route.id,
      bidHash: quote.bidHash,
      executedSellAmount: sellAmount.toString(),
      executedBuyAmount: quote.minSellerPayout.toString(),
      surplusOverLimit: (quote.minSellerPayout - limitBuy).toString(),
      surplusOverBenchmark: surplusOverBenchmark !== null ? surplusOverBenchmark.toString() : null,
      savingsVsBenchmarkBps: bench !== undefined ? computeSavingsBps(quote.minSellerPayout, bench) : null,
      gasEstimate: route.estimatedGas.toString(),
      validUntil: quote.validUntil,
      simulated: quote.simulated,
      interactions,
      quote,
    };
  }

  /**
   * Produce a normalized DEX aggregator quote (KyberSwap / ParaSwap / 1inch resolver format).
   */
  async quoteForAggregator(params: {
    sellToken: Address;
    buyToken: Address;
    amountIn: bigint;
    routerAddress?: Address;
    spotBenchmarkOut?: bigint;
    requireSimulated?: boolean;
    simulateAsSeller?: boolean;
  }): Promise<AggregatorQuote | null> {
    const route = this.findRoute(params.sellToken, params.buyToken);
    if (!route || params.amountIn <= 0n) return null;

    const shouldSimAsSeller = Boolean(
      params.routerAddress && (params.simulateAsSeller || params.requireSimulated),
    );
    const reqParams: {
      route: LiquidExitRoute;
      sellAmount: bigint;
      seller?: Address;
      requireSimulated: boolean;
    } = {
      route,
      sellAmount: params.amountIn,
      requireSimulated: params.requireSimulated ?? shouldSimAsSeller,
    };
    if (shouldSimAsSeller && params.routerAddress) {
      reqParams.seller = params.routerAddress;
    }
    const quote = await this.client.quoteLiquidExit(reqParams);
    if (!quote) return null;

    return {
      source: "ingot-rfq",
      routeId: route.id,
      bidHash: quote.bidHash,
      sellToken: getAddress(route.sellToken),
      buyToken: getAddress(route.buyToken),
      amountIn: params.amountIn.toString(),
      amountOut: quote.sellerPayout.toString(),
      minAmountOut: quote.minSellerPayout.toString(),
      protocolFeeAmount: quote.fee.toString(),
      makerDiscountBps: quote.makerDiscountBps,
      protocolFeeBps: quote.protocolFeeBps,
      allInDiscountBps: quote.allInDiscountBps,
      gasEstimate: route.estimatedGas.toString(),
      validUntil: quote.validUntil,
      blockNumber: quote.blockNumber,
      simulated: quote.simulated,
      approvalTarget: getAddress(quote.call.to),
      target: quote.call.to,
      calldata: quote.call.data,
      savingsVsSpotBps:
        params.spotBenchmarkOut !== undefined
          ? computeSavingsBps(quote.minSellerPayout, params.spotBenchmarkOut)
          : null,
    };
  }
}

function pairKey(sellToken: Address, buyToken: Address): string {
  return `${sellToken.toLowerCase()}->${buyToken.toLowerCase()}`;
}
