/**
 * Pure BigInt multi-maker split planner for `MultiBidRouter`.
 *
 * Allocates a liquid exit (`stETH`, `wstETH`, `weETH`, or Maple `shares`) across
 * live maker bids ordered by `discountCbp ASC, deadline DESC`, respecting:
 * - per-bid `minFaceValue`, `maxFaceValue`, live remaining `maxTotalFace`, and `maxQueuePos`
 * - per-protocol request ceilings (1,000 stETH Lido cap, uint96 ether.fi cap)
 * - `stETH` auto-chunking (`<= 20` total Lido NFTs across all legs)
 * - single-step tail rebalancing when the residual falls below the next bid's `minFaceValue`
 */
import {
  computeStEthBatchChunks,
  LIDO_MAX_BATCH_CHUNKS,
  LIDO_MIN_STETH_PER_REQUEST,
  quotePayout,
} from "./crypto.js";
import type { StoredBid } from "./types.js";

export const MULTI_BID_MAX_LEGS = 20;
export const MULTI_BID_MAX_LIDO_CHUNKS = LIDO_MAX_BATCH_CHUNKS;

export interface SplitCandidate {
  stored: StoredBid;
  remainingFace: bigint;
}

export interface PlannedSplitLeg {
  stored: StoredBid;
  sellAmount: bigint;
  faceValue: bigint;
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
  chunkCount: number;
}

export interface MultiBidSplitPlan {
  legs: PlannedSplitLeg[];
  totalSellAmount: bigint;
  totalFaceValue: bigint;
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
  totalChunks: number;
  validUntil: number;
}

export interface PlanSplitInput {
  totalSellAmount: bigint;
  totalFaceValue: bigint;
  candidates: readonly SplitCandidate[];
  startQueuePos: bigint;
  isSafe: boolean;
  seller: string | null;
  payoutToken: string;
  nowSec: number;
  protocolFeeCbp: bigint;
  /** Cap on a single minted ticket's face value (e.g. 1,000e18 for wstETH, uint96 max for weETH). */
  maxSingleRequestFace: bigint | null;
  /** True for `stETH`, where `MultiBidRouter.splitStETH` auto-chunks a leg > 1,000 stETH. */
  autoChunkStEth: boolean;
  /** Minimum sell-token amount per leg (100 wei for Lido, 1 wei otherwise). */
  minSellUnit: bigint;
  maxLegs?: number;
  maxTotalChunks?: number;
}

function faceToSellFloor(face: bigint, totalSell: bigint, totalFace: bigint): bigint {
  if (totalSell === totalFace) return face;
  return (face * totalSell) / totalFace;
}

function faceToSellCeil(face: bigint, totalSell: bigint, totalFace: bigint): bigint {
  if (totalSell === totalFace) return face;
  return (face * totalSell + totalFace - 1n) / totalFace;
}

function sellToFaceFloor(sell: bigint, totalSell: bigint, totalFace: bigint): bigint {
  if (totalSell === totalFace) return sell;
  return (sell * totalFace) / totalSell;
}

function evaluateLegPayout(
  sellAmount: bigint,
  totalSell: bigint,
  totalFace: bigint,
  bid: StoredBid["bid"],
  autoChunkStEth: boolean,
  protocolFeeCbp: bigint,
): {
  faceValue: bigint;
  grossPayout: bigint;
  fee: bigint;
  sellerPayout: bigint;
  chunkCount: number;
} | null {
  const minFace = BigInt(bid.minFaceValue);
  const maxFace = BigInt(bid.maxFaceValue);

  if (autoChunkStEth) {
    const chunks = computeStEthBatchChunks(sellAmount);
    if (!chunks || chunks.length === 0) return null;
    // Reject trailing dust that would cause sum(face) != sum(sell) on split routing.
    const queued = chunks.reduce((acc, c) => acc + c, 0n);
    if (queued !== sellAmount) return null;
    let grossTotal = 0n;
    let feeTotal = 0n;
    let sellerTotal = 0n;
    for (const c of chunks) {
      if (c < minFace || c > maxFace) return null;
      const p = quotePayout(c, bid.discountCbp, protocolFeeCbp);
      grossTotal += p.grossPayout;
      feeTotal += p.fee;
      sellerTotal += p.sellerPayout;
    }
    return {
      faceValue: queued,
      grossPayout: grossTotal,
      fee: feeTotal,
      sellerPayout: sellerTotal,
      chunkCount: chunks.length,
    };
  }

  const face = sellToFaceFloor(sellAmount, totalSell, totalFace);
  if (face === 0n || face < minFace || face > maxFace) return null;
  const p = quotePayout(face, bid.discountCbp, protocolFeeCbp);
  return {
    faceValue: face,
    grossPayout: p.grossPayout,
    fee: p.fee,
    sellerPayout: p.sellerPayout,
    chunkCount: 1,
  };
}

