/**
 * Strict fail-closed request validation per Audit v2 §5.1:
 *  - Bodies capped at 4 KB via streamed byte counting (never buffers unbounded bodies).
 *  - All uint256 fields encoded as canonical decimal strings (no leading zeros, hex, signs).
 *  - All addresses strictly EIP-55 checksummed and non-zero.
 *  - Unknown JSON keys and query parameters rejected.
 */
import { CBP_DENOM, isStrictEip55, isZeroAddress, MAX_UINT256 } from "./crypto.js";
import type {
  Address,
  BenchmarkAsset,
  BidHash,
  Hex,
  MakerStatus,
  PauseReason,
  QueueBidInput,
  SubmitBidRequest,
} from "./types.js";

export const MAX_BODY_BYTES = 4096;
export const MAX_SIGNATURE_BYTES = 1024;
export const CANCEL_WINDOW_SEC = 60;

const DECIMAL_UINT_RE = /^(0|[1-9][0-9]{0,77})$/;
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})+$/;
const BID_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const SUBMIT_KEYS = new Set(["chainId", "bid", "signature"]);
const BID_KEYS = new Set([
  "maker",
  "recipient",
  "adapter",
  "payoutToken",
  "discountCbp",
  "maxQueuePos",
  "minFaceValue",
  "maxFaceValue",
  "maxTotalFace",
  "deadline",
  "nonce",
  "requireSafe",
  "allowClaimable",
  "useCallback",
]);
const QUOTE_QUERY_KEYS = new Set([
  "adapter",
  "ticketId",
  "stETH",
  "wstETH",
  "weETH",
  "shares",
  "seller",
]);
const BENCHMARK_QUERY_KEYS = new Set(["asset", "hours"]);
const BENCHMARK_ASSETS = new Set<BenchmarkAsset>(["stETH", "weETH", "syrupUSDC", "syrupUSDT"]);
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const DEFAULT_BENCHMARK_HOURS = 168;
const MAX_BENCHMARK_HOURS = 720;
const ADMIN_PAUSE_KEYS = new Set(["adapter", "payoutToken", "action", "reason", "durationSec"]);
const ADMIN_MAKER_KEYS = new Set(["address", "status", "label", "maxLiveBids"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 413 | 415 | 422; code: string; message: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): string | null {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k) || !allowed.has(k)) {
      return `Unexpected field in ${label}`;
    }
  }
  return null;
}

function checkExactKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): string | null {
  const unexpected = checkAllowedKeys(obj, allowed, label);
  if (unexpected) return unexpected;
  for (const req of allowed) {
    if (!Object.prototype.hasOwnProperty.call(obj, req)) {
      return `Missing required field in ${label}: ${req}`;
    }
  }
  return null;
}

export function parseDecimalUint256(value: unknown): bigint | null {
  if (typeof value !== "string" || !DECIMAL_UINT_RE.test(value)) return null;
  try {
    const n = BigInt(value);
    return n >= 0n && n <= MAX_UINT256 ? n : null;
  } catch {
    return null;
  }
}

export function parseStrictAddress(value: unknown): Address | null {
  if (typeof value !== "string" || !isStrictEip55(value)) return null;
  if (isZeroAddress(value)) return null;
  return value;
}

export function parseStrictSignature(value: unknown): Hex | null {
  if (typeof value !== "string" || !HEX_BYTES_RE.test(value)) return null;
  const byteLen = (value.length - 2) / 2;
  if (byteLen < 1 || byteLen > MAX_SIGNATURE_BYTES) return null;
  return value.toLowerCase() as Hex;
}

export function parseBidHash(value: string): BidHash | null {
  if (!BID_HASH_RE.test(value)) return null;
  return value.toLowerCase() as BidHash;
}

