/**
 * Isolated Sepolia-only (chainId 11155111) EIP-1271 maker quoting Worker.
 *
 * Keeps `rfq-relay/` strictly zero-key (P-07) by living in a separate package and Worker.
 * Hard-fails if configured for any chain ID other than 11155111 (Ethereum Sepolia).
 * Uses an unfunded (0 ETH) quoting key authorized via `AaveV3MakerVault.setSigner()`.
 * Refreshes signed bids every 2 minutes with a 290 s TTL (inside the relay's 300 s N-14 cap).
 */
import {
  concatHex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  padHex,
  parseAbi,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const SEPOLIA_CHAIN_ID = 11155111;
export const CBP_DENOM = 1_000_000n;
export const MIN_TTL_SEC = 15;
export const MAX_TTL_SEC = 300;
export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1N_HALF =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const WEI_PER_ETH = 10n ** 18n;
const RPC_TIMEOUT_MS = 4500;
const RELAY_TIMEOUT_MS = 8000;
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

const EIP712_DOMAIN_TYPEHASH = keccak256(
  stringToHex(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
  ),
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

const VAULT_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function signer() view returns (address)",
  "function ticketRecipient() view returns (address)",
  "function adapterAllowed(address adapter) view returns (bool)",
  "function maxPerFill(address token) view returns (uint256)",
]);

const ERC20_ABI = parseAbi(["function balanceOf(address account) view returns (uint256)"]);
const LIDO_QUEUE_ABI = parseAbi(["function getLastRequestId() view returns (uint256)"]);
const ETHERFI_QUEUE_ABI = parseAbi(["function nextRequestId() view returns (uint32)"]);
const MAPLE_WM_ABI = parseAbi([
  "function queue() view returns (uint128 nextRequestId, uint128 lastRequestId)",
]);
const USDC_UNIT = 10n ** 6n;

export class SepoliaOnlyError extends Error {
  constructor(chainId: number) {
    super(`Refusing to run on chainId ${chainId}; sepolia-maker is restricted to 11155111`);
    this.name = "SepoliaOnlyError";
  }
}