export function planMultiBidSplit(input: PlanSplitInput): MultiBidSplitPlan | null {
  const {
    totalSellAmount,
    totalFaceValue,
    candidates,
    startQueuePos,
    isSafe,
    seller,
    payoutToken,
    nowSec,
    protocolFeeCbp,
    maxSingleRequestFace,
    autoChunkStEth,
    minSellUnit,
  } = input;
  const maxLegs = input.maxLegs ?? MULTI_BID_MAX_LEGS;
  const maxTotalChunks = input.maxTotalChunks ?? MULTI_BID_MAX_LIDO_CHUNKS;

  if (totalSellAmount < minSellUnit || totalFaceValue <= 0n || candidates.length === 0) {
    return null;
  }

  const sellerLower = seller ? seller.toLowerCase() : null;
  const payoutLower = payoutToken.toLowerCase();

  interface WorkingLeg {
    candIdx: number;
    sellAmount: bigint;
    minSell: bigint;
    maxSell: bigint;
    chunkCount: number;
  }

  const remByCand = candidates.map((c) => c.remainingFace);
  const working: WorkingLeg[] = [];
  let remainingSell = totalSellAmount;
  let usedChunks = 0;

  for (let i = 0; i < candidates.length && remainingSell > 0n; i += 1) {
    if (working.length >= maxLegs || usedChunks >= maxTotalChunks) break;
    const cand = candidates[i]!;
    const bid = cand.stored.bid;

    if (bid.deadline <= nowSec) continue;
    if (bid.payoutToken.toLowerCase() !== payoutLower) continue;
    if (sellerLower && bid.maker.toLowerCase() === sellerLower) continue;
    if (bid.requireSafe && !isSafe) continue;

    const minFace = BigInt(bid.minFaceValue);
    const bidMaxFace = BigInt(bid.maxFaceValue);
    const maxQueuePos = BigInt(bid.maxQueuePos);
    const effectiveMaxSingleFace =
      maxSingleRequestFace !== null && maxSingleRequestFace < bidMaxFace
        ? maxSingleRequestFace
        : bidMaxFace;
    if (effectiveMaxSingleFace < minFace) continue;

    // Allow multiple legs against the same bid when capped by a per-request ceiling (e.g. wstETH > 1,000 stETH).
    while (remainingSell > 0n && working.length < maxLegs && usedChunks < maxTotalChunks) {
      const remFace = remByCand[i]!;
      if (remFace < minFace) break;

      const capFace = autoChunkStEth
        ? remFace
        : remFace < effectiveMaxSingleFace
          ? remFace
          : effectiveMaxSingleFace;
      if (capFace < minFace) break;

      let minSell = faceToSellCeil(minFace, totalSellAmount, totalFaceValue);
      if (minSell < minSellUnit) minSell = minSellUnit;
      let maxSell = faceToSellFloor(capFace, totalSellAmount, totalFaceValue);

      if (autoChunkStEth) {
        const chunksLeft = maxTotalChunks - usedChunks;
        const chunkCap = BigInt(chunksLeft) * 1_000n * 10n ** 18n;
        if (maxSell > chunkCap) maxSell = chunkCap;
        // Ensure a single stETH bid cannot exceed bidMaxFace per chunk when maxFace < 1,000 stETH.
        if (bidMaxFace < 1_000n * 10n ** 18n && maxSell > bidMaxFace) {
          maxSell = bidMaxFace;
        }
      }
      if (maxSell < minSell) break;

      let takeSell = remainingSell < maxSell ? remainingSell : maxSell;
      if (autoChunkStEth && takeSell > 1_000n * 10n ** 18n) {
        const rem = takeSell % (1_000n * 10n ** 18n);
        if (rem > 0n && rem < LIDO_MIN_STETH_PER_REQUEST) {
          takeSell -= rem;
        } else if (rem > 0n && rem < minFace) {
          takeSell -= rem;
        }
        if (takeSell < minSell) break;
      }

      if (takeSell < minSell) {
        // Attempt single-step tail rebalance from the previous leg.
        const prev = working[working.length - 1];
        if (!prev || prev.candIdx === i) break;
        const shift = minSell - remainingSell;
        const prevNewSell = prev.sellAmount - shift;
        if (prevNewSell < prev.minSell) break;
        const prevCand = candidates[prev.candIdx]!;
        const prevEval = evaluateLegPayout(
          prevNewSell,
          totalSellAmount,
          totalFaceValue,
          prevCand.stored.bid,
          autoChunkStEth,
          protocolFeeCbp,
        );
        if (!prevEval) break;
        const curEval = evaluateLegPayout(
          minSell,
          totalSellAmount,
          totalFaceValue,
          bid,
          autoChunkStEth,
          protocolFeeCbp,
        );
        if (!curEval) break;
        const newTotalChunks = usedChunks - prev.chunkCount + prevEval.chunkCount + curEval.chunkCount;
        if (newTotalChunks > maxTotalChunks) break;
        if (startQueuePos + BigInt(newTotalChunks) - 1n > maxQueuePos) break;
        if (curEval.faceValue > remFace) break;

        const prevOldFace = sellToFaceFloor(prev.sellAmount, totalSellAmount, totalFaceValue);
        remByCand[prev.candIdx] = remByCand[prev.candIdx]! + (prevOldFace - prevEval.faceValue);
        usedChunks = usedChunks - prev.chunkCount + prevEval.chunkCount;
        prev.sellAmount = prevNewSell;
        prev.chunkCount = prevEval.chunkCount;

        working.push({
          candIdx: i,
          sellAmount: minSell,
          minSell,
          maxSell,
          chunkCount: curEval.chunkCount,
        });
        remByCand[i] = remFace - curEval.faceValue;
        usedChunks += curEval.chunkCount;
        remainingSell = 0n;
        break;
      }

      const evalLeg = evaluateLegPayout(
        takeSell,
        totalSellAmount,
        totalFaceValue,
        bid,
        autoChunkStEth,
        protocolFeeCbp,
      );
      if (!evalLeg) break;
      if (usedChunks + evalLeg.chunkCount > maxTotalChunks) break;
      if (startQueuePos + BigInt(usedChunks + evalLeg.chunkCount) - 1n > maxQueuePos) break;
      if (evalLeg.faceValue > remFace) break;

      working.push({
        candIdx: i,
        sellAmount: takeSell,
        minSell,
        maxSell,
        chunkCount: evalLeg.chunkCount,
      });
      remByCand[i] = remFace - evalLeg.faceValue;
      usedChunks += evalLeg.chunkCount;
      remainingSell -= takeSell;

      // Without a per-request cap (or when auto-chunking stETH), one leg drains this bid's usable room.
      if (autoChunkStEth || maxSingleRequestFace === null) break;
    }
  }

  if (remainingSell !== 0n || working.length < 2) {
    return null;
  }

  // Final deterministic pass verifying every leg's payout, queuePos, and cumulative budget.
  const legs: PlannedSplitLeg[] = [];
  const usedFaceByCand = new Map<number, bigint>();
  let totalFace = 0n;
  let grossPayout = 0n;
  let fee = 0n;
  let sellerPayout = 0n;
  let totalChunks = 0;
  let validUntil = Number.MAX_SAFE_INTEGER;
  let sellCheck = 0n;

  for (const w of working) {
    const cand = candidates[w.candIdx]!;
    const bid = cand.stored.bid;
    const ev = evaluateLegPayout(
      w.sellAmount,
      totalSellAmount,
      totalFaceValue,
      bid,
      autoChunkStEth,
      protocolFeeCbp,
    );
    if (!ev) return null;
    totalChunks += ev.chunkCount;
    if (totalChunks > maxTotalChunks) return null;
    if (startQueuePos + BigInt(totalChunks) - 1n > BigInt(bid.maxQueuePos)) return null;

    const prevUsed = usedFaceByCand.get(w.candIdx) ?? 0n;
    if (prevUsed + ev.faceValue > cand.remainingFace) return null;
    usedFaceByCand.set(w.candIdx, prevUsed + ev.faceValue);

    legs.push({
      stored: cand.stored,
      sellAmount: w.sellAmount,
      faceValue: ev.faceValue,
      grossPayout: ev.grossPayout,
      fee: ev.fee,
      sellerPayout: ev.sellerPayout,
      chunkCount: ev.chunkCount,
    });
    sellCheck += w.sellAmount;
    totalFace += ev.faceValue;
    grossPayout += ev.grossPayout;
    fee += ev.fee;
    sellerPayout += ev.sellerPayout;
    if (bid.deadline < validUntil) validUntil = bid.deadline;
  }

  if (sellCheck !== totalSellAmount) return null;

  return {
    legs,
    totalSellAmount,
    totalFaceValue: totalFace,
    grossPayout,
    fee,
    sellerPayout,
    totalChunks,
    validUntil,
  };
}