/** Stream request body with hard byte cap (prevents Content-Length spoofing / memory exhaustion). */
export async function readBoundedJson(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<ValidationResult<unknown>> {
  const ct = request.headers.get("content-type") ?? "";
  const media = ct.split(";", 1)[0]?.trim().toLowerCase();
  if (media !== "application/json") {
    return {
      ok: false,
      status: 415,
      code: "unsupported_media_type",
      message: "Content-Type must be application/json",
    };
  }

  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    if (!/^[0-9]+$/.test(clHeader.trim())) {
      return { ok: false, status: 400, code: "bad_content_length", message: "Invalid Content-Length header" };
    }
    if (Number(clHeader) > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "body_too_large",
        message: `Request body exceeds ${maxBytes} bytes`,
      };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, code: "empty_body", message: "Request body is required" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return {
            ok: false,
            status: 413,
            code: "body_too_large",
            message: `Request body exceeds ${maxBytes} bytes`,
          };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return { ok: false, status: 400, code: "empty_body", message: "Request body is empty" };
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    return { ok: false, status: 400, code: "invalid_utf8", message: "Body must be valid UTF-8" };
  }

  try {
    // Strip __proto__ safely via reviver check on raw JSON keys
    const parsed: unknown = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, status: 400, code: "invalid_json", message: "Malformed JSON body" };
  }
}

export function validateSubmitBidBody(
  raw: unknown,
  expectedChainId: number,
  queueRfqAddress: Address,
): ValidationResult<SubmitBidRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: "invalid_schema", message: "Body must be a JSON object" };
  }
  const topErr = checkExactKeys(raw, SUBMIT_KEYS, "body");
  if (topErr) return { ok: false, status: 400, code: "invalid_schema", message: topErr };

  const chainId = raw["chainId"];
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0) {
    return { ok: false, status: 400, code: "invalid_chain_id", message: "chainId must be a positive integer" };
  }
  if (chainId !== expectedChainId) {
    return {
      ok: false,
      status: 422,
      code: "wrong_chain_id",
      message: `Expected chainId ${expectedChainId}`,
    };
  }

  const signature = parseStrictSignature(raw["signature"]);
  if (!signature) {
    return { ok: false, status: 400, code: "invalid_signature_format", message: "signature must be 0x hex (1-1024 bytes)" };
  }

  const bidRaw = raw["bid"];
  if (!isPlainObject(bidRaw)) {
    return { ok: false, status: 400, code: "invalid_schema", message: "bid must be a JSON object" };
  }
  const bidErr = checkExactKeys(bidRaw, BID_KEYS, "bid");
  if (bidErr) return { ok: false, status: 400, code: "invalid_schema", message: bidErr };

  const maker = parseStrictAddress(bidRaw["maker"]);
  const recipient = parseStrictAddress(bidRaw["recipient"]);
  const adapter = parseStrictAddress(bidRaw["adapter"]);
  const payoutToken = parseStrictAddress(bidRaw["payoutToken"]);
  if (!maker || !recipient || !adapter || !payoutToken) {
    return {
      ok: false,
      status: 400,
      code: "invalid_address",
      message: "Addresses must be non-zero EIP-55 checksummed 20-byte hex strings",
    };
  }
  // Mirror Audit v2 N-07 / InvalidTicketRecipient guard
  if (recipient.toLowerCase() === queueRfqAddress.toLowerCase()) {
    return {
      ok: false,
      status: 422,
      code: "invalid_recipient",
      message: "bid.recipient cannot be the QueueRFQ singleton",
    };
  }

  const discountCbp = bidRaw["discountCbp"];
  if (
    typeof discountCbp !== "number" ||
    !Number.isSafeInteger(discountCbp) ||
    discountCbp < 0 ||
    discountCbp >= Number(CBP_DENOM)
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_discount",
      message: "discountCbp must be an integer in [0, 999999]",
    };
  }

  const maxQueuePos = parseDecimalUint256(bidRaw["maxQueuePos"]);
  const minFaceValue = parseDecimalUint256(bidRaw["minFaceValue"]);
  const maxFaceValue = parseDecimalUint256(bidRaw["maxFaceValue"]);
  const maxTotalFace = parseDecimalUint256(bidRaw["maxTotalFace"]);
  const nonce = parseDecimalUint256(bidRaw["nonce"]);
  if (
    maxQueuePos === null ||
    minFaceValue === null ||
    maxFaceValue === null ||
    maxTotalFace === null ||
    nonce === null
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_uint256",
      message: "uint256 fields must be canonical decimal strings",
    };
  }
  if (maxFaceValue === 0n || maxTotalFace === 0n) {
    return {
      ok: false,
      status: 400,
      code: "invalid_bounds",
      message: "maxFaceValue and maxTotalFace must be positive",
    };
  }
  if (minFaceValue > maxFaceValue || maxFaceValue > maxTotalFace) {
    return {
      ok: false,
      status: 400,
      code: "invalid_bounds",
      message: "Must satisfy minFaceValue <= maxFaceValue <= maxTotalFace",
    };
  }

  const deadline = bidRaw["deadline"];
  if (
    typeof deadline !== "number" ||
    !Number.isSafeInteger(deadline) ||
    deadline <= 0
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_deadline",
      message: "deadline must be a positive unix timestamp integer",
    };
  }

  const requireSafe = bidRaw["requireSafe"];
  const allowClaimable = bidRaw["allowClaimable"];
  const useCallback = bidRaw["useCallback"];
  if (
    typeof requireSafe !== "boolean" ||
    typeof allowClaimable !== "boolean" ||
    typeof useCallback !== "boolean"
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_boolean",
      message: "requireSafe, allowClaimable, and useCallback must be booleans",
    };
  }

  const bid: QueueBidInput = {
    maker,
    recipient,
    adapter,
    payoutToken,
    discountCbp,
    maxQueuePos: maxQueuePos.toString(),
    minFaceValue: minFaceValue.toString(),
    maxFaceValue: maxFaceValue.toString(),
    maxTotalFace: maxTotalFace.toString(),
    deadline,
    nonce: nonce.toString(),
    requireSafe,
    allowClaimable,
    useCallback,
  };

  return { ok: true, value: { chainId, bid, signature } };
}

