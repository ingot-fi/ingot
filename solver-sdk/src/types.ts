export type Address = `0x${string}`;
export type Hex = `0x${string}`;
export type BidHash = `0x${string}`;

export type ExitRouteKind = "lido-steth" | "lido-wsteth" | "etherfi-weeth" | "maple-syrup";

export interface RelayQuoteSplitLeg {
  amount: string;
  bidHash: BidHash;
  bid: QueueBid;
  signature: Hex;
  faceValue: string;
  grossPayout: string;
  fee: string;
  sellerPayout: string;
}

export interface VerifiedSplitLeg {
  amount: bigint;
  bidHash: BidHash;
  bid: QueueBid;
  signature: Hex;
  faceValue: bigint;
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
}

export interface QueueBid {
  maker: Address;
  recipient: Address;
  adapter: Address;
  payoutToken: Address;
  discountCbp: number;
  maxQueuePos: string;
  minFaceValue: string;
  maxFaceValue: string;
  maxTotalFace: string;
  deadline: number;
  nonce: string;
  requireSafe: boolean;
  allowClaimable: boolean;
  useCallback: boolean;
}

export interface RelayQuoteResponse {
  bidHash: BidHash;
  bid: QueueBid;
  signature: Hex;
  faceValue: string;
  grossPayout: string;
  fee: string;
  sellerPayout: string;
  minSellerPayout: string;
  call: {
    to: Address;
    data: Hex;
  };
  blockNumber: number;
  validUntil: number;
  simulated: boolean;
  /** True when the relay split this exit across multiple maker bids via `MultiBidRouter`. */
  split?: boolean;
  legs?: RelayQuoteSplitLeg[];
}

export interface VerifiedQuote {
  bidHash: BidHash;
  bid: QueueBid;
  signature: Hex;
  faceValue: bigint;
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
  minSellerPayout: bigint;
  call: {
    to: Address;
    data: Hex;
  };
  blockNumber: number;
  validUntil: number;
  simulated: boolean;
  makerDiscountBps: number;
  protocolFeeBps: number;
  allInDiscountBps: number;
  split?: boolean;
  legs?: VerifiedSplitLeg[];
}

export interface LiquidExitRoute {
  id: string;
  kind: ExitRouteKind;
  sellToken: Address;
  buyToken: Address;
  adapter: Address;
  /** Required stateless `WeETHExitRouter` address when `kind === "etherfi-weeth"`. */
  router?: Address;
  /** Optional stateless `MultiBidRouter` address for verifying multi-maker split quotes. */
  multiBidRouter?: Address;
  /** Gas overhead of the 1-TX approve + requestAndFill interaction. */
  estimatedGas: bigint;
  /** Allowed rounding slack (wei) on sell-token transfer (e.g. 4 wei for stETH rebasing shares). */
  roundingSlackWei: bigint;
  /** True for non-standard ERC-20 tokens (e.g. USDT) requiring approve(0) before non-zero approve. */
  resetAllowanceFirst?: boolean;
}

export interface RelayMarketSnapshot {
  adapter: Address;
  payoutToken: Address;
  kind: string;
  label: string;
  pendingCount: number | null;
  pendingFaceWei: string | null;
  lastRequestId: string | null;
  lastFinalizedId: string | null;
  estWaitDays: number | null;
  bunker: boolean | null;
  paused: boolean | null;
}

export interface RelayQueuesResponse {
  chainId: number;
  blockNumber: number;
  fetchedAt: number;
  ethUsd: string | null;
  aave: {
    wethSupplyAprBps: number | null;
    usdcSupplyAprBps: number | null;
  };
  markets: RelayMarketSnapshot[];
  stale: boolean;
  ageSec: number;
}

export interface RelayHealthResponse {
  ok: boolean;
  service: string;
  chainId: number;
  verifyingContract: Address;
  signingEnabled: boolean;
  ts: number;
}

/** Minimal CoW Protocol batch-auction sell order (Driver `/solve` compatible). */
export interface CowAuctionOrder {
  uid: string;
  sellToken: Address;
  buyToken: Address;
  sellAmount: string;
  buyAmount: string;
  kind: "sell" | "buy";
  validTo: number;
  partiallyFillable: boolean;
}

/** CoW Protocol `GPv2Interaction.Data` tuple ready for `GPv2Settlement.settle`. */
export interface CowInteraction {
  target: Address;
  value: "0";
  callData: Hex;
}

export interface CowSolutionCandidate {
  orderUid: string;
  routeId: string;
  bidHash: BidHash;
  executedSellAmount: string;
  executedBuyAmount: string;
  surplusOverLimit: string;
  /** Positive when Ingot beats the provided competing DEX benchmark quote. */
  surplusOverBenchmark: string | null;
  savingsVsBenchmarkBps: number | null;
  gasEstimate: string;
  validUntil: number;
  simulated: boolean;
  interactions: CowInteraction[];
  quote: VerifiedQuote;
}

/** Normalized DEX aggregator RFQ quote (KyberSwap / ParaSwap / 1inch resolver compatible). */
export interface AggregatorQuote {
  source: "ingot-rfq";
  routeId: string;
  bidHash: BidHash;
  sellToken: Address;
  buyToken: Address;
  amountIn: string;
  amountOut: string;
  minAmountOut: string;
  protocolFeeAmount: string;
  makerDiscountBps: number;
  protocolFeeBps: number;
  allInDiscountBps: number;
  gasEstimate: string;
  validUntil: number;
  blockNumber: number;
  simulated: boolean;
  approvalTarget: Address;
  target: Address;
  calldata: Hex;
  savingsVsSpotBps: number | null;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
