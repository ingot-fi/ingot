/**
 * Fail-closed multi-provider quorum JSON-RPC client (Audit v2 §5.6).
 *
 * - Requires exact agreement across >= `quorum` providers (default 2 of 3).
 * - Pins `eth_call` / `eth_getCode` to a common block tag so single-block lag
 *   between providers never causes spurious disagreement.
 * - Enforces EIP-1271 `from = QueueRFQ` (N-06) and `gas = 200_000` (N-05).
 * - Never fabricates fallback values; throws `RpcQuorumError` (mapped to HTTP 503).
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, toHex, zeroHash } from "viem";
import {
  AAVE_POOL_ABI,
  CALLBACK_GAS,
  decodeGetClaimInfo,
  decodeRevertReason,
  EIP1271_GAS,
  encodeFillBid,
  encodeGetClaimInfo,
  encodeIsValidSignature,
  encodeRequestAndFillMaple,
  encodeRequestAndFillStETH,
  encodeRequestAndFillStETHBatch,
  encodeRequestAndFillWeETH,
  encodeRequestAndFillWstETH,
  ERC20_ABI,
  isValidEip1271Return,
  MAKER_CALLBACK_ABI,
  MULTICALL3_ABI,
  MULTICALL3_ADDRESS,
  QUEUE_RFQ_ABI,
  quotePayout,
  recoverStrictEoa,
} from "./crypto.js";
import type { Address, BidHash, ClaimInfo, Hex, QueueBidInput } from "./types.js";

const DEFAULT_TIMEOUT_MS = 4500;

/** Vault-level callback rejections that must always fail bid admission immediately. */
const VAULT_DENY_REASONS = new Set([
  "OnlyQueueRFQ",
  "VaultPaused",
  "AdapterNotAllowed",
  "PerFillCapExceeded",
  "PeriodCapExceeded",
  "InsufficientAaveWithdraw",
]);

export function unwrapCallOutcome(out: EthCallOutcome | undefined, label: string): Hex {
  if (!out) {
    throw new RpcQuorumError(`${label} missing from batch`);
  }
  if (!out.ok) {
    throw new RpcQuorumError(`${label} reverted: ${out.reason}`);
  }
  return out.data;
}

export class RpcQuorumError extends Error {
  readonly code = "rpc_quorum_failed";
  constructor(message: string) {
    super(message);
    this.name = "RpcQuorumError";
  }
}

export type EthCallOutcome =
  | { ok: true; data: Hex }
  | { ok: false; revertData: Hex | null; reason: string };

export interface RawEthLog {
  address: Address;
  blockHash: Hex;
  blockNumber: number;
  data: Hex;
  logIndex: number;
  removed: boolean;
  topics: Hex[];
  transactionHash: Hex;
}

export interface BlockHeader {
  number: number;
  hash: Hex;
  timestamp: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export function parseRpcUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  const urls: string[] = [];
  for (const part of raw.split(",")) {
    const u = part.trim();
    if (!u) continue;
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      continue;
    }
    const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocal)) {
      urls.push(parsed.toString());
    }
  }
  return urls;
}

function extractRevertHex(err: { data?: unknown; message?: string } | undefined): Hex | null {
  if (!err) return null;
  if (typeof err.data === "string" && /^0x[0-9a-fA-F]*$/.test(err.data)) {
    return err.data.toLowerCase() as Hex;
  }
  if (err.data && typeof err.data === "object") {
    const inner = (err.data as Record<string, unknown>)["data"];
    if (typeof inner === "string" && /^0x[0-9a-fA-F]*$/.test(inner)) {
      return inner.toLowerCase() as Hex;
    }
  }
  return null;
}

function isExecutionRevert(err: { code?: number; message?: string; data?: unknown }): boolean {
  if (err.code === 3) return true;
  const msg = (err.message ?? "").toLowerCase();
  return (
    msg.includes("revert") ||
    msg.includes("out of gas") ||
    msg.includes("invalid opcode") ||
    extractRevertHex(err) !== null
  );
}

