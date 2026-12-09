/**
 * Zero-signing EIP-712 hashing, signature verification, deterministic payout math,
 * and ABI encoders/decoders mirroring `contracts/src/QueueRFQ.sol` byte-for-byte.
 *
 * SECURITY INVARIANT (P-07): This module and the entire relay contain NO private key
 * handling and NO signing code paths.
 */
import {
  concatHex,
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  recoverAddress,
  stringToHex,
  zeroAddress,
} from "viem";
import type { Address, BidHash, ClaimInfo, Hex, PayoutQuote, QueueBidInput } from "./types.js";

export const CBP_DENOM = 1_000_000n;
export const MAX_FEE_CBP = 500n;
export const MAX_UINT256 = (1n << 256n) - 1n;
export const SECP256K1N_HALF =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export const EIP1271_MAGIC: Hex = "0x1626ba7e";
export const EIP1271_GAS = 200_000n; // Audit v2 N-05
export const CALLBACK_GAS = 1_000_000n; // Audit v2 R-10

export const SETTLEMENT_DOMAIN_NAME = "Ingot";
export const SETTLEMENT_DOMAIN_VERSION = "1";
export const RELAY_CANCEL_DOMAIN_NAME = "IngotRelay";
export const RELAY_CANCEL_DOMAIN_VERSION = "1";

const EIP712_DOMAIN_TYPEHASH = keccak256(
  stringToHex(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
  ),
);
const NAME_HASH = keccak256(stringToHex(SETTLEMENT_DOMAIN_NAME));
const VERSION_HASH = keccak256(stringToHex(SETTLEMENT_DOMAIN_VERSION));

const RELAY_NAME_HASH = keccak256(stringToHex(RELAY_CANCEL_DOMAIN_NAME));
const RELAY_VERSION_HASH = keccak256(stringToHex(RELAY_CANCEL_DOMAIN_VERSION));

export const BID_TYPEHASH = keccak256(
  stringToHex(
    "QueueBid(" +
      "address maker," +
      "address recipient," +
      "address adapter," +
      "address payoutToken," +
      "uint32 discountCbp," +
      "uint256 maxQueuePos," +
      "uint256 minFaceValue," +
      "uint256 maxFaceValue," +
      "uint256 maxTotalFace," +
      "uint256 deadline," +
      "uint256 nonce," +
      "bool requireSafe," +
      "bool allowClaimable," +
      "bool useCallback)",
  ),
);

export const CANCEL_BID_TYPEHASH = keccak256(
  stringToHex("CancelBid(bytes32 bidHash,uint256 issuedAt)"),
);

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** Strict EIP-55 checksum check — rejects wrong case and malformed strings. */
export function isStrictEip55(value: string): value is Address {
  if (!ADDR_RE.test(value)) return false;
  try {
    return getAddress(value) === value;
  } catch {
    return false;
  }
}

export function isZeroAddress(addr: Address): boolean {
  return addr.toLowerCase() === zeroAddress;
}

export function domainSeparator(chainId: number, verifyingContract: Address): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, BigInt(chainId), verifyingContract],
    ),
  );
}

export function relayCancelDomainSeparator(
  chainId: number,
  verifyingContract: Address,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [
        EIP712_DOMAIN_TYPEHASH,
        RELAY_NAME_HASH,
        RELAY_VERSION_HASH,
        BigInt(chainId),
        verifyingContract,
      ],
    ),
  );
}

export function hashBid(bid: QueueBidInput): BidHash {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bool" },
        { type: "bool" },
        { type: "bool" },
      ],
      [
        BID_TYPEHASH,
        bid.maker,
        bid.recipient,
        bid.adapter,
        bid.payoutToken,
        BigInt(bid.discountCbp),
        BigInt(bid.maxQueuePos),
        BigInt(bid.minFaceValue),
        BigInt(bid.maxFaceValue),
        BigInt(bid.maxTotalFace),
        BigInt(bid.deadline),
        BigInt(bid.nonce),
        bid.requireSafe,
        bid.allowClaimable,
        bid.useCallback,
      ],
    ),
  ).toLowerCase() as BidHash;
}