export interface FetcherLike {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface MakerEnv {
  CHAIN_ID: string;
  RELAY_URL: string;
  QUEUE_RFQ_ADDRESS: string;
  MAKER_VAULT_ADDRESS: string;
  LIDO_ADAPTER_ADDRESS: string;
  ETHERFI_ADAPTER_ADDRESS: string;
  LIDO_QUEUE_ADDRESS: string;
  ETHERFI_QUEUE_ADDRESS: string;
  WETH_ADDRESS: string;
  AWETH_ADDRESS: string;
  PROTOCOL_FEE_CBP: string;
  BID_TTL_SEC: string;
  QUEUE_HEADROOM: string;
  SEPOLIA_MAKER_SIGNER_KEY?: string;
  SEPOLIA_RPC_URLS?: string;
  /** Optional Maple `tsyrupUSDC` Sepolia market (all 4 vars required to enable). */
  MAPLE_ADAPTER_ADDRESS?: string;
  MAPLE_WM_ADDRESS?: string;
  MAPLE_MAKER_VAULT_ADDRESS?: string;
  USDC_ADDRESS?: string;
  AUSDC_ADDRESS?: string;
  RELAY?: FetcherLike;
}

export interface MapleMakerConfig {
  adapter: Address;
  withdrawalManager: Address;
  makerVault: Address;
  usdc: Address;
  aUsdc: Address;
}

export interface ParsedMakerConfig {
  chainId: typeof SEPOLIA_CHAIN_ID;
  relayUrl: string;
  queueRfq: Address;
  makerVault: Address;
  lidoAdapter: Address;
  etherFiAdapter: Address;
  lidoQueue: Address;
  etherFiQueue: Address;
  weth: Address;
  aWeth: Address;
  maple: MapleMakerConfig | null;
  protocolFeeCbp: bigint;
  bidTtlSec: number;
  queueHeadroom: bigint;
  rpcUrls: readonly string[];
}

export interface QueueBidPayload {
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

export interface SubmitBidEnvelope {
  chainId: typeof SEPOLIA_CHAIN_ID;
  bid: QueueBidPayload;
  signature: Hex;
}

export interface MapleVaultChainState {
  paused: boolean;
  signer: Address;
  ticketRecipient: Address;
  adapterAllowed: boolean;
  maxPerFill: bigint;
  availableUsdc: bigint;
  lastRequestId: bigint;
}

export interface VaultChainState {
  paused: boolean;
  signer: Address;
  ticketRecipient: Address;
  lidoAllowed: boolean;
  etherFiAllowed: boolean;
  maxPerFill: bigint;
  availableWei: bigint;
  lidoLastRequestId: bigint;
  etherFiNextRequestId: bigint;
  maple?: MapleVaultChainState | null;
}

export interface TierSubmission {
  tier: string;
  adapter: "lido" | "etherfi" | "maple";
  discountCbp: number;
  status: "accepted" | "rejected";
  httpStatus: number;
  code: string | null;
}

export type MakerTickResult =
  | {
      kind: "skipped";
      reason:
        | "missing_signer_key"
        | "invalid_signer_key"
        | "missing_rpc_urls"
        | "vault_paused"
        | "signer_not_authorized_on_vault"
        | "no_eligible_tiers";
    }
  | {
      kind: "submitted";
      accepted: number;
      rejected: number;
      availableEth: string;
      results: TierSubmission[];
    };

interface QuoteTierSpec {
  id: string;
  adapter: "lido" | "etherfi" | "maple";
  discountCbp: number;
  minFaceWei: bigint;
  maxFaceWei: bigint;
  maxTotalFaceWei: bigint;
  nonceOffset: bigint;
}

export const DEFAULT_MAPLE_QUOTE_TIERS: readonly QuoteTierSpec[] = [
  {
    id: "maple-standard",
    adapter: "maple",
    discountCbp: 1557, // 15.57 bps (~8.12% APR / 7d, matching Aave USDC + 5.0% preset)
    minFaceWei: 1_000n * USDC_UNIT,
    maxFaceWei: 250_000n * USDC_UNIT,
    maxTotalFaceWei: 1_000_000n * USDC_UNIT,
    nonceOffset: 4n,
  },
  {
    id: "maple-block",
    adapter: "maple",
    discountCbp: 1918, // 19.18 bps (10.00% APR / 7d)
    minFaceWei: 250_000n * USDC_UNIT,
    maxFaceWei: 1_000_000n * USDC_UNIT,
    maxTotalFaceWei: 2_500_000n * USDC_UNIT,
    nonceOffset: 5n,
  },
];

export const DEFAULT_QUOTE_TIERS: readonly QuoteTierSpec[] = [
  {
    id: "lido-standard",
    adapter: "lido",
    discountCbp: 2466, // 24.66 bps (10% APR / 9d, matches genesis Sepolia fill)
    minFaceWei: WEI_PER_ETH / 10n, // 0.1 tstETH
    maxFaceWei: 100n * WEI_PER_ETH,
    maxTotalFaceWei: 500n * WEI_PER_ETH,
    nonceOffset: 1n,
  },
  {
    id: "lido-block",
    adapter: "lido",
    discountCbp: 2959, // 29.59 bps (12% APR / 9d)
    minFaceWei: 100n * WEI_PER_ETH,
    maxFaceWei: 500n * WEI_PER_ETH,
    maxTotalFaceWei: 1_000n * WEI_PER_ETH,
    nonceOffset: 2n,
  },
  {
    id: "etherfi-standard",
    adapter: "etherfi",
    discountCbp: 2712, // 27.12 bps (11% APR / 9d)
    minFaceWei: WEI_PER_ETH / 10n, // 0.1 teETH
    maxFaceWei: 250n * WEI_PER_ETH,
    maxTotalFaceWei: 500n * WEI_PER_ETH,
    nonceOffset: 3n,
  },
];

function logEvent(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, string | number | boolean | null>,
): void {
  const line = JSON.stringify({ ts: Math.floor(Date.now() / 1000), level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function parseHttpsUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
      if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocal)) {
        out.push(parsed.toString());
      }
    } catch {
      continue;
    }
  }
  return out;
}