function pickQuorum<T>(
  items: T[],
  keyFn: (item: T) => string,
  quorum: number,
  label: string,
): T {
  const counts = new Map<string, { count: number; sample: T }>();
  for (const item of items) {
    const k = keyFn(item);
    const cur = counts.get(k);
    if (cur) {
      cur.count += 1;
      if (cur.count >= quorum) return cur.sample;
    } else {
      if (quorum <= 1) return item;
      counts.set(k, { count: 1, sample: item });
    }
  }
  throw new RpcQuorumError(`RPC quorum (${quorum}) not reached for ${label}`);
}

export class RpcQuorumClient {
  private readonly urls: readonly string[];
  private readonly quorum: number;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private reqId = 1;

  constructor(
    urls: readonly string[],
    quorum: number,
    fetchFn: FetchLike = (input, init) => fetch(input, init),
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    if (!Number.isInteger(quorum) || quorum < 1) {
      throw new RpcQuorumError("Invalid RPC quorum configuration");
    }
    if (urls.length < quorum) {
      throw new RpcQuorumError(
        `Configured ${urls.length} RPC endpoint(s), fewer than required quorum ${quorum}`,
      );
    }
    this.urls = urls;
    this.quorum = quorum;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  private async callOne(url: string, method: string, params: unknown[]): Promise<JsonRpcResponse> {
    const id = this.reqId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "IngotRelay/1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const parsed: unknown = await resp.json();
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("Invalid JSON-RPC envelope");
      }
      return parsed as JsonRpcResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  private async settledAll(method: string, params: unknown[]): Promise<JsonRpcResponse[]> {
    const settled = await Promise.allSettled(
      this.urls.map((u) => this.callOne(u, method, params)),
    );
    const ok: JsonRpcResponse[] = [];
    for (const s of settled) {
      if (s.status === "fulfilled") ok.push(s.value);
    }
    if (ok.length < this.quorum) {
      throw new RpcQuorumError(`Only ${ok.length}/${this.quorum} RPC providers responded to ${method}`);
    }
    return ok;
  }

  /** Returns the highest block number reached by at least `quorum` providers. */
  async getQuorumBlockNumber(): Promise<number> {
    const responses = await this.settledAll("eth_blockNumber", []);
    const nums: number[] = [];
    for (const r of responses) {
      if (typeof r.result === "string" && /^0x[0-9a-fA-F]+$/.test(r.result)) {
        const n = Number.parseInt(r.result, 16);
        if (Number.isSafeInteger(n) && n >= 0) nums.push(n);
      }
    }
    if (nums.length < this.quorum) {
      throw new RpcQuorumError("Insufficient valid eth_blockNumber responses");
    }
    nums.sort((a, b) => b - a);
    const pinned = nums[this.quorum - 1];
    if (pinned === undefined) {
      throw new RpcQuorumError("Unable to pin quorum block");
    }
    return pinned;
  }

  async getBlockHeader(blockNumber: number): Promise<BlockHeader> {
    const tag = toHex(blockNumber);
    const responses = await this.settledAll("eth_getBlockByNumber", [tag, false]);
    const headers: BlockHeader[] = [];
    for (const r of responses) {
      if (r.result && typeof r.result === "object") {
        const b = r.result as Record<string, unknown>;
        const hash = b["hash"];
        const num = b["number"];
        const ts = b["timestamp"];
        if (
          typeof hash === "string" &&
          /^0x[0-9a-fA-F]{64}$/.test(hash) &&
          typeof num === "string" &&
          typeof ts === "string"
        ) {
          headers.push({
            number: Number.parseInt(num, 16),
            hash: hash.toLowerCase() as Hex,
            timestamp: Number.parseInt(ts, 16),
          });
        }
      }
    }
    return pickQuorum(headers, (h) => `${h.number}:${h.hash}`, this.quorum, "eth_getBlockByNumber");
  }

  async getCode(address: Address, blockNumber: number): Promise<Hex> {
    const tag = toHex(blockNumber);
    const responses = await this.settledAll("eth_getCode", [address, tag]);
    const codes: Hex[] = [];
    for (const r of responses) {
      if (typeof r.result === "string" && /^0x([0-9a-fA-F]{2})*$/.test(r.result)) {
        codes.push(r.result.toLowerCase() as Hex);
      }
    }
    return pickQuorum(codes, (c) => c, this.quorum, "eth_getCode");
  }

  async ethCall(
    tx: { to: Address; data: Hex; from?: Address; gas?: bigint },
    blockNumber: number,
  ): Promise<EthCallOutcome> {
    const callObj: Record<string, string> = { to: tx.to, data: tx.data };
    if (tx.from) callObj["from"] = tx.from;
    if (tx.gas !== undefined) callObj["gas"] = toHex(tx.gas);
    const tag = toHex(blockNumber);

    const responses = await this.settledAll("eth_call", [callObj, tag]);
    const outcomes: EthCallOutcome[] = [];
    for (const r of responses) {
      if (!r.error && typeof r.result === "string" && /^0x([0-9a-fA-F]{2})*$/.test(r.result)) {
        outcomes.push({ ok: true, data: r.result.toLowerCase() as Hex });
      } else if (r.error && isExecutionRevert(r.error)) {
        const revertData = extractRevertHex(r.error);
        outcomes.push({
          ok: false,
          revertData,
          reason: decodeRevertReason(revertData),
        });
      }
    }
    return pickQuorum(
      outcomes,
      (o) => (o.ok ? `ok:${o.data}` : `rev:${o.revertData ?? o.reason}`),
      this.quorum,
      "eth_call",
    );
  }

  async mustCall(
    tx: { to: Address; data: Hex; from?: Address; gas?: bigint },
    blockNumber: number,
    label: string,
  ): Promise<Hex> {
    const out = await this.ethCall(tx, blockNumber);
    if (!out.ok) {
      throw new RpcQuorumError(`${label} reverted: ${out.reason}`);
    }
    return out.data;
  }

  /**
   * Batch read-only `eth_call`s into a single canonical `Multicall3.aggregate3` call
   * pinned to `blockNumber`, preserving exact quorum agreement across providers while
   * cutting RPC fetches and rate-limit bursts to 1 request per provider.
   * Never use for calls where `msg.sender` matters (EIP-1271, callbacks, fill simulations).
   */
  async ethCallBatch(
    calls: readonly { to: Address; data: Hex }[],
    blockNumber: number,
  ): Promise<EthCallOutcome[]> {
    if (calls.length === 0) return [];
    if (calls.length === 1) {
      const only = calls[0]!;
      return [await this.ethCall(only, blockNumber)];
    }
    const callData = encodeFunctionData({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      args: [calls.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))],
    });
    const out = await this.ethCall({ to: MULTICALL3_ADDRESS, data: callData }, blockNumber);
    if (!out.ok) {
      throw new RpcQuorumError(`Multicall3.aggregate3 reverted: ${out.reason}`);
    }
    if (out.data === "0x") {
      throw new RpcQuorumError("Multicall3.aggregate3 returned empty data");
    }
    const decoded = decodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      data: out.data,
    });
    if (decoded.length !== calls.length) {
      throw new RpcQuorumError("Multicall3.aggregate3 length mismatch");
    }
    return decoded.map((r): EthCallOutcome => {
      const ret = r.returnData.toLowerCase() as Hex;
      if (r.success) return { ok: true, data: ret };
      const revertData = ret === "0x" ? null : ret;
      return { ok: false, revertData, reason: decodeRevertReason(revertData) };
    });
  }

  /**
   * Fetch canonical hashes for recent blocks via one `Multicall3.getBlockHash` batch when inside
   * the EVM 256-block `BLOCKHASH` window (`[refBlock - 255 .. refBlock - 1]`), falling back
   * sequentially to `eth_getBlockByNumber` only for blocks outside that window.
   */
  async getBlockHashes(
    blockNumbers: readonly number[],
    refBlock: number,
  ): Promise<Map<number, Hex>> {
    const out = new Map<number, Hex>();
    if (blockNumbers.length === 0) return out;
    const unique = Array.from(new Set(blockNumbers));
    const inWindow = unique.filter((b) => b >= 0 && b < refBlock && refBlock - b <= 255);
    const fallback: number[] = unique.filter((b) => !(b >= 0 && b < refBlock && refBlock - b <= 255));

    if (inWindow.length > 0) {
      try {
        const res = await this.ethCallBatch(
          inWindow.map((b) => ({
            to: MULTICALL3_ADDRESS,
            data: encodeFunctionData({
              abi: MULTICALL3_ABI,
              functionName: "getBlockHash",
              args: [BigInt(b)],
            }),
          })),
          refBlock,
        );
        for (let i = 0; i < inWindow.length; i++) {
          const b = inWindow[i]!;
          const item = res[i];
          if (item?.ok && item.data.length === 66) {
            const h = decodeFunctionResult({
              abi: MULTICALL3_ABI,
              functionName: "getBlockHash",
              data: item.data,
            }).toLowerCase() as Hex;
            if (h !== zeroHash) {
              out.set(b, h);
              continue;
            }
          }
          fallback.push(b);
        }
      } catch {
        fallback.push(...inWindow);
      }
    }

    for (const b of fallback) {
      const hdr = await this.getBlockHeader(b);
      out.set(b, hdr.hash);
    }
    return out;
  }

  async getLogs(
    address: Address,
    fromBlock: number,
    toBlock: number,
    topics: readonly (Hex | readonly Hex[] | null)[],
  ): Promise<RawEthLog[]> {
    const filter = {
      address,
      fromBlock: toHex(fromBlock),
      toBlock: toHex(toBlock),
      topics,
    };
    const responses = await this.settledAll("eth_getLogs", [filter]);
    const lists: RawEthLog[][] = [];
    for (const r of responses) {
      if (!Array.isArray(r.result)) continue;
      const normalized: RawEthLog[] = [];
      let valid = true;
      for (const item of r.result) {
        if (!item || typeof item !== "object") {
          valid = false;
          break;
        }
        const raw = item as Record<string, unknown>;
        if (
          typeof raw["address"] !== "string" ||
          typeof raw["blockHash"] !== "string" ||
          typeof raw["blockNumber"] !== "string" ||
          typeof raw["data"] !== "string" ||
          typeof raw["logIndex"] !== "string" ||
          typeof raw["transactionHash"] !== "string" ||
          !Array.isArray(raw["topics"])
        ) {
          valid = false;
          break;
        }
        normalized.push({
          address: getAddress(raw["address"]),
          blockHash: raw["blockHash"].toLowerCase() as Hex,
          blockNumber: Number.parseInt(raw["blockNumber"], 16),
          data: raw["data"].toLowerCase() as Hex,
          logIndex: Number.parseInt(raw["logIndex"], 16),
          removed: Boolean(raw["removed"]),
          topics: (raw["topics"] as string[]).map((t) => t.toLowerCase() as Hex),
          transactionHash: raw["transactionHash"].toLowerCase() as Hex,
        });
      }
      if (valid) {
        normalized.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        lists.push(normalized);
      }
    }
    return pickQuorum(
      lists,
      (logs) =>
        logs
          .map(
            (l) =>
              `${l.blockNumber}:${l.blockHash}:${l.transactionHash}:${l.logIndex}:${l.topics.join(",")}:${l.data}:${l.removed ? 1 : 0}`,
          )
          .join("|"),
      this.quorum,
      "eth_getLogs",
    );
  }

  /**
   * Verify maker signature for EOA (strict low-s, v in {27,28}) or EIP-1271 contract.
   * For contract wallets: passes `from = queueRfq` (N-06) and `gas = 200_000` (N-05).
   */
  async verifyMakerSignature(
    maker: Address,
    digest: Hex,
    signature: Hex,
    queueRfq: Address,
    blockNumber: number,
  ): Promise<boolean> {
    const code = await this.getCode(maker, blockNumber);
    if (code === "0x") {
      const recovered = await recoverStrictEoa(digest, signature);
      return recovered !== null && recovered.toLowerCase() === maker.toLowerCase();
    }
    const callData = encodeIsValidSignature(digest, signature);
    const out = await this.ethCall(
      { to: maker, from: queueRfq, data: callData, gas: EIP1271_GAS },
      blockNumber,
    );
    return out.ok && isValidEip1271Return(out.data);
  }

  async checkNonceAndBudget(
    queueRfq: Address,
    maker: Address,
    nonce: bigint,
    bidHash: BidHash,
    maxTotalFace: bigint,
    blockNumber: number,
  ): Promise<
    | { ok: true; filledFace: bigint }
    | { ok: false; reason: "nonce_below_min" | "nonce_cancelled" | "budget_exhausted" }
  > {
    const [minOut, cancelledOut, filledOut] = await this.ethCallBatch(
      [
        {
          to: queueRfq,
          data: encodeFunctionData({
            abi: QUEUE_RFQ_ABI,
            functionName: "minValidNonce",
            args: [maker],
          }),
        },
        {
          to: queueRfq,
          data: encodeFunctionData({
            abi: QUEUE_RFQ_ABI,
            functionName: "isNonceCancelled",
            args: [maker, nonce],
          }),
        },
        {
          to: queueRfq,
          data: encodeFunctionData({
            abi: QUEUE_RFQ_ABI,
            functionName: "filledFaceValue",
            args: [bidHash],
          }),
        },
      ],
      blockNumber,
    );
    const minRaw = unwrapCallOutcome(minOut, "minValidNonce");
    const cancelledRaw = unwrapCallOutcome(cancelledOut, "isNonceCancelled");
    const filledRaw = unwrapCallOutcome(filledOut, "filledFaceValue");

    const minValid = decodeFunctionResult({
      abi: QUEUE_RFQ_ABI,
      functionName: "minValidNonce",
      data: minRaw,
    });
    if (nonce < minValid) return { ok: false, reason: "nonce_below_min" };

    const cancelled = decodeFunctionResult({
      abi: QUEUE_RFQ_ABI,
      functionName: "isNonceCancelled",
      data: cancelledRaw,
    });
    if (cancelled) return { ok: false, reason: "nonce_cancelled" };

    const filledFace = decodeFunctionResult({
      abi: QUEUE_RFQ_ABI,
      functionName: "filledFaceValue",
      data: filledRaw,
    });
    if (filledFace >= maxTotalFace) return { ok: false, reason: "budget_exhausted" };

    return { ok: true, filledFace };
  }

  async readFilledFaceValue(
    queueRfq: Address,
    bidHash: BidHash,
    blockNumber: number,
  ): Promise<bigint> {
    const raw = await this.mustCall(
      {
        to: queueRfq,
        data: encodeFunctionData({
          abi: QUEUE_RFQ_ABI,
          functionName: "filledFaceValue",
          args: [bidHash],
        }),
      },
      blockNumber,
      "filledFaceValue",
    );
    return decodeFunctionResult({
      abi: QUEUE_RFQ_ABI,
      functionName: "filledFaceValue",
      data: raw,
    });
  }

  /**
   * Check whether maker has funding for at least one minimum-sized fill:
   * - Plain bid (`!useCallback`): ERC-20 `balanceOf >= grossPayout` AND `allowance >= grossPayout`.
   * - Callback vault (`useCallback`): simulates `onQueueRFQFill` from `queueRfq` (1M gas, R-10).
   *   If an `AaveV3MakerVault` reverts strictly with `TicketNotReceived` (expected because no
   *   ticket is transferred before the probe), checks `token.balanceOf + aToken.balanceOf >= grossPayout`.
   */
  async checkBidFunding(
    bid: QueueBidInput,
    queueRfq: Address,
    aavePool: Address,
    protocolFeeCbp: bigint,
    blockNumber: number,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const minFace = BigInt(bid.minFaceValue);
    const maxFace = BigInt(bid.maxFaceValue);
    const sampleFace = minFace > 0n ? minFace : maxFace;
    let amountDue: bigint;
    try {
      amountDue = quotePayout(sampleFace, bid.discountCbp, protocolFeeCbp).grossPayout;
    } catch {
      return { ok: false, reason: "fee_exceeds_payout" };
    }
    if (amountDue === 0n) return { ok: true };

    if (!bid.useCallback) {
      const [balRaw, allowRaw] = await Promise.all([
        this.mustCall(
          {
            to: bid.payoutToken,
            data: encodeFunctionData({
              abi: ERC20_ABI,
              functionName: "balanceOf",
              args: [bid.maker],
            }),
          },
          blockNumber,
          "balanceOf",
        ),
        this.mustCall(
          {
            to: bid.payoutToken,
            data: encodeFunctionData({
              abi: ERC20_ABI,
              functionName: "allowance",
              args: [bid.maker, queueRfq],
            }),
          },
          blockNumber,
          "allowance",
        ),
      ]);
      const bal = decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: balRaw });
      if (bal < amountDue) return { ok: false, reason: "insufficient_balance" };
      const allow = decodeFunctionResult({
        abi: ERC20_ABI,
        functionName: "allowance",
        data: allowRaw,
      });
      if (allow < amountDue) return { ok: false, reason: "insufficient_allowance" };
      return { ok: true };
    }

    // Callback vault probe (`from = queueRfq`, `gas = 1_000_000` matching R-10)
    const cbCall = encodeFunctionData({
      abi: MAKER_CALLBACK_ABI,
      functionName: "onQueueRFQFill",
      args: [bid.payoutToken, amountDue, bid.adapter, 0n, "0x"],
    });
    const cbOut = await this.ethCall(
      { to: bid.maker, from: queueRfq, data: cbCall, gas: CALLBACK_GAS },
      blockNumber,
    );
    if (cbOut.ok) return { ok: true };

    if (cbOut.reason !== "TicketNotReceived") {
      if (VAULT_DENY_REASONS.has(cbOut.reason) || cbOut.revertData === null) {
        return { ok: false, reason: `callback_${cbOut.reason}` };
      }
      // Adapters backed by queues that revert on unminted ticket 0 (e.g. Lido InvalidRequestId(0)
      // or TestnetLidoQueue UNKNOWN_ID) bubble that revert inside AaveV3MakerVault.onQueueRFQFill
      // AFTER OnlyQueueRFQ, VaultPaused, and AdapterNotAllowed have all passed.
      const adapterProbe = await this.ethCall(
        { to: bid.adapter, data: encodeGetClaimInfo(0n) },
        blockNumber,
      );
      if (adapterProbe.ok || adapterProbe.revertData !== cbOut.revertData) {
        return { ok: false, reason: `callback_${cbOut.reason}` };
      }
    }

    // AaveV3MakerVault confirmed unpaused + adapterAllowed + queueRFQ matched.
    // Verify liquid backing across direct ERC-20 balance + Aave v3 aToken balance.
    const [balRaw, reserveRaw] = await Promise.all([
      this.mustCall(
        {
          to: bid.payoutToken,
          data: encodeFunctionData({
            abi: ERC20_ABI,
            functionName: "balanceOf",
            args: [bid.maker],
          }),
        },
        blockNumber,
        "vaultBalanceOf",
      ),
      this.ethCall(
        {
          to: aavePool,
          data: encodeFunctionData({
            abi: AAVE_POOL_ABI,
            functionName: "getReserveData",
            args: [bid.payoutToken],
          }),
        },
        blockNumber,
      ),
    ]);
    let available = decodeFunctionResult({
      abi: ERC20_ABI,
      functionName: "balanceOf",
      data: balRaw,
    });
    if (available < amountDue && reserveRaw.ok) {
      const reserve = decodeFunctionResult({
        abi: AAVE_POOL_ABI,
        functionName: "getReserveData",
        data: reserveRaw.data,
      });
      const aToken = getAddress(reserve[8]);
      if (aToken !== "0x0000000000000000000000000000000000000000") {
        const aBalRaw = await this.mustCall(
          {
            to: aToken,
            data: encodeFunctionData({
              abi: ERC20_ABI,
              functionName: "balanceOf",
              args: [bid.maker],
            }),
          },
          blockNumber,
          "aTokenBalanceOf",
        );
        available += decodeFunctionResult({
          abi: ERC20_ABI,
          functionName: "balanceOf",
          data: aBalRaw,
        });
      }
    }
    if (available < amountDue) return { ok: false, reason: "insufficient_vault_liquidity" };
    return { ok: true };
  }

  async getClaimInfo(adapter: Address, ticketId: bigint, blockNumber: number): Promise<ClaimInfo> {
    const raw = await this.mustCall(
      { to: adapter, data: encodeGetClaimInfo(ticketId) },
      blockNumber,
      "getClaimInfo",
    );
    return decodeGetClaimInfo(raw);
  }

  async simulateFillBid(
    queueRfq: Address,
    seller: Address,
    bid: QueueBidInput,
    signature: Hex,
    ticketId: bigint,
    minSellerPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeFillBid(bid, signature, ticketId, minSellerPayout, "0x");
    const out = await this.ethCall({ to: queueRfq, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRequestAndFillStETH(
    lidoAdapter: Address,
    seller: Address,
    stETHAmount: bigint,
    bid: QueueBidInput,
    signature: Hex,
    minSellerPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeRequestAndFillStETH(stETHAmount, bid, signature, minSellerPayout, "0x");
    const out = await this.ethCall({ to: lidoAdapter, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRequestAndFillStETHBatch(
    lidoAdapter: Address,
    seller: Address,
    stETHAmount: bigint,
    bid: QueueBidInput,
    signature: Hex,
    minTotalPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeRequestAndFillStETHBatch(stETHAmount, bid, signature, minTotalPayout, "0x");
    const out = await this.ethCall({ to: lidoAdapter, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRequestAndFillWstETH(
    lidoAdapter: Address,
    seller: Address,
    wstETHAmount: bigint,
    bid: QueueBidInput,
    signature: Hex,
    minSellerPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeRequestAndFillWstETH(wstETHAmount, bid, signature, minSellerPayout, "0x");
    const out = await this.ethCall({ to: lidoAdapter, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRequestAndFillMaple(
    mapleAdapter: Address,
    seller: Address,
    shares: bigint,
    bid: QueueBidInput,
    signature: Hex,
    minSellerPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeRequestAndFillMaple(shares, bid, signature, minSellerPayout, "0x");
    const out = await this.ethCall({ to: mapleAdapter, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRequestAndFillWeETH(
    weETHRouter: Address,
    seller: Address,
    weETHAmount: bigint,
    bid: QueueBidInput,
    signature: Hex,
    minSellerPayout: bigint,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const data = encodeRequestAndFillWeETH(weETHAmount, bid, signature, minSellerPayout, "0x");
    const out = await this.ethCall({ to: weETHRouter, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }

  async simulateRouterCall(
    target: Address,
    seller: Address,
    data: Hex,
    blockNumber: number,
  ): Promise<{ ok: true; data: Hex } | { ok: false; reason: string }> {
    const out = await this.ethCall({ to: target, from: seller, data }, blockNumber);
    if (out.ok) return { ok: true, data };
    return { ok: false, reason: out.reason };
  }
}