export function hashBidDigest(
  chainId: number,
  verifyingContract: Address,
  bid: QueueBidInput,
): Hex {
  const ds = domainSeparator(chainId, verifyingContract);
  const bh = hashBid(bid);
  return keccak256(concatHex(["0x1901", ds, bh]));
}

export function hashCancelBidDigest(
  chainId: number,
  verifyingContract: Address,
  bidHash: BidHash,
  issuedAt: number,
): Hex {
  const ds = relayCancelDomainSeparator(chainId, verifyingContract);
  const structHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [CANCEL_BID_TYPEHASH, bidHash, BigInt(issuedAt)],
    ),
  );
  return keccak256(concatHex(["0x1901", ds, structHash]));
}

/**
 * Validate a 65-byte ECDSA signature with strict low-s and v in {27, 28},
 * matching `QueueRFQ._verifySignature`.
 */
export function parseStrictEcdsa(
  signature: Hex,
): { r: bigint; s: bigint; v: 27 | 28 } | null {
  if (signature.length !== 132) return null; // 0x + 65 * 2
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  if (v !== 27 && v !== 28) return null;
  if (r === 0n || s === 0n || s > SECP256K1N_HALF) return null;
  return { r, s, v };
}

export async function recoverStrictEoa(
  digest: Hex,
  signature: Hex,
): Promise<Address | null> {
  if (!parseStrictEcdsa(signature)) return null;
  try {
    const recovered = await recoverAddress({ hash: digest, signature });
    return getAddress(recovered);
  } catch {
    return null;
  }
}

/**
 * Exact BigInt mirror of `QueueRFQ.quotePayout`:
 *   grossPayout = floor(faceValue * (1_000_000 - discountCbp) / 1_000_000)
 *   fee         = protocolFeeCbp == 0 ? 0 : ceil(faceValue * protocolFeeCbp / 1_000_000)
 *   sellerPayout = grossPayout - fee
 */
export function quotePayout(
  faceValue: bigint,
  discountCbp: number,
  protocolFeeCbp: bigint,
): PayoutQuote {
  if (faceValue < 0n || faceValue > MAX_UINT256) {
    throw new Error("FaceValueOutOfRange");
  }
  if (!Number.isInteger(discountCbp) || discountCbp < 0 || discountCbp >= Number(CBP_DENOM)) {
    throw new Error("InvalidDiscount");
  }
  if (protocolFeeCbp < 0n || protocolFeeCbp > MAX_FEE_CBP) {
    throw new Error("FeeTooHigh");
  }
  const grossPayout = (faceValue * (CBP_DENOM - BigInt(discountCbp))) / CBP_DENOM;
  const fee =
    protocolFeeCbp === 0n || faceValue === 0n
      ? 0n
      : (faceValue * protocolFeeCbp + CBP_DENOM - 1n) / CBP_DENOM;
  if (fee > grossPayout) {
    throw new Error("FeeExceedsPayout");
  }
  const sellerPayout = grossPayout - fee;
  return { grossPayout, fee, sellerPayout };
}

export const QUEUE_RFQ_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function fillBid(QueueBid bid, bytes signature, uint256 ticketId, uint256 minSellerPayout, bytes makerData) external returns (uint256 sellerPayout, uint256 fee)",
  "function minValidNonce(address maker) external view returns (uint256)",
  "function isNonceCancelled(address maker, uint256 nonce) external view returns (bool)",
  "function filledFaceValue(bytes32 bidHash) external view returns (uint256)",
  "function protocolFeeCbp() external view returns (uint256)",
  "event BidFilled(bytes32 indexed bidHash, address indexed maker, address indexed seller, address payoutRecipient, address adapter, uint256 ticketId, address payoutToken, uint256 faceValue, uint256 grossPayout, uint256 sellerPayout, uint256 protocolFee)",
  "event NonceCancelled(address indexed maker, uint256 indexed nonce)",
  "event MinNonceUpdated(address indexed maker, uint256 newMinValidNonce)",
  "error ZeroAddress()",
  "error FeeTooHigh()",
  "error Reentrancy()",
  "error BidExpired()",
  "error InvalidDiscount()",
  "error NonceInvalidated()",
  "error InvalidSignature()",
  "error AlreadyClaimed()",
  "error NotTicketOwner()",
  "error PayoutTokenMismatch()",
  "error UnsafeQueueState()",
  "error AlreadyClaimable()",
  "error QueuePositionTooFar()",
  "error FaceValueOutOfBounds()",
  "error BudgetExceeded()",
  "error FeeExceedsPayout()",
  "error SlippageExceeded()",
  "error InsufficientDelivery()",
  "error NonceNotIncreased()",
  "error SelfPayoutForbidden()",
  "error InvalidPayoutRecipient()",
  "error InvalidTicketRecipient()",
  "error MakerCallbackFailed()",
  "error PeriodCapExceeded()",
  "error PerFillCapExceeded()",
  "error OnlyQueueRFQ()",
  "error InsufficientAaveWithdraw()",
  "error AdapterNotAllowed()",
  "error VaultPaused()",
  "error TicketNotReceived()",
]);