export function parseMakerConfig(env: MakerEnv): ParsedMakerConfig {
  const chainId = Number.parseInt(env.CHAIN_ID, 10);
  if (chainId !== SEPOLIA_CHAIN_ID) {
    throw new SepoliaOnlyError(chainId);
  }
  const rawTtl = Number.parseInt(env.BID_TTL_SEC, 10);
  const bidTtlSec = Number.isSafeInteger(rawTtl)
    ? Math.max(MIN_TTL_SEC, Math.min(MAX_TTL_SEC, rawTtl))
    : 290;
  const rawHeadroom = Number.parseInt(env.QUEUE_HEADROOM, 10);
  const queueHeadroom = BigInt(Number.isSafeInteger(rawHeadroom) && rawHeadroom > 0 ? rawHeadroom : 1000);

  const hasMaple =
    Boolean(env.MAPLE_ADAPTER_ADDRESS) &&
    Boolean(env.MAPLE_WM_ADDRESS) &&
    Boolean(env.USDC_ADDRESS) &&
    Boolean(env.AUSDC_ADDRESS);
  const maple: MapleMakerConfig | null = hasMaple
    ? {
        adapter: getAddress(env.MAPLE_ADAPTER_ADDRESS!),
        withdrawalManager: getAddress(env.MAPLE_WM_ADDRESS!),
        makerVault: getAddress(env.MAPLE_MAKER_VAULT_ADDRESS || env.MAKER_VAULT_ADDRESS),
        usdc: getAddress(env.USDC_ADDRESS!),
        aUsdc: getAddress(env.AUSDC_ADDRESS!),
      }
    : null;

  return {
    chainId: SEPOLIA_CHAIN_ID,
    relayUrl: env.RELAY_URL.replace(/\/+$/, ""),
    queueRfq: getAddress(env.QUEUE_RFQ_ADDRESS),
    makerVault: getAddress(env.MAKER_VAULT_ADDRESS),
    lidoAdapter: getAddress(env.LIDO_ADAPTER_ADDRESS),
    etherFiAdapter: getAddress(env.ETHERFI_ADAPTER_ADDRESS),
    lidoQueue: getAddress(env.LIDO_QUEUE_ADDRESS),
    etherFiQueue: getAddress(env.ETHERFI_QUEUE_ADDRESS),
    weth: getAddress(env.WETH_ADDRESS),
    aWeth: getAddress(env.AWETH_ADDRESS),
    maple,
    protocolFeeCbp: BigInt(env.PROTOCOL_FEE_CBP),
    bidTtlSec,
    queueHeadroom,
    rpcUrls: parseHttpsUrls(env.SEPOLIA_RPC_URLS),
  };
}

export function computeDomainSeparator(verifyingContract: Address): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, BigInt(SEPOLIA_CHAIN_ID), verifyingContract],
    ),
  );
}

export function hashQueueBid(bid: QueueBidPayload): Hex {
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
  );
}

export function computeBidDigest(verifyingContract: Address, bid: QueueBidPayload): Hex {
  return keccak256(
    concatHex(["0x1901", computeDomainSeparator(verifyingContract), hashQueueBid(bid)]),
  );
}

/** Enforce EIP-2 low-s and v in {27, 28} matching `AaveV3MakerVault.isValidSignature`. */
export function normalizeLowS(signature: Hex): Hex {
  const hex = signature.slice(2);
  if (hex.length !== 130) {
    throw new Error(`Expected 65-byte ECDSA signature, got ${hex.length / 2} bytes`);
  }
  const r = `0x${hex.slice(0, 64)}` as Hex;
  let s = BigInt(`0x${hex.slice(64, 128)}`);
  let v = Number.parseInt(hex.slice(128, 130), 16);
  if (v === 0 || v === 1) v += 27;
  if (s > SECP256K1N_HALF) {
    s = SECP256K1_N - s;
    v = v === 27 ? 28 : 27;
  }
  if (v !== 27 && v !== 28) {
    throw new Error(`Unsupported ECDSA recovery byte v=${v}`);
  }
  return concatHex([r, padHex(toHex(s), { size: 32 }), padHex(toHex(v), { size: 1 })]);
}