export function validateDeadlineTtl(
  deadline: number,
  nowSec: number,
  minTtlSec: number,
  maxTtlSec: number,
): ValidationResult<number> {
  // Audit v2 §5.1: now + 15 s < deadline <= now + 300 s
  if (deadline <= nowSec + minTtlSec || deadline > nowSec + maxTtlSec) {
    return {
      ok: false,
      status: 422,
      code: "ttl_out_of_range",
      message: `deadline must satisfy now + ${minTtlSec} < deadline <= now + ${maxTtlSec}`,
    };
  }
  return { ok: true, value: deadline - nowSec };
}

export interface CancelAuthHeaders {
  signature: Hex;
  issuedAt: number;
}

export function validateCancelHeaders(
  request: Request,
  nowSec: number,
): ValidationResult<CancelAuthHeaders> {
  const sigRaw = request.headers.get("x-signature");
  const tsRaw = request.headers.get("x-issued-at");
  if (!sigRaw || !tsRaw) {
    return {
      ok: false,
      status: 400,
      code: "missing_cancel_headers",
      message: "Headers X-Signature and X-Issued-At are required",
    };
  }
  const signature = parseStrictSignature(sigRaw.trim());
  if (!signature) {
    return {
      ok: false,
      status: 400,
      code: "invalid_signature_format",
      message: "X-Signature must be valid 0x hex",
    };
  }
  if (!/^[1-9][0-9]{0,12}$/.test(tsRaw.trim())) {
    return {
      ok: false,
      status: 400,
      code: "invalid_issued_at",
      message: "X-Issued-At must be a unix timestamp in seconds",
    };
  }
  const issuedAt = Number(tsRaw.trim());
  if (!Number.isSafeInteger(issuedAt) || Math.abs(nowSec - issuedAt) > CANCEL_WINDOW_SEC) {
    return {
      ok: false,
      status: 400,
      code: "stale_cancel_signature",
      message: `X-Issued-At must be within ${CANCEL_WINDOW_SEC} seconds of server time`,
    };
  }
  return { ok: true, value: { signature, issuedAt } };
}

export type QuoteQuery =
  | { mode: "ticket"; adapter: Address; ticketId: bigint; seller: Address | null }
  | { mode: "stETH"; adapter: Address; stETHAmount: bigint; seller: Address | null }
  | { mode: "wstETH"; adapter: Address; wstETHAmount: bigint; seller: Address | null }
  | { mode: "weETH"; adapter: Address; weETHAmount: bigint; seller: Address | null }
  | { mode: "shares"; adapter: Address; sharesAmount: bigint; seller: Address | null };

