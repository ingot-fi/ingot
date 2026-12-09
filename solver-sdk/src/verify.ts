/**
 * Zero-trust client-side verification of quotes returned by an Ingot RFQ relay.
 *
 * A compromised relay can censor or return a worse quote, but CANNOT forge a bid,
 * inflate fees, alter `minSellerPayout`, or substitute malicious calldata because
 * this verifier independently recomputes:
 *   1. EIP-712 `bidHash` under `QueueRFQ.BID_TYPEHASH` (`"Ingot"` domain)
 *   2. Exact floor-gross / ceil-fee `quotePayout` in `BigInt`
 *   3. Exact target address (`QueueRFQ` or allow-listed adapter)
 *   4. Byte-for-byte ABI calldata (`fillBid`, `requestAndFillStETH`, or `requestAndFill`)
 *   5. Remaining TTL safety margin
 */
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  stringToHex,
} from "viem";
import type {
  Address,
  BidHash,
  ExitRouteKind,
  Hex,
  QueueBid,
  RelayQuoteResponse,
  VerifiedQuote,
} from "./types.js";

export const CBP_DENOM = 1_000_000n;
export const MAX_FEE_CBP = 500n;
export const LIDO_MAX_STETH_PER_REQUEST = 1_000n * 10n ** 18n;
export const LIDO_MIN_STETH_PER_REQUEST = 100n;
export const LIDO_MAX_BATCH_CHUNKS = 20;

/** Exact mirror of `LidoWithdrawalAdapter.requestAndFillStETHBatch` chunk split. */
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

const EIP712_DOMAIN_TYPEHASH = keccak256(
  stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
);
const NAME_HASH = keccak256(stringToHex("Ingot"));
const VERSION_HASH = keccak256(stringToHex("1"));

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

const QUEUE_RFQ_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function fillBid(QueueBid bid, bytes signature, uint256 ticketId, uint256 minSellerPayout, bytes makerData) external returns (uint256 sellerPayout, uint256 fee)",
]);

const LIDO_ADAPTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function requestAndFillStETH(uint256 stETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
  "function requestAndFillStETHBatch(uint256 stETHAmount, QueueBid bid, bytes signature, uint256 minTotalPayout, bytes makerData) external returns (uint256[] requestIds, uint256 totalSellerPayout, uint256 totalFee)",
  "function requestAndFillWstETH(uint256 wstETHAmount, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 requestId, uint256 sellerPayout, uint256 fee)",
]);

const MAPLE_ADAPTER_ABI = parseAbi([
  "struct QueueBid { address maker; address recipient; address adapter; address payoutToken; uint32 discountCbp; uint256 maxQueuePos; uint256 minFaceValue; uint256 maxFaceValue; uint256 maxTotalFace; uint256 deadline; uint256 nonce; bool requireSafe; bool allowClaimable; bool useCallback; }",
  "function requestAndFill(uint256 shares, QueueBid bid, bytes signature, uint256 minSellerPayout, bytes makerData) external returns (uint256 ticketId, uint256 sellerPayout, uint256 fee)",
]);

const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) external returns (bool)",
]);

export class QuoteVerificationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "QuoteVerificationError";
    this.code = code;
  }
}

export function domainSeparator(chainId: number, queueRfq: Address): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, BigInt(chainId), getAddress(queueRfq)],
    ),
  );
}