function grossPayoutFloor(faceWei: bigint, discountCbp: number): bigint {
  return (faceWei * (CBP_DENOM - BigInt(discountCbp))) / CBP_DENOM;
}

export function buildQuoteLadder(
  cfg: ParsedMakerConfig,
  state: VaultChainState,
  nowSec: number,
  tiers: readonly QuoteTierSpec[] = DEFAULT_QUOTE_TIERS,
): Array<{ spec: QuoteTierSpec; bid: QueueBidPayload }> {
  const deadline = nowSec + cfg.bidTtlSec;
  const nonceBase = BigInt(nowSec) * 10n;
  const out: Array<{ spec: QuoteTierSpec; bid: QueueBidPayload }> = [];

  for (const spec of tiers) {
    if (spec.adapter === "maple") continue;
    const allowed = spec.adapter === "lido" ? state.lidoAllowed : state.etherFiAllowed;
    if (!allowed) continue;

    const minGross = grossPayoutFloor(spec.minFaceWei, spec.discountCbp);
    if (state.availableWei < minGross) continue;

    let maxFace = spec.maxFaceWei;
    if (state.maxPerFill > 0n && maxFace > state.maxPerFill) {
      maxFace = state.maxPerFill;
    }
    if (maxFace < spec.minFaceWei) continue;

    const maxTotalFace = spec.maxTotalFaceWei < maxFace ? maxFace : spec.maxTotalFaceWei;
    const adapterAddr = spec.adapter === "lido" ? cfg.lidoAdapter : cfg.etherFiAdapter;
    const baseQueuePos =
      spec.adapter === "lido" ? state.lidoLastRequestId : state.etherFiNextRequestId;

    const bid: QueueBidPayload = {
      maker: cfg.makerVault,
      recipient: getAddress(state.ticketRecipient),
      adapter: adapterAddr,
      payoutToken: cfg.weth,
      discountCbp: spec.discountCbp,
      maxQueuePos: (baseQueuePos + cfg.queueHeadroom).toString(),
      minFaceValue: spec.minFaceWei.toString(),
      maxFaceValue: maxFace.toString(),
      maxTotalFace: maxTotalFace.toString(),
      deadline,
      nonce: (nonceBase + spec.nonceOffset).toString(),
      requireSafe: true,
      allowClaimable: false,
      useCallback: true,
    };
    out.push({ spec, bid });
  }

  if (cfg.maple && state.maple && !state.maple.paused && state.maple.adapterAllowed) {
    const ms = state.maple;
    if (ms.signer.toLowerCase() === state.signer.toLowerCase()) {
      for (const spec of DEFAULT_MAPLE_QUOTE_TIERS) {
        const minGross = grossPayoutFloor(spec.minFaceWei, spec.discountCbp);
        if (ms.availableUsdc < minGross) continue;
        let maxFace = spec.maxFaceWei;
        if (ms.maxPerFill > 0n && maxFace > ms.maxPerFill) maxFace = ms.maxPerFill;
        if (maxFace < spec.minFaceWei) continue;
        const maxTotalFace = spec.maxTotalFaceWei < maxFace ? maxFace : spec.maxTotalFaceWei;
        out.push({
          spec,
          bid: {
            maker: cfg.maple.makerVault,
            recipient: getAddress(ms.ticketRecipient),
            adapter: cfg.maple.adapter,
            payoutToken: cfg.maple.usdc,
            discountCbp: spec.discountCbp,
            maxQueuePos: (ms.lastRequestId + cfg.queueHeadroom).toString(),
            minFaceValue: spec.minFaceWei.toString(),
            maxFaceValue: maxFace.toString(),
            maxTotalFace: maxTotalFace.toString(),
            deadline,
            nonce: (nonceBase + spec.nonceOffset).toString(),
            requireSafe: true,
            allowClaimable: false,
            useCallback: true,
          },
        });
      }
    }
  }
  return out;
}