export const ADAPTER_ABI = parseAbi([
  "struct ClaimInfo { address owner; address payoutToken; uint256 faceValue; uint256 queuePosition; bool isSafe; bool isClaimable; bool isClaimed; }",
  "function getClaimInfo(uint256 ticketId) external view returns (ClaimInfo info)",
]);

export const LIDO_ADAPTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function wstETH() external view returns (address)",
  "function requestAndFillStETH(uint256 stETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
  "function requestAndFillStETHBatch(uint256 stETHAmount, QueueBid bid, bytes signature, uint256 minTotalPayout, bytes makerData) external returns (uint256[] requestIds, uint256 totalSellerPayout, uint256 totalFee)",
  "function requestAndFillWstETH(uint256 wstETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
]);

export const WSTETH_ABI = parseAbi([
  "function getStETHByWstETH(uint256 wstETHAmount) external view returns (uint256)",
  "function stEthPerToken() external view returns (uint256)",
]);

export const WEETH_ABI = parseAbi([
  "function getRate() external view returns (uint256)",
  "function getEETHByWeETH(uint256 weETHAmount) external view returns (uint256)",
]);

export const WEETH_EXIT_ROUTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function weETH() external view returns (address)",
  "function eETH() external view returns (address)",
  "function liquidityPool() external view returns (address)",
  "function withdrawNFT() external view returns (address)",
  "function requestAndFillWeETH(uint256 weETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
  "function requestAndFillEETH(uint256 eETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
]);

export const MULTI_BID_ROUTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "struct SplitLeg { uint256 amount; QueueBid bid; bytes signature; bytes makerData; }",
  "function splitStETH(SplitLeg[] legs, uint256 minTotalPayout) external returns (uint256[] requestIds, uint256 totalSellerPayout, uint256 totalFee)",
  "function splitWstETH(SplitLeg[] legs, uint256 minTotalPayout) external returns (uint256[] requestIds, uint256 totalSellerPayout, uint256 totalFee)",
  "function splitWeETH(SplitLeg[] legs, uint256 minTotalPayout) external returns (uint256[] requestIds, uint256 totalSellerPayout, uint256 totalFee)",
  "function splitMaple(address mapleAdapter, SplitLeg[] legs, uint256 minTotalPayout) external returns (uint256[] ticketIds, uint256 totalSellerPayout, uint256 totalFee)",
]);

export const ETHERFI_PAUSABLE_ABI = parseAbi([
  "function paused() external view returns (bool)",
  "function pausedUntil() external view returns (uint256)",
]);

export const UINT96_MAX = (1n << 96n) - 1n;

export const MAPLE_ADAPTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function pool() external view returns (address)",
  "function requestAndFill(uint256 shares, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 ticketId, uint256 sellerPayout, uint256 fee)",
]);

export const MAPLE_POOL_ABI = parseAbi([
  "function manager() external view returns (address)",
  "function convertToAssets(uint256 shares) external view returns (uint256)",
  "function convertToExitAssets(uint256 shares) external view returns (uint256)",
  "function unrealizedLosses() external view returns (uint256)",
]);