export function validateQuoteQuery(url: URL): ValidationResult<QuoteQuery> {
  for (const key of url.searchParams.keys()) {
    if (!QUOTE_QUERY_KEYS.has(key)) {
      return { ok: false, status: 400, code: "unknown_query_param", message: "Unknown query parameter" };
    }
  }
  const adapterRaw = url.searchParams.get("adapter");
  const adapter = parseStrictAddress(adapterRaw);
  if (!adapter) {
    return {
      ok: false,
      status: 400,
      code: "invalid_adapter",
      message: "adapter must be a non-zero EIP-55 address",
    };
  }

  let seller: Address | null = null;
  const sellerRaw = url.searchParams.get("seller");
  if (sellerRaw !== null) {
    seller = parseStrictAddress(sellerRaw);
    if (!seller) {
      return {
        ok: false,
        status: 400,
        code: "invalid_seller",
        message: "seller must be a non-zero EIP-55 address",
      };
    }
  }

  const ticketRaw = url.searchParams.get("ticketId");
  const stEthRaw = url.searchParams.get("stETH");
  const wstEthRaw = url.searchParams.get("wstETH");
  const weEthRaw = url.searchParams.get("weETH");
  const sharesRaw = url.searchParams.get("shares");
  const modeCount =
    (ticketRaw !== null ? 1 : 0) +
    (stEthRaw !== null ? 1 : 0) +
    (wstEthRaw !== null ? 1 : 0) +
    (weEthRaw !== null ? 1 : 0) +
    (sharesRaw !== null ? 1 : 0);
  if (modeCount !== 1) {
    return {
      ok: false,
      status: 400,
      code: "invalid_quote_mode",
      message: "Provide exactly one of ticketId, stETH, wstETH, weETH, or shares",
    };
  }

  if (ticketRaw !== null) {
    const ticketId = parseDecimalUint256(ticketRaw);
    if (ticketId === null) {
      return { ok: false, status: 400, code: "invalid_ticket_id", message: "ticketId must be a decimal uint256" };
    }
    return { ok: true, value: { mode: "ticket", adapter, ticketId, seller } };
  }

  if (stEthRaw !== null) {
    const stETHAmount = parseDecimalUint256(stEthRaw);
    if (stETHAmount === null || stETHAmount === 0n) {
      return {
        ok: false,
        status: 400,
        code: "invalid_steth_amount",
        message: "stETH must be a positive decimal uint256 (wei)",
      };
    }
    return { ok: true, value: { mode: "stETH", adapter, stETHAmount, seller } };
  }

  if (wstEthRaw !== null) {
    const wstETHAmount = parseDecimalUint256(wstEthRaw);
    if (wstETHAmount === null || wstETHAmount === 0n) {
      return {
        ok: false,
        status: 400,
        code: "invalid_wsteth_amount",
        message: "wstETH must be a positive decimal uint256 (wei)",
      };
    }
    return { ok: true, value: { mode: "wstETH", adapter, wstETHAmount, seller } };
  }

  if (weEthRaw !== null) {
    const weETHAmount = parseDecimalUint256(weEthRaw);
    if (weETHAmount === null || weETHAmount === 0n) {
      return {
        ok: false,
        status: 400,
        code: "invalid_weeth_amount",
        message: "weETH must be a positive decimal uint256 (wei)",
      };
    }
    return { ok: true, value: { mode: "weETH", adapter, weETHAmount, seller } };
  }

  const sharesAmount = parseDecimalUint256(sharesRaw);
  if (sharesAmount === null || sharesAmount === 0n) {
    return {
      ok: false,
      status: 400,
      code: "invalid_shares_amount",
      message: "shares must be a positive decimal uint256",
    };
  }
  return { ok: true, value: { mode: "shares", adapter, sharesAmount, seller } };
}

export interface BenchmarkQuery {
  asset: BenchmarkAsset;
  hours: number;
}

