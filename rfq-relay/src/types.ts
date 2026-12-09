export type Address = `0x${string}`;
export type Hex = `0x${string}`;
export type BidHash = `0x${string}`;

export type AdapterKind = "lido" | "etherfi" | "erc7540" | "maple";
export type MakerStatus = "active" | "paused" | "revoked";
export type BidStatus = "live" | "filled" | "cancelled" | "expired" | "invalid";
export type PauseReason = "oracle-report" | "bunker" | "admin";

/** Wire representation of QueueRFQ.QueueBid (all uint256 encoded as decimal strings). */
export interface QueueBidInput {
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

export interface SubmitBidRequest {
  chainId: number;
  bid: QueueBidInput;
  signature: Hex;
}

export interface StoredBid {
  bidHash: BidHash;
  chainId: number;
  bid: QueueBidInput;
  signature: Hex;
  filledFace: string;
  status: BidStatus;
  receivedAt: number;
  updatedAt: number;
}

export interface ClaimInfo {
  owner: Address;
  payoutToken: Address;
  faceValue: string;
  queuePosition: string;
  isSafe: boolean;
  isClaimable: boolean;
  isClaimed: boolean;
}

export interface AdapterConfig {
  adapter: Address;
  payoutToken: Address;
  kind: AdapterKind;
  symbol: string;
  decimals: number;
  enabled: boolean;
  label?: string;
  /** Optional stateless periphery `WeETHExitRouter` for 1-TX `weETH` exits (`kind === "etherfi"`). */
  weETHRouter?: Address;
  /** Optional stateless periphery `MultiBidRouter` for 1-TX multi-maker split exits. */
  multiBidRouter?: Address;
  /** Optional operator-pinned Aave v3 pool override for callback vault backing checks. */
  aavePool?: Address;
}

export interface QuoteSplitLeg {
  amount: string;
  bidHash: BidHash;
  bid: QueueBidInput;
  signature: Hex;
  faceValue: string;
  grossPayout: string;
  fee: string;
  sellerPayout: string;
}

export interface RelayLimits {
  minTtlSec: number;
  maxTtlSec: number;
  defaultMaxLiveBids: number;
  failScorePauseThreshold: number;
  reportWindowPauseSec: number;
}

export interface MakerRecord {
  address: Address;
  label: string | null;
  status: MakerStatus;
  maxLiveBids: number;
  failScore: number;
  createdAt: number;
}

export interface PauseEntry {
  reason: PauseReason;
  untilMs: number;
}

export interface MatchQuery {
  claim: ClaimInfo;
  ticketId: string;
  limit: number;
  nowSec: number;
}

export interface MatchResult {
  paused: PauseEntry | null;
  candidates: StoredBid[];
  bestRejectionReason: string | null;
}

export type NonceEvent =
  | { kind: "cancel"; nonce: string }
  | { kind: "min"; value: string };

export interface QueueMarketSnapshot {
  adapter: Address;
  payoutToken: Address;
  kind: AdapterKind;
  label: string;
  pendingCount: number | null;
  pendingFaceWei: string | null;
  lastRequestId: string | null;
  lastFinalizedId: string | null;
  estWaitDays: number | null;
  bunker: boolean | null;
  paused: boolean | null;
}

export interface QueueSnapshot {
  chainId: number;
  blockNumber: number;
  fetchedAt: number;
  ethUsd: string | null;
  aave: {
    wethSupplyAprBps: number | null;
    usdcSupplyAprBps: number | null;
  };
  markets: QueueMarketSnapshot[];
  stale: boolean;
  ageSec: number;
}

export type BenchmarkAsset = "stETH" | "weETH" | "syrupUSDC" | "syrupUSDT";
export type BenchmarkSizeUnit = "ETH" | "USD";

export interface BenchmarkPoint {
  ts: number;
  blockNumber: number;
  asset: BenchmarkAsset;
  sizeEth: number;
  cowDiscountBps: number | null;
  kyberDiscountBps: number | null;
  bestDexBps: number | null;
  dexFlagged: boolean;
  waitDays: number;
  ingot8pctBps: number;
  ingot10pctBps: number;
  ingot12pctBps: number;
  ethUsd: string | null;
}

export interface BenchmarkResponse {
  chainId: number;
  asset: BenchmarkAsset;
  sizeUnit: BenchmarkSizeUnit;
  feeBps: number;
  latest: BenchmarkPoint[];
  series: BenchmarkPoint[];
  updatedAt: number | null;
}

export interface MakerTicketItem {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  adapter: Address;
  ticketId: string;
  payoutToken: Address;
  face: string;
  recipient: Address;
  maker: Address;
  onchainStatus: "claimable" | "pending" | "claimed" | "unknown";
  claimInfo: ClaimInfo | null;
}

export interface PayoutQuote {
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
}

/**
 * Runtime secrets configured via `wrangler secret put` (never committed in wrangler.jsonc).
 * Combined with the generated `Env` from `worker-configuration.d.ts`.
 */
export type RelayEnv = Env & {
  RPC_URLS?: string;
  ADMIN_TOKEN?: string;
  /** Optional static operator-pinned JSON array of `AdapterConfig` entries. */
  ADAPTERS_JSON?: string;
};

export interface ErrorPayload {
  error: {
    code: string;
    message: string;
  };
}