export const MAPLE_MANAGER_ABI = parseAbi([
  "function active() external view returns (bool)",
  "function withdrawalManager() external view returns (address)",
  "function globals() external view returns (address)",
]);

export const MAPLE_WM_ABI = parseAbi([
  "function queue() external view returns (uint128 nextRequestId, uint128 lastRequestId)",
]);

export const MAPLE_GLOBALS_ABI = parseAbi([
  "function protocolPaused() external view returns (bool)",
  "function isFunctionPaused(bytes4 functionSig) external view returns (bool)",
]);

export const ERC1271_ABI = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) external view returns (bytes4 magicValue)",
]);

export const ERC20_ABI = parseAbi([
  "function balanceOf(address account) external view returns (uint256)",
  "function allowance(address owner, address spender) external view returns (uint256)",
]);

export const MAKER_CALLBACK_ABI = parseAbi([
  "function onQueueRFQFill(address payoutToken, uint256 amountDue, address adapter, uint256 ticketId, bytes makerData) external",
]);

export const LIDO_WQ_ABI = parseAbi([
  "function getLastRequestId() external view returns (uint256)",
  "function getLastFinalizedRequestId() external view returns (uint256)",
  "function unfinalizedStETH() external view returns (uint256)",
  "function isBunkerModeActive() external view returns (bool)",
  "function isPaused() external view returns (bool)",
]);

export const LIDO_ORACLE_ABI = parseAbi([
  "function getProcessingState() external view returns (uint256 currentFrameRefSlot, uint256 processingDeadlineTime, bytes32 mainDataHash, bool mainDataSubmitted, bytes32 extraDataHash, uint256 extraDataFormat, bool extraDataSubmitted, uint256 extraDataItemsCount, uint256 extraDataItemsSubmitted)",
]);

export const ETHERFI_WQ_ABI = parseAbi([
  "function nextRequestId() external view returns (uint32)",
  "function lastFinalizedRequestId() external view returns (uint32)",
  "function paused() external view returns (bool)",
]);

export const AAVE_POOL_ABI = parseAbi([
  "function getReserveData(address asset) external view returns (uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt)",
]);

export const MULTICALL3_ADDRESS: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

export const MULTICALL3_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) external payable returns (Result[] returnData)",
  "function getBlockHash(uint256 blockNumber) external view returns (bytes32 blockHash)",
]);

export const CHAINLINK_ABI = parseAbi([
  "function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export const TOPIC_BID_FILLED = keccak256(
  stringToHex(
    "BidFilled(bytes32,address,address,address,address,uint256,address,uint256,uint256,uint256,uint256)",
  ),
);
export const TOPIC_NONCE_CANCELLED = keccak256(
  stringToHex("NonceCancelled(address,uint256)"),
);
export const TOPIC_MIN_NONCE_UPDATED = keccak256(
  stringToHex("MinNonceUpdated(address,uint256)"),
);

function toSolidityBid(bid: QueueBidInput) {
  return {
    maker: bid.maker,
    recipient: bid.recipient,
    adapter: bid.adapter,
    payoutToken: bid.payoutToken,
    discountCbp: bid.discountCbp,
    maxQueuePos: BigInt(bid.maxQueuePos),
    minFaceValue: BigInt(bid.minFaceValue),
    maxFaceValue: BigInt(bid.maxFaceValue),
    maxTotalFace: BigInt(bid.maxTotalFace),
    deadline: BigInt(bid.deadline),
    nonce: BigInt(bid.nonce),
    requireSafe: bid.requireSafe,
    allowClaimable: bid.allowClaimable,
    useCallback: bid.useCallback,
  };
}

export function encodeFillBid(
  bid: QueueBidInput,
  signature: Hex,
  ticketId: bigint,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: QUEUE_RFQ_ABI,
    functionName: "fillBid",
    args: [toSolidityBid(bid), signature, ticketId, minSellerPayout, makerData],
  });
}

export const LIDO_MAX_STETH_PER_REQUEST = 1_000n * 10n ** 18n;
export const LIDO_MIN_STETH_PER_REQUEST = 100n;
export const LIDO_MAX_BATCH_CHUNKS = 20;