async function rpcEthCall(
  rpcUrls: readonly string[],
  to: Address,
  data: Hex,
  fetchFn: FetchLike,
): Promise<Hex> {
  let lastErr = "no_rpc_urls";
  for (const url of rpcUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const resp = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "IngotSepoliaMaker/1.0",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to, data }, "latest"],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        lastErr = `http_${resp.status}`;
        continue;
      }
      const json: unknown = await resp.json();
      if (typeof json === "object" && json !== null && "result" in json) {
        const res = (json as { result?: unknown }).result;
        if (typeof res === "string" && /^0x([0-9a-fA-F]{2})+$/.test(res)) {
          return res.toLowerCase() as Hex;
        }
      }
      lastErr = "invalid_rpc_result";
    } catch (err) {
      lastErr = err instanceof Error ? err.name : "fetch_error";
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Sepolia eth_call failed across ${rpcUrls.length} RPCs (${lastErr})`);
}

export async function readVaultChainState(
  cfg: ParsedMakerConfig,
  fetchFn: FetchLike,
): Promise<VaultChainState> {
  const [
    pausedRaw,
    signerRaw,
    recipientRaw,
    lidoAllowedRaw,
    efAllowedRaw,
    maxPerFillRaw,
    wethBalRaw,
    aWethBalRaw,
    lidoLastRaw,
    efNextRaw,
  ] = await Promise.all([
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({ abi: VAULT_ABI, functionName: "paused" }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({ abi: VAULT_ABI, functionName: "signer" }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({ abi: VAULT_ABI, functionName: "ticketRecipient" }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({
        abi: VAULT_ABI,
        functionName: "adapterAllowed",
        args: [cfg.lidoAdapter],
      }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({
        abi: VAULT_ABI,
        functionName: "adapterAllowed",
        args: [cfg.etherFiAdapter],
      }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.makerVault,
      encodeFunctionData({
        abi: VAULT_ABI,
        functionName: "maxPerFill",
        args: [cfg.weth],
      }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.weth,
      encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [cfg.makerVault],
      }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.aWeth,
      encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [cfg.makerVault],
      }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.lidoQueue,
      encodeFunctionData({ abi: LIDO_QUEUE_ABI, functionName: "getLastRequestId" }),
      fetchFn,
    ),
    rpcEthCall(
      cfg.rpcUrls,
      cfg.etherFiQueue,
      encodeFunctionData({ abi: ETHERFI_QUEUE_ABI, functionName: "nextRequestId" }),
      fetchFn,
    ),
  ]);

  const wethBal = decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: wethBalRaw });
  const aWethBal = decodeFunctionResult({
    abi: ERC20_ABI,
    functionName: "balanceOf",
    data: aWethBalRaw,
  });

  let mapleState: MapleVaultChainState | null = null;
  if (cfg.maple) {
    const m = cfg.maple;
    const [mPausedRaw, mSignerRaw, mRecipRaw, mAllowRaw, mMaxRaw, uBalRaw, auBalRaw, qRaw] =
      await Promise.all([
        rpcEthCall(
          cfg.rpcUrls,
          m.makerVault,
          encodeFunctionData({ abi: VAULT_ABI, functionName: "paused" }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.makerVault,
          encodeFunctionData({ abi: VAULT_ABI, functionName: "signer" }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.makerVault,
          encodeFunctionData({ abi: VAULT_ABI, functionName: "ticketRecipient" }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.makerVault,
          encodeFunctionData({
            abi: VAULT_ABI,
            functionName: "adapterAllowed",
            args: [m.adapter],
          }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.makerVault,
          encodeFunctionData({
            abi: VAULT_ABI,
            functionName: "maxPerFill",
            args: [m.usdc],
          }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.usdc,
          encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [m.makerVault] }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.aUsdc,
          encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [m.makerVault] }),
          fetchFn,
        ),
        rpcEthCall(
          cfg.rpcUrls,
          m.withdrawalManager,
          encodeFunctionData({ abi: MAPLE_WM_ABI, functionName: "queue" }),
          fetchFn,
        ),
      ]);
    const uBal = decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data: uBalRaw });
    const auBal = decodeFunctionResult({
      abi: ERC20_ABI,
      functionName: "balanceOf",
      data: auBalRaw,
    });
    const [, lastReqId] = decodeFunctionResult({
      abi: MAPLE_WM_ABI,
      functionName: "queue",
      data: qRaw,
    });
    mapleState = {
      paused: decodeFunctionResult({ abi: VAULT_ABI, functionName: "paused", data: mPausedRaw }),
      signer: getAddress(
        decodeFunctionResult({ abi: VAULT_ABI, functionName: "signer", data: mSignerRaw }),
      ),
      ticketRecipient: getAddress(
        decodeFunctionResult({
          abi: VAULT_ABI,
          functionName: "ticketRecipient",
          data: mRecipRaw,
        }),
      ),
      adapterAllowed: decodeFunctionResult({
        abi: VAULT_ABI,
        functionName: "adapterAllowed",
        data: mAllowRaw,
      }),
      maxPerFill: decodeFunctionResult({
        abi: VAULT_ABI,
        functionName: "maxPerFill",
        data: mMaxRaw,
      }),
      availableUsdc: uBal + auBal,
      lastRequestId: BigInt(lastReqId),
    };
  }

  return {
    paused: decodeFunctionResult({ abi: VAULT_ABI, functionName: "paused", data: pausedRaw }),
    signer: getAddress(
      decodeFunctionResult({ abi: VAULT_ABI, functionName: "signer", data: signerRaw }),
    ),
    ticketRecipient: getAddress(
      decodeFunctionResult({
        abi: VAULT_ABI,
        functionName: "ticketRecipient",
        data: recipientRaw,
      }),
    ),
    lidoAllowed: decodeFunctionResult({
      abi: VAULT_ABI,
      functionName: "adapterAllowed",
      data: lidoAllowedRaw,
    }),
    etherFiAllowed: decodeFunctionResult({
      abi: VAULT_ABI,
      functionName: "adapterAllowed",
      data: efAllowedRaw,
    }),
    maxPerFill: decodeFunctionResult({
      abi: VAULT_ABI,
      functionName: "maxPerFill",
      data: maxPerFillRaw,
    }),
    availableWei: wethBal + aWethBal,
    lidoLastRequestId: decodeFunctionResult({
      abi: LIDO_QUEUE_ABI,
      functionName: "getLastRequestId",
      data: lidoLastRaw,
    }),
    etherFiNextRequestId: BigInt(
      decodeFunctionResult({
        abi: ETHERFI_QUEUE_ABI,
        functionName: "nextRequestId",
        data: efNextRaw,
      }),
    ),
    maple: mapleState,
  };
}

function extractErrorCode(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  if (!("error" in payload)) return null;
  const err = (payload as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return null;
  if (!("code" in err)) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

export interface MakerTickDeps {
  nowSec?: () => number;
  rpcFetch?: FetchLike;
  relayFetch?: FetchLike;
  stateOverride?: VaultChainState;
}

export async function runMakerTick(
  env: MakerEnv,
  deps: MakerTickDeps = {},
): Promise<MakerTickResult> {
  const cfg = parseMakerConfig(env);
  const rawKey = env.SEPOLIA_MAKER_SIGNER_KEY?.trim();
  if (!rawKey) {
    logEvent("warn", "maker_tick_skipped", { reason: "missing_signer_key", chainId: cfg.chainId });
    return { kind: "skipped", reason: "missing_signer_key" };
  }
  if (!PRIVATE_KEY_RE.test(rawKey)) {
    logEvent("error", "maker_tick_skipped", { reason: "invalid_signer_key", chainId: cfg.chainId });
    return { kind: "skipped", reason: "invalid_signer_key" };
  }
  if (!deps.stateOverride && cfg.rpcUrls.length === 0) {
    logEvent("warn", "maker_tick_skipped", { reason: "missing_rpc_urls", chainId: cfg.chainId });
    return { kind: "skipped", reason: "missing_rpc_urls" };
  }

  const account = privateKeyToAccount(rawKey as Hex);
  const rpcFetch: FetchLike = deps.rpcFetch ?? ((input, init) => fetch(input, init));
  const relayFetch: FetchLike =
    deps.relayFetch ??
    (env.RELAY
      ? (input, init) => env.RELAY!.fetch(input, init)
      : (input, init) => fetch(input, init));

  const state = deps.stateOverride ?? (await readVaultChainState(cfg, rpcFetch));
  if (state.paused) {
    logEvent("warn", "maker_tick_skipped", { reason: "vault_paused", chainId: cfg.chainId });
    return { kind: "skipped", reason: "vault_paused" };
  }
  if (state.signer.toLowerCase() !== account.address.toLowerCase()) {
    logEvent("warn", "maker_tick_skipped", {
      reason: "signer_not_authorized_on_vault",
      chainId: cfg.chainId,
    });
    return { kind: "skipped", reason: "signer_not_authorized_on_vault" };
  }

  const nowSec = deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000);
  const ladder = buildQuoteLadder(cfg, state, nowSec);
  if (ladder.length === 0) {
    logEvent("warn", "maker_tick_skipped", {
      reason: "no_eligible_tiers",
      chainId: cfg.chainId,
    });
    return { kind: "skipped", reason: "no_eligible_tiers" };
  }

  const results: TierSubmission[] = [];
  let accepted = 0;
  let rejected = 0;

  for (const { spec, bid } of ladder) {
    const digest = computeBidDigest(cfg.queueRfq, bid);
    const rawSig = await account.sign({ hash: digest });
    const signature = normalizeLowS(rawSig);
    const envelope: SubmitBidEnvelope = {
      chainId: SEPOLIA_CHAIN_ID,
      bid,
      signature,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    try {
      const resp = await relayFetch(`${cfg.relayUrl}/v1/bids`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "IngotSepoliaMaker/1.0",
        },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      let body: unknown = null;
      try {
        body = await resp.json();
      } catch {
        body = null;
      }
      if (resp.status === 201) {
        accepted += 1;
        results.push({
          tier: spec.id,
          adapter: spec.adapter,
          discountCbp: spec.discountCbp,
          status: "accepted",
          httpStatus: resp.status,
          code: null,
        });
      } else {
        rejected += 1;
        results.push({
          tier: spec.id,
          adapter: spec.adapter,
          discountCbp: spec.discountCbp,
          status: "rejected",
          httpStatus: resp.status,
          code: extractErrorCode(body),
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const wholeEth = state.availableWei / WEI_PER_ETH;
  const fracEth = ((state.availableWei % WEI_PER_ETH) / 10n ** 14n).toString().padStart(4, "0");
  const availableEth = `${wholeEth.toString()}.${fracEth}`;

  logEvent("info", "maker_tick_done", {
    chainId: cfg.chainId,
    accepted,
    rejected,
    availableEth,
    lidoAllowed: state.lidoAllowed,
    etherFiAllowed: state.etherFiAllowed,
  });

  return { kind: "submitted", accepted, rejected, availableEth, results };
}

interface ScheduledControllerLike {
  scheduledTime: number;
  cron: string;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async scheduled(
    _controller: ScheduledControllerLike,
    env: MakerEnv,
    ctx: ExecutionContextLike,
  ): Promise<void> {
    ctx.waitUntil(
      runMakerTick(env).catch((err) => {
        logEvent("error", "maker_tick_failed", {
          reason: err instanceof Error ? err.name : "unknown",
        });
      }),
    );
  },
};