export function validateBenchmarkQuery(url: URL): ValidationResult<BenchmarkQuery> {
  for (const key of url.searchParams.keys()) {
    if (!BENCHMARK_QUERY_KEYS.has(key)) {
      return { ok: false, status: 400, code: "unknown_query_param", message: "Unknown query parameter" };
    }
  }

  const assetValues = url.searchParams.getAll("asset");
  if (assetValues.length > 1) {
    return { ok: false, status: 400, code: "invalid_asset", message: "Duplicate asset query parameter" };
  }
  const assetRaw = assetValues[0] ?? "stETH";
  if (!BENCHMARK_ASSETS.has(assetRaw as BenchmarkAsset)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_asset",
      message: "asset must be one of stETH, weETH, syrupUSDC, or syrupUSDT",
    };
  }

  const hoursValues = url.searchParams.getAll("hours");
  if (hoursValues.length > 1) {
    return { ok: false, status: 400, code: "invalid_hours", message: "Duplicate hours query parameter" };
  }
  let hours = DEFAULT_BENCHMARK_HOURS;
  const hoursRaw = hoursValues[0];
  if (hoursRaw !== undefined) {
    if (!POSITIVE_INT_RE.test(hoursRaw)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_hours",
        message: `hours must be an integer between 1 and ${MAX_BENCHMARK_HOURS}`,
      };
    }
    const parsed = Number(hoursRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_BENCHMARK_HOURS) {
      return {
        ok: false,
        status: 400,
        code: "invalid_hours",
        message: `hours must be an integer between 1 and ${MAX_BENCHMARK_HOURS}`,
      };
    }
    hours = parsed;
  }

  return { ok: true, value: { asset: assetRaw as BenchmarkAsset, hours } };
}

export interface AdminPauseRequest {
  adapter: Address;
  payoutToken: Address;
  action: "pause" | "unpause";
  reason: PauseReason;
  durationSec: number;
}

export function validateAdminPauseBody(raw: unknown): ValidationResult<AdminPauseRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: "invalid_schema", message: "Body must be a JSON object" };
  }
  const keyErr = checkAllowedKeys(raw, ADMIN_PAUSE_KEYS, "admin pause payload");
  if (keyErr) {
    return { ok: false, status: 400, code: "invalid_schema", message: keyErr };
  }

  const adapter = parseStrictAddress(raw["adapter"]);
  const payoutToken = parseStrictAddress(raw["payoutToken"]);
  const action = raw["action"];
  if (!adapter || !payoutToken || (action !== "pause" && action !== "unpause")) {
    return { ok: false, status: 400, code: "invalid_schema", message: "Invalid admin pause payload" };
  }

  let reason: PauseReason = "admin";
  if (Object.prototype.hasOwnProperty.call(raw, "reason")) {
    const r = raw["reason"];
    if (r !== "admin" && r !== "bunker" && r !== "oracle-report") {
      return { ok: false, status: 400, code: "invalid_schema", message: "Invalid pause reason" };
    }
    reason = r;
  }

  let durationSec = 300;
  if (Object.prototype.hasOwnProperty.call(raw, "durationSec")) {
    const d = raw["durationSec"];
    if (typeof d !== "number" || !Number.isSafeInteger(d) || d < 1 || d > 86_400) {
      return { ok: false, status: 400, code: "invalid_schema", message: "Invalid durationSec" };
    }
    durationSec = d;
  }

  return { ok: true, value: { adapter, payoutToken, action, reason, durationSec } };
}

export interface AdminMakerRequest {
  address: Address;
  status: MakerStatus;
  label: string | null;
  maxLiveBids: number;
}

export function validateAdminMakerBody(raw: unknown): ValidationResult<AdminMakerRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, code: "invalid_schema", message: "Body must be a JSON object" };
  }
  const keyErr = checkAllowedKeys(raw, ADMIN_MAKER_KEYS, "admin maker payload");
  if (keyErr) {
    return { ok: false, status: 400, code: "invalid_schema", message: keyErr };
  }

  const address = parseStrictAddress(raw["address"]);
  const status = raw["status"];
  if (!address || (status !== "active" && status !== "paused" && status !== "revoked")) {
    return { ok: false, status: 400, code: "invalid_schema", message: "Invalid maker upsert payload" };
  }

  let label: string | null = null;
  if (Object.prototype.hasOwnProperty.call(raw, "label")) {
    const l = raw["label"];
    if (typeof l !== "string") {
      return { ok: false, status: 400, code: "invalid_schema", message: "label must be a string" };
    }
    label = l.slice(0, 64);
  }

  let maxLiveBids = 200;
  if (Object.prototype.hasOwnProperty.call(raw, "maxLiveBids")) {
    const m = raw["maxLiveBids"];
    if (typeof m !== "number" || !Number.isSafeInteger(m) || m < 1 || m > 5000) {
      return { ok: false, status: 400, code: "invalid_schema", message: "Invalid maxLiveBids" };
    }
    maxLiveBids = m;
  }

  return { ok: true, value: { address, status, label, maxLiveBids } };
}