/** Mirror `LidoWithdrawalAdapter.requestAndFillStETHBatch` chunk split verbatim. */
export function computeStEthBatchChunks(stETHAmount: bigint): bigint[] | null {
  if (stETHAmount < LIDO_MIN_STETH_PER_REQUEST) return null;
  const nFull = stETHAmount / LIDO_MAX_STETH_PER_REQUEST;
  const rem = stETHAmount % LIDO_MAX_STETH_PER_REQUEST;
  const hasRem = rem >= LIDO_MIN_STETH_PER_REQUEST;
  const nChunks = Number(nFull) + (hasRem ? 1 : 0);
  if (nChunks === 0 || nChunks > LIDO_MAX_BATCH_CHUNKS) return null;
  const chunks: bigint[] = [];
  for (let i = 0n; i < nFull; i += 1n) {
    chunks.push(LIDO_MAX_STETH_PER_REQUEST);
  }
  if (hasRem) chunks.push(rem);
  return chunks;
}

export function encodeRequestAndFillStETH(
  stETHAmount: bigint,
  bid: QueueBidInput,
  signature: Hex,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: LIDO_ADAPTER_ABI,
    functionName: "requestAndFillStETH",
    args: [stETHAmount, toSolidityBid(bid), signature, minSellerPayout, makerData],
  });
}

export function encodeRequestAndFillStETHBatch(
  stETHAmount: bigint,
  bid: QueueBidInput,
  signature: Hex,
  minTotalPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: LIDO_ADAPTER_ABI,
    functionName: "requestAndFillStETHBatch",
    args: [stETHAmount, toSolidityBid(bid), signature, minTotalPayout, makerData],
  });
}

export function encodeRequestAndFillWstETH(
  wstETHAmount: bigint,
  bid: QueueBidInput,
  signature: Hex,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: LIDO_ADAPTER_ABI,
    functionName: "requestAndFillWstETH",
    args: [wstETHAmount, toSolidityBid(bid), signature, minSellerPayout, makerData],
  });
}

export function encodeRequestAndFillMaple(
  shares: bigint,
  bid: QueueBidInput,
  signature: Hex,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: MAPLE_ADAPTER_ABI,
    functionName: "requestAndFill",
    args: [shares, toSolidityBid(bid), signature, minSellerPayout, makerData],
  });
}

export function encodeRequestAndFillWeETH(
  weETHAmount: bigint,
  bid: QueueBidInput,
  signature: Hex,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: WEETH_EXIT_ROUTER_ABI,
    functionName: "requestAndFillWeETH",
    args: [weETHAmount, toSolidityBid(bid), signature, minSellerPayout, makerData],
  });
}

export interface SplitLegEncodeInput {
  amount: bigint;
  bid: QueueBidInput;
  signature: Hex;
  makerData?: Hex;
}

function toSoliditySplitLegs(legs: readonly SplitLegEncodeInput[]) {
  return legs.map((l) => ({
    amount: l.amount,
    bid: toSolidityBid(l.bid),
    signature: l.signature,
    makerData: l.makerData ?? ("0x" as Hex),
  }));
}

export function encodeSplitStETH(legs: readonly SplitLegEncodeInput[], minTotalPayout: bigint): Hex {
  return encodeFunctionData({
    abi: MULTI_BID_ROUTER_ABI,
    functionName: "splitStETH",
    args: [toSoliditySplitLegs(legs), minTotalPayout],
  });
}

export function encodeSplitWstETH(
  legs: readonly SplitLegEncodeInput[],
  minTotalPayout: bigint,
): Hex {
  return encodeFunctionData({
    abi: MULTI_BID_ROUTER_ABI,
    functionName: "splitWstETH",
    args: [toSoliditySplitLegs(legs), minTotalPayout],
  });
}

export function encodeSplitWeETH(legs: readonly SplitLegEncodeInput[], minTotalPayout: bigint): Hex {
  return encodeFunctionData({
    abi: MULTI_BID_ROUTER_ABI,
    functionName: "splitWeETH",
    args: [toSoliditySplitLegs(legs), minTotalPayout],
  });
}