export function computeBidHash(bid: QueueBid): BidHash {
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
        getAddress(bid.maker),
        getAddress(bid.recipient),
        getAddress(bid.adapter),
        getAddress(bid.payoutToken),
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

export function computeBidDigest(chainId: number, queueRfq: Address, bid: QueueBid): Hex {
  return keccak256(concatHex(["0x1901", domainSeparator(chainId, queueRfq), computeBidHash(bid)]));
}

export function quotePayout(
  faceValue: bigint,
  discountCbp: number,
  protocolFeeCbp: bigint,
): { grossPayout: bigint; fee: bigint; sellerPayout: bigint } {
  if (faceValue < 0n) throw new QuoteVerificationError("bad_face", "Negative faceValue");
  if (!Number.isInteger(discountCbp) || discountCbp < 0 || discountCbp >= Number(CBP_DENOM)) {
    throw new QuoteVerificationError("bad_discount", "discountCbp out of range");
  }
  if (protocolFeeCbp < 0n || protocolFeeCbp > MAX_FEE_CBP) {
    throw new QuoteVerificationError("bad_fee", "protocolFeeCbp exceeds MAX_FEE_CBP (500)");
  }
  const grossPayout = (faceValue * (CBP_DENOM - BigInt(discountCbp))) / CBP_DENOM;
  const fee =
    protocolFeeCbp === 0n || faceValue === 0n
      ? 0n
      : (faceValue * protocolFeeCbp + CBP_DENOM - 1n) / CBP_DENOM;
  if (fee > grossPayout) {
    throw new QuoteVerificationError("fee_exceeds_payout", "Protocol fee exceeds gross payout");
  }
  return { grossPayout, fee, sellerPayout: grossPayout - fee };
}

function toTuple(bid: QueueBid) {
  return {
    maker: getAddress(bid.maker),
    recipient: getAddress(bid.recipient),
    adapter: getAddress(bid.adapter),
    payoutToken: getAddress(bid.payoutToken),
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

export function encodeApprove(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: "approve",
    args: [getAddress(spender), amount],
  });
}

export function encodeTicketFillCalldata(
  bid: QueueBid,
  signature: Hex,
  ticketId: bigint,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  return encodeFunctionData({
    abi: QUEUE_RFQ_ABI,
    functionName: "fillBid",
    args: [toTuple(bid), signature, ticketId, minSellerPayout, makerData],
  });
}

export function encodeLiquidExitCalldata(
  kind: ExitRouteKind,
  sellAmount: bigint,
  bid: QueueBid,
  signature: Hex,
  minSellerPayout: bigint,
  makerData: Hex = "0x",
): Hex {
  if (kind === "lido-steth") {
    const fn =
      sellAmount > LIDO_MAX_STETH_PER_REQUEST
        ? "requestAndFillStETHBatch"
        : "requestAndFillStETH";
    return encodeFunctionData({
      abi: LIDO_ADAPTER_ABI,
      functionName: fn,
      args: [sellAmount, toTuple(bid), signature, minSellerPayout, makerData],
    });
  }
  if (kind === "lido-wsteth") {
    return encodeFunctionData({
      abi: LIDO_ADAPTER_ABI,
      functionName: "requestAndFillWstETH",
      args: [sellAmount, toTuple(bid), signature, minSellerPayout, makerData],
    });
  }
  return encodeFunctionData({
    abi: MAPLE_ADAPTER_ABI,
    functionName: "requestAndFill",
    args: [sellAmount, toTuple(bid), signature, minSellerPayout, makerData],
  });
}

export type ExpectedQuoteMode =
  | { mode: "ticket"; ticketId: bigint; queueRfq: Address; adapter: Address; payoutToken: Address }
  | {
      mode: "liquid";
      kind: ExitRouteKind;
      sellAmount: bigint;
      adapter: Address;
      payoutToken: Address;
      roundingSlackWei: bigint;
    };

export interface VerifyOptions {
  protocolFeeCbp: bigint;
  expected: ExpectedQuoteMode;
  nowSec?: number;
  minRemainingTtlSec?: number;
  requireSimulated?: boolean;
}

/**
 * Independently verify every field of a relay quote response and re-encode calldata locally.
 * Throws `QuoteVerificationError` on any mismatch or tampering.
 */
export function verifyRelayQuote(
  raw: RelayQuoteResponse,
  opts: VerifyOptions,
): VerifiedQuote {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const minTtl = opts.minRemainingTtlSec ?? 12;

  if (opts.requireSimulated && !raw.simulated) {
    throw new QuoteVerificationError("unsimulated_quote", "Relay quote was not simulated on chain");
  }

  const recomputedHash = computeBidHash(raw.bid);
  if (recomputedHash !== raw.bidHash.toLowerCase()) {
    throw new QuoteVerificationError("bid_hash_mismatch", "Relay bidHash does not match EIP-712 struct");
  }

  if (raw.bid.adapter.toLowerCase() !== opts.expected.adapter.toLowerCase()) {
    throw new QuoteVerificationError("adapter_mismatch", "Bid adapter differs from requested adapter");
  }
  if (raw.bid.payoutToken.toLowerCase() !== opts.expected.payoutToken.toLowerCase()) {
    throw new QuoteVerificationError("token_mismatch", "Bid payoutToken differs from expected buyToken");
  }
  if (raw.bid.deadline !== raw.validUntil || raw.validUntil < nowSec + minTtl) {
    throw new QuoteVerificationError("ttl_too_short", `Quote expires too soon (need >= ${minTtl}s)`);
  }

  const faceValue = BigInt(raw.faceValue);
  const isStEthBatch =
    opts.expected.mode === "liquid" &&
    opts.expected.kind === "lido-steth" &&
    opts.expected.sellAmount > LIDO_MAX_STETH_PER_REQUEST;

  let payout: { grossPayout: bigint; fee: bigint; sellerPayout: bigint };
  let chunkCount = 1n;
  if (isStEthBatch && opts.expected.mode === "liquid") {
    const chunks = computeStEthBatchChunks(opts.expected.sellAmount);
    if (!chunks) {
      throw new QuoteVerificationError("batch_out_of_bounds", "stETH batch exceeds Lido adapter cap");
    }
    chunkCount = BigInt(chunks.length);
    const queuedTotal = chunks.reduce((acc, c) => acc + c, 0n);
    if (faceValue !== queuedTotal) {
      throw new QuoteVerificationError("payout_math_mismatch", "Batch faceValue does not match queued chunks");
    }
    let grossTotal = 0n;
    let feeTotal = 0n;
    let sellerTotal = 0n;
    for (const c of chunks) {
      const p = quotePayout(c, raw.bid.discountCbp, opts.protocolFeeCbp);
      grossTotal += p.grossPayout;
      feeTotal += p.fee;
      sellerTotal += p.sellerPayout;
    }
    payout = { grossPayout: grossTotal, fee: feeTotal, sellerPayout: sellerTotal };
  } else {
    payout = quotePayout(faceValue, raw.bid.discountCbp, opts.protocolFeeCbp);
  }
  if (
    BigInt(raw.grossPayout) !== payout.grossPayout ||
    BigInt(raw.fee) !== payout.fee ||
    BigInt(raw.sellerPayout) !== payout.sellerPayout
  ) {
    throw new QuoteVerificationError("payout_math_mismatch", "Relay payout differs from exact BigInt math");
  }

  // Strictly build calldata ourselves rather than blindly trusting relay call.data
  const slack = opts.expected.mode === "liquid" ? opts.expected.roundingSlackWei * chunkCount : 0n;
  const safeMinOut = payout.sellerPayout > slack ? payout.sellerPayout - slack : 0n;

  const expectedTarget =
    opts.expected.mode === "ticket" ? opts.expected.queueRfq : opts.expected.adapter;
  if (raw.call.to.toLowerCase() !== expectedTarget.toLowerCase()) {
    throw new QuoteVerificationError("unexpected_call_target", "Relay call.to is not the expected contract");
  }

  const exactRelayCall =
    opts.expected.mode === "ticket"
      ? encodeTicketFillCalldata(raw.bid, raw.signature, opts.expected.ticketId, BigInt(raw.minSellerPayout))
      : encodeLiquidExitCalldata(
          opts.expected.kind,
          opts.expected.sellAmount,
          raw.bid,
          raw.signature,
          BigInt(raw.minSellerPayout),
        );
  if (raw.call.data.toLowerCase() !== exactRelayCall.toLowerCase()) {
    throw new QuoteVerificationError("calldata_tampered", "Relay call.data failed byte-for-byte check");
  }
  if (BigInt(raw.minSellerPayout) < safeMinOut) {
    throw new QuoteVerificationError("min_payout_too_low", "Relay minSellerPayout below safe floor");
  }

  // Emit locally re-encoded calldata incorporating exact `safeMinOut` (e.g. stETH 4-wei share slack)
  const finalCalldata =
    opts.expected.mode === "ticket"
      ? encodeTicketFillCalldata(raw.bid, raw.signature, opts.expected.ticketId, payout.sellerPayout)
      : encodeLiquidExitCalldata(
          opts.expected.kind,
          opts.expected.sellAmount,
          raw.bid,
          raw.signature,
          safeMinOut,
        );

  const makerDiscountBps = raw.bid.discountCbp / 100;
  const protocolFeeBps = Number(opts.protocolFeeCbp) / 100;

  return {
    bidHash: recomputedHash,
    bid: raw.bid,
    signature: raw.signature,
    faceValue,
    grossPayout: payout.grossPayout,
    fee: payout.fee,
    sellerPayout: payout.sellerPayout,
    minSellerPayout: opts.expected.mode === "ticket" ? payout.sellerPayout : safeMinOut,
    call: {
      to: getAddress(expectedTarget),
      data: finalCalldata,
    },
    blockNumber: raw.blockNumber,
    validUntil: raw.validUntil,
    simulated: raw.simulated,
    makerDiscountBps,
    protocolFeeBps,
    allInDiscountBps: makerDiscountBps + protocolFeeBps,
  };
}