export function encodeSplitMaple(
  mapleAdapter: Address,
  legs: readonly SplitLegEncodeInput[],
  minTotalPayout: bigint,
): Hex {
  return encodeFunctionData({
    abi: MULTI_BID_ROUTER_ABI,
    functionName: "splitMaple",
    args: [getAddress(mapleAdapter), toSoliditySplitLegs(legs), minTotalPayout],
  });
}

export function encodeGetClaimInfo(ticketId: bigint): Hex {
  return encodeFunctionData({
    abi: ADAPTER_ABI,
    functionName: "getClaimInfo",
    args: [ticketId],
  });
}

export function decodeGetClaimInfo(data: Hex): ClaimInfo {
  const info = decodeFunctionResult({
    abi: ADAPTER_ABI,
    functionName: "getClaimInfo",
    data,
  });
  return {
    owner: getAddress(info.owner),
    payoutToken: getAddress(info.payoutToken),
    faceValue: info.faceValue.toString(),
    queuePosition: info.queuePosition.toString(),
    isSafe: info.isSafe,
    isClaimable: info.isClaimable,
    isClaimed: info.isClaimed,
  };
}

export function encodeIsValidSignature(digest: Hex, signature: Hex): Hex {
  return encodeFunctionData({
    abi: ERC1271_ABI,
    functionName: "isValidSignature",
    args: [digest, signature],
  });
}

export function isValidEip1271Return(data: Hex): boolean {
  // Exact 32-byte ABI-encoded bytes4 matching EIP1271_MAGIC (0x1626ba7e0000...0000)
  if (data.length !== 66) return false;
  return data.slice(0, 10).toLowerCase() === EIP1271_MAGIC && /^0+$/.test(data.slice(10));
}

export function decodeRevertReason(data: Hex | null): string {
  if (!data || data === "0x" || data.length < 10) return "execution_reverted";
  try {
    const decoded = decodeErrorResult({ abi: QUEUE_RFQ_ABI, data });
    return decoded.errorName;
  } catch {
    return `revert_${data.slice(0, 10).toLowerCase()}`;
  }
}

export type DecodedRfqEvent =
  | {
      kind: "BidFilled";
      bidHash: BidHash;
      maker: Address;
      seller: Address;
      payoutRecipient: Address;
      adapter: Address;
      ticketId: string;
      payoutToken: Address;
      faceValue: string;
      grossPayout: string;
      sellerPayout: string;
      protocolFee: string;
    }
  | {
      kind: "NonceCancelled";
      maker: Address;
      nonce: string;
    }
  | {
      kind: "MinNonceUpdated";
      maker: Address;
      newMinValidNonce: string;
    };

export function decodeRfqLog(topics: readonly Hex[], data: Hex): DecodedRfqEvent | null {
  if (topics.length === 0) return null;
  try {
    const ev = decodeEventLog({
      abi: QUEUE_RFQ_ABI,
      data,
      topics: topics as [Hex, ...Hex[]],
      strict: true,
    });
    if (ev.eventName === "BidFilled") {
      return {
        kind: "BidFilled",
        bidHash: ev.args.bidHash.toLowerCase() as BidHash,
        maker: getAddress(ev.args.maker),
        seller: getAddress(ev.args.seller),
        payoutRecipient: getAddress(ev.args.payoutRecipient),
        adapter: getAddress(ev.args.adapter),
        ticketId: ev.args.ticketId.toString(),
        payoutToken: getAddress(ev.args.payoutToken),
        faceValue: ev.args.faceValue.toString(),
        grossPayout: ev.args.grossPayout.toString(),
        sellerPayout: ev.args.sellerPayout.toString(),
        protocolFee: ev.args.protocolFee.toString(),
      };
    }
    if (ev.eventName === "NonceCancelled") {
      return {
        kind: "NonceCancelled",
        maker: getAddress(ev.args.maker),
        nonce: ev.args.nonce.toString(),
      };
    }
    if (ev.eventName === "MinNonceUpdated") {
      return {
        kind: "MinNonceUpdated",
        maker: getAddress(ev.args.maker),
        newMinValidNonce: ev.args.newMinValidNonce.toString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Constant-time token comparison using Web Crypto SHA-256 + timingSafeEqual. */
export async function timingSafeTokenEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}
