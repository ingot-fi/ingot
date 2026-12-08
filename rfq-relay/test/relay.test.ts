import { describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  toFunctionSelector,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bidBookKey } from "../src/bid-book.js";
import { kvAdaptersKey, parseEnvConfig } from "../src/config.js";
import {
  AAVE_POOL_ABI,
  ADAPTER_ABI,
  CHAINLINK_ABI,
  encodeRequestAndFillMaple,
  ERC20_ABI,
  hashBid,
  hashBidDigest,
  hashCancelBidDigest,
  LIDO_ADAPTER_ABI,
  LIDO_ORACLE_ABI,
  LIDO_WQ_ABI,
  MAPLE_ADAPTER_ABI,
  MAPLE_GLOBALS_ABI,
  MAPLE_MANAGER_ABI,
  MULTICALL3_ABI,
  MULTICALL3_ADDRESS,
  MAPLE_POOL_ABI,
  MAPLE_WM_ABI,
  QUEUE_RFQ_ABI,
  TOPIC_BID_FILLED,
  TOPIC_MIN_NONCE_UPDATED,
} from "../src/crypto.js";
import { handleFetch } from "../src/index.js";
import { runScheduledSync } from "../src/indexer.js";
import { RpcQuorumClient, type FetchLike } from "../src/rpc.js";
import type { AdapterConfig, Address, Hex, QueueBidInput } from "../src/types.js";
import {
  createTestHarness,
  TEST_AAVE_POOL,
  TEST_CHAINLINK,
  TEST_LIDO_ADAPTER,
  TEST_LIDO_ORACLE,
  TEST_LIDO_WQ,
  TEST_RFQ,
  TEST_USDC,
  TEST_WETH,
} from "./mocks/env.js";

// Public throwaway Anvil test keys (NEVER hold real funds)
const MAKER_A = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const MAKER_B = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const SELLER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
const TEST_MAPLE_ADAPTER = getAddress("0x4444000000000000000000000000000000000001");
const TEST_MAPLE_POOL = getAddress("0x4444000000000000000000000000000000000002");
const TEST_MAPLE_MGR = getAddress("0x4444000000000000000000000000000000000003");
const TEST_MAPLE_WM = getAddress("0x4444000000000000000000000000000000000004");
const TEST_MAPLE_GLOBALS = getAddress("0x4444000000000000000000000000000000000005");

const SEL_LAST_REQ = toFunctionSelector("getLastRequestId()");
const SEL_LAST_FIN = toFunctionSelector("getLastFinalizedRequestId()");
const SEL_UNFIN = toFunctionSelector("unfinalizedStETH()");
const SEL_BUNKER = toFunctionSelector("isBunkerModeActive()");
const SEL_PAUSED = toFunctionSelector("isPaused()");
const SEL_MIN_NONCE = toFunctionSelector("minValidNonce(address)");
const SEL_FILLED = toFunctionSelector("filledFaceValue(bytes32)");
const SEL_NONCE_CANCELLED = toFunctionSelector("isNonceCancelled(address,uint256)");
const SEL_BAL = toFunctionSelector("balanceOf(address)");
const SEL_ALLOW = toFunctionSelector("allowance(address,address)");
const SEL_CLAIM_INFO = toFunctionSelector("getClaimInfo(uint256)");
const SEL_MAPLE_POOL = toFunctionSelector("pool()");
const SEL_MAPLE_MGR = toFunctionSelector("manager()");
const SEL_MAPLE_CONVERT_ASSETS = toFunctionSelector("convertToAssets(uint256)");
const SEL_MAPLE_CONVERT_EXIT = toFunctionSelector("convertToExitAssets(uint256)");
const SEL_MAPLE_LOSSES = toFunctionSelector("unrealizedLosses()");
const SEL_MAPLE_ACTIVE = toFunctionSelector("active()");
const SEL_MAPLE_WM = toFunctionSelector("withdrawalManager()");
const SEL_MAPLE_GLOBALS = toFunctionSelector("globals()");
const SEL_MAPLE_QUEUE = toFunctionSelector("queue()");
const SEL_MAPLE_PROTO_PAUSED = toFunctionSelector("protocolPaused()");
const SEL_MAPLE_FN_PAUSED = toFunctionSelector("isFunctionPaused(bytes4)");

const NOW = Math.floor(Date.now() / 1000) + 60;
const BLOCK = 26_583_200;

interface MockChainState {
  block: number;
  blockHashes: Record<number, Hex>;
  claim: {
    owner: Address;
    payoutToken: Address;
    faceValue: bigint;
    queuePosition: bigint;
    isSafe: boolean;
    isClaimable: boolean;
    isClaimed: boolean;
  };
  minValidNonce: bigint;
  cancelledNonces: Set<string>;
  filledByHash: Map<string, bigint>;
  balance: bigint;
  allowance: bigint;
  failFillForMaker: Set<string>;
  failFillReason: "InsufficientDelivery" | "NotTicketOwner";
  lidoLastId: bigint;
  lidoFinalizedId: bigint;
  lidoUnfinalized: bigint;
  lidoBunker: boolean;
  lidoPaused: boolean;
  oracleSubmitting: boolean;
  oracleState?: {
    deadlineTime: bigint;
    mainDataHash: Hex;
    mainDataSubmitted: boolean;
    extraDataSubmitted: boolean;
    extraDataItemsCount: bigint;
  };
  claimByTicketId: Map<string, Partial<MockChainState["claim"]>>;
  getClaimInfoCalls: string[];
  lastStethSimData: Hex | null;
  lastMapleSimData: Hex | null;
  maple: {
    pool: Address;
    manager: Address;
    withdrawalManager: Address;
    globals: Address;
    spotAssets: bigint;
    exitAssets: bigint;
    unrealizedLosses: bigint;
    active: boolean;
    nextRequestId: bigint;
    lastRequestId: bigint;
    protocolPaused: boolean | "revert";
    functionPaused: boolean | "revert";
    failSim: boolean;
  };
  logs: Array<Record<string, unknown>>;
  down: boolean;
}

function defaultState(): MockChainState {
  return {
    block: BLOCK,
    blockHashes: {
      [BLOCK - 3]: `0x${"a1".repeat(32)}`,
      [BLOCK - 2]: `0x${"a2".repeat(32)}`,
      [BLOCK - 1]: `0x${"a3".repeat(32)}`,
      [BLOCK]: `0x${"a4".repeat(32)}`,
      [BLOCK + 1]: `0x${"a5".repeat(32)}`,
      [BLOCK + 2]: `0x${"a6".repeat(32)}`,
    },
    claim: {
      owner: SELLER,
      payoutToken: TEST_WETH,
      faceValue: 100n * 10n ** 18n,
      queuePosition: 144_000n,
      isSafe: true,
      isClaimable: false,
      isClaimed: false,
    },
    minValidNonce: 0n,
    cancelledNonces: new Set(),
    filledByHash: new Map(),
    balance: 1000n * 10n ** 18n,
    allowance: 1000n * 10n ** 18n,
    failFillForMaker: new Set(),
    failFillReason: "InsufficientDelivery",
    lidoLastId: 144_150n,
    lidoFinalizedId: 143_580n,
    lidoUnfinalized: 129_000n * 10n ** 18n,
    lidoBunker: false,
    lidoPaused: false,
    oracleSubmitting: false,
    claimByTicketId: new Map(),
    getClaimInfoCalls: [],
    lastStethSimData: null,
    lastMapleSimData: null,
    maple: {
      pool: TEST_MAPLE_POOL,
      manager: TEST_MAPLE_MGR,
      withdrawalManager: TEST_MAPLE_WM,
      globals: TEST_MAPLE_GLOBALS,
      spotAssets: 120_000_000n,
      exitAssets: 118_000_000n,
      unrealizedLosses: 0n,
      active: true,
      nextRequestId: 50n,
      lastRequestId: 79n,
      protocolPaused: false,
      functionPaused: false,
      failSim: false,
    },
    logs: [],
    down: false,
  };
}

function makeRpcFetch(st: MockChainState): FetchLike {
  const ok = (result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const rev = (errorName: "InsufficientDelivery" | "NotTicketOwner") =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: 3,
          message: "execution reverted",
          data: encodeErrorResult({ abi: QUEUE_RFQ_ABI, errorName }),
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const handler: FetchLike = async (_input, init) => {
    if (st.down) return new Response("bad gateway", { status: 502 });
    const req = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    if (req.method === "eth_blockNumber") return ok(toHex(st.block));
    if (req.method === "eth_getCode") return ok("0x"); // EOAs in this suite
    if (req.method === "eth_getLogs") return ok(st.logs);
    if (req.method === "eth_getBlockByNumber") {
      const n = Number.parseInt(String(req.params[0]), 16);
      const hash = st.blockHashes[n] ?? (`0x${n.toString(16).padStart(64, "0")}` as Hex);
      return ok({ number: toHex(n), hash, timestamp: toHex(NOW) });
    }
    if (req.method === "eth_call") {
      const tx = req.params[0] as { to: string; data: Hex; from?: string };
      const to = tx.to.toLowerCase();
      if (to === MULTICALL3_ADDRESS.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: MULTICALL3_ABI, data: tx.data });
        if (decoded.functionName === "getBlockHash") {
          const n = Number(decoded.args[0]);
          const hash = st.blockHashes[n] ?? (`0x${n.toString(16).padStart(64, "0")}` as Hex);
          return ok(encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "getBlockHash", result: hash }));
        }
        if (decoded.functionName === "aggregate3") {
          const results: { success: boolean; returnData: Hex }[] = [];
          for (const sub of decoded.args[0]) {
            const subResp = await handler(_input, {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "eth_call",
                params: [{ to: sub.target, data: sub.callData }, req.params[1]],
              }),
            });
            const subJson = (await subResp.json()) as { result?: Hex; error?: { data?: Hex } };
            if (subJson.error) {
              results.push({ success: false, returnData: subJson.error.data ?? "0x" });
            } else {
              results.push({ success: true, returnData: subJson.result ?? "0x" });
            }
          }
          return ok(
            encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results }),
          );
        }
      }
      const sel = tx.data.slice(0, 10).toLowerCase();

      if (to === TEST_RFQ.toLowerCase()) {
        if (sel === SEL_MIN_NONCE) {
          return ok(
            encodeFunctionResult({
              abi: QUEUE_RFQ_ABI,
              functionName: "minValidNonce",
              result: st.minValidNonce,
            }),
          );
        }
        if (sel === SEL_FILLED) {
          const arg = `0x${tx.data.slice(10, 74)}`.toLowerCase();
          return ok(
            encodeFunctionResult({
              abi: QUEUE_RFQ_ABI,
              functionName: "filledFaceValue",
              result: st.filledByHash.get(arg) ?? 0n,
            }),
          );
        }
        if (sel === SEL_NONCE_CANCELLED) {
          const nonce = BigInt(`0x${tx.data.slice(74, 138)}`).toString();
          return ok(
            encodeFunctionResult({
              abi: QUEUE_RFQ_ABI,
              functionName: "isNonceCancelled",
              result: st.cancelledNonces.has(nonce),
            }),
          );
        }
        // fillBid(...)
        const rawLower = tx.data.toLowerCase();
        for (const m of st.failFillForMaker) {
          if (rawLower.includes(m.slice(2).toLowerCase())) {
            return rev(st.failFillReason);
          }
        }
        return ok(
          encodeFunctionResult({
            abi: QUEUE_RFQ_ABI,
            functionName: "fillBid",
            result: [99n * 10n ** 18n, 2n * 10n ** 16n],
          }),
        );
      }

      if (to === TEST_WETH.toLowerCase() || to === TEST_USDC.toLowerCase()) {
        if (sel === SEL_BAL) {
          return ok(
            encodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", result: st.balance }),
          );
        }
        if (sel === SEL_ALLOW) {
          return ok(
            encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: st.allowance }),
          );
        }
      }

      if (to === TEST_LIDO_ADAPTER.toLowerCase()) {
        if (sel === SEL_CLAIM_INFO) {
          const tid = BigInt(`0x${tx.data.slice(10, 74)}`).toString();
          st.getClaimInfoCalls.push(tid);
          const override = st.claimByTicketId.get(tid);
          return ok(
            encodeFunctionResult({
              abi: ADAPTER_ABI,
              functionName: "getClaimInfo",
              result: override ? { ...st.claim, ...override } : st.claim,
            }),
          );
        }
        // requestAndFillStETH
        st.lastStethSimData = tx.data;
        return ok(`0x${"0".repeat(192)}`);
      }

      if (to === TEST_MAPLE_ADAPTER.toLowerCase()) {
        if (sel === SEL_MAPLE_POOL) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_ADAPTER_ABI,
              functionName: "pool",
              result: st.maple.pool,
            }),
          );
        }
        if (sel === SEL_CLAIM_INFO) {
          const tid = BigInt(`0x${tx.data.slice(10, 74)}`).toString();
          st.getClaimInfoCalls.push(tid);
          const override = st.claimByTicketId.get(tid);
          return ok(
            encodeFunctionResult({
              abi: ADAPTER_ABI,
              functionName: "getClaimInfo",
              result: override ? { ...st.claim, ...override } : st.claim,
            }),
          );
        }
        // requestAndFill
        st.lastMapleSimData = tx.data;
        if (st.maple.failSim) return rev("InsufficientDelivery");
        return ok(`0x${"0".repeat(192)}`);
      }

      if (to === TEST_MAPLE_POOL.toLowerCase()) {
        if (sel === SEL_MAPLE_MGR) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_POOL_ABI,
              functionName: "manager",
              result: st.maple.manager,
            }),
          );
        }
        if (sel === SEL_MAPLE_CONVERT_ASSETS) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_POOL_ABI,
              functionName: "convertToAssets",
              result: st.maple.spotAssets,
            }),
          );
        }
        if (sel === SEL_MAPLE_CONVERT_EXIT) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_POOL_ABI,
              functionName: "convertToExitAssets",
              result: st.maple.exitAssets,
            }),
          );
        }
        if (sel === SEL_MAPLE_LOSSES) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_POOL_ABI,
              functionName: "unrealizedLosses",
              result: st.maple.unrealizedLosses,
            }),
          );
        }
      }

      if (to === TEST_MAPLE_MGR.toLowerCase()) {
        if (sel === SEL_MAPLE_ACTIVE) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_MANAGER_ABI,
              functionName: "active",
              result: st.maple.active,
            }),
          );
        }
        if (sel === SEL_MAPLE_WM) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_MANAGER_ABI,
              functionName: "withdrawalManager",
              result: st.maple.withdrawalManager,
            }),
          );
        }
        if (sel === SEL_MAPLE_GLOBALS) {
          return ok(
            encodeFunctionResult({
              abi: MAPLE_MANAGER_ABI,
              functionName: "globals",
              result: st.maple.globals,
            }),
          );
        }
      }

      if (to === TEST_MAPLE_WM.toLowerCase() && sel === SEL_MAPLE_QUEUE) {
        return ok(
          encodeFunctionResult({
            abi: MAPLE_WM_ABI,
            functionName: "queue",
            result: [st.maple.nextRequestId, st.maple.lastRequestId],
          }),
        );
      }

      if (to === TEST_MAPLE_GLOBALS.toLowerCase()) {
        if (sel === SEL_MAPLE_PROTO_PAUSED) {
          if (st.maple.protocolPaused === "revert") return rev("InsufficientDelivery");
          return ok(
            encodeFunctionResult({
              abi: MAPLE_GLOBALS_ABI,
              functionName: "protocolPaused",
              result: st.maple.protocolPaused,
            }),
          );
        }
        if (sel === SEL_MAPLE_FN_PAUSED) {
          if (st.maple.functionPaused === "revert") return rev("InsufficientDelivery");
          return ok(
            encodeFunctionResult({
              abi: MAPLE_GLOBALS_ABI,
              functionName: "isFunctionPaused",
              result: st.maple.functionPaused,
            }),
          );
        }
      }

      if (to === TEST_LIDO_WQ.toLowerCase()) {
        if (sel === SEL_LAST_REQ) {
          return ok(
            encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId", result: st.lidoLastId }),
          );
        }
        if (sel === SEL_LAST_FIN) {
          return ok(
            encodeFunctionResult({
              abi: LIDO_WQ_ABI,
              functionName: "getLastFinalizedRequestId",
              result: st.lidoFinalizedId,
            }),
          );
        }
        if (sel === SEL_UNFIN) {
          return ok(
            encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "unfinalizedStETH", result: st.lidoUnfinalized }),
          );
        }
        if (sel === SEL_BUNKER) {
          return ok(
            encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive", result: st.lidoBunker }),
          );
        }
        if (sel === SEL_PAUSED) {
          return ok(
            encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isPaused", result: st.lidoPaused }),
          );
        }
      }

      if (to === TEST_LIDO_ORACLE.toLowerCase()) {
        const os = st.oracleState;
        return ok(
          encodeFunctionResult({
            abi: LIDO_ORACLE_ABI,
            functionName: "getProcessingState",
            result: [
              1n,
              os?.deadlineTime ?? BigInt(NOW + 3600),
              os ? os.mainDataHash : st.oracleSubmitting ? (`0x${"11".repeat(32)}` as Hex) : zeroHash,
              os ? os.mainDataSubmitted : st.oracleSubmitting,
              zeroHash,
              1n,
              os ? os.extraDataSubmitted : false,
              os ? os.extraDataItemsCount : st.oracleSubmitting ? 2n : 0n,
              0n,
            ],
          }),
        );
      }

      if (to === TEST_AAVE_POOL.toLowerCase()) {
        const isUsdc = tx.data.toLowerCase().includes(TEST_USDC.slice(2).toLowerCase());
        const rate = isUsdc ? 322n * 10n ** 23n : 157n * 10n ** 23n; // 3.22% / 1.57%
        return ok(
          encodeFunctionResult({
            abi: AAVE_POOL_ABI,
            functionName: "getReserveData",
            result: [0n, 0n, rate, 0n, 0n, 0n, 0, 0, TEST_WETH, TEST_WETH, TEST_WETH, TEST_WETH, 0n, 0n, 0n],
          }),
        );
      }

      if (to === TEST_CHAINLINK.toLowerCase()) {
        return ok(
          encodeFunctionResult({
            abi: CHAINLINK_ABI,
            functionName: "latestRoundData",
            result: [1n, 143889000000n, 0n, BigInt(NOW), 1n],
          }),
        );
      }
    }
    throw new Error(`Unhandled RPC ${req.method} ${JSON.stringify(req.params)}`);
  };
  return handler;
}

function seedAdaptersAndMakers(
  h: ReturnType<typeof createTestHarness>,
  makers: Array<{ address: Address; maxLiveBids?: number; status?: string }>,
) {
  const list: AdapterConfig[] = [
    {
      adapter: TEST_LIDO_ADAPTER,
      payoutToken: TEST_WETH,
      kind: "lido",
      symbol: "WETH",
      decimals: 18,
      enabled: true,
      label: "Lido unstETH",
    },
  ];
  h.kvStore.set(kvAdaptersKey(1), JSON.stringify(list));
  for (const m of makers) {
    h.d1Raw
      .prepare(
        "INSERT INTO makers (address, label, status, max_live_bids, fail_score, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run(m.address, "desk", m.status ?? "active", m.maxLiveBids ?? 200, NOW);
  }
}

async function signBid(
  account: typeof MAKER_A,
  overrides: Partial<QueueBidInput> = {},
): Promise<{ chainId: number; bid: QueueBidInput; signature: Hex }> {
  const bid: QueueBidInput = {
    maker: account.address,
    recipient: account.address,
    adapter: TEST_LIDO_ADAPTER,
    payoutToken: TEST_WETH,
    discountCbp: 1000,
    maxQueuePos: "145000",
    minFaceValue: (10n * 10n ** 18n).toString(),
    maxFaceValue: (500n * 10n ** 18n).toString(),
    maxTotalFace: (500n * 10n ** 18n).toString(),
    deadline: NOW + 120,
    nonce: "1",
    requireSafe: true,
    allowClaimable: false,
    useCallback: false,
    ...overrides,
  };
  const digest = hashBidDigest(1, TEST_RFQ, bid);
  const signature = await account.sign({ hash: digest });
  return { chainId: 1, bid, signature };
}

describe("Ingot RFQ Relay end-to-end (real SQLite D1 + BidBook + MakerGate)", () => {
  it("POST /v1/bids -> GET /v1/quote -> DELETE /v1/bids/:hash (incl. replay block & security headers)", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }, { address: MAKER_B.address }]);

    // Health check reports signingEnabled: false (P-07) + strict CSP
    const health = await handleFetch(new Request("https://relay.ingot.fi/v1/health"), h.env, h.ctx, {
      nowSec: () => NOW,
      rpcFetch,
    });
    expect(health.status).toBe(200);
    expect(health.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await health.json()).toMatchObject({ ok: true, signingEnabled: false, chainId: 1 });

    // Maker B quotes 15 bps; Maker A quotes 10 bps (better for seller)
    const pB = await signBid(MAKER_B, { discountCbp: 1500, nonce: "1" });
    const pA = await signBid(MAKER_A, { discountCbp: 1000, nonce: "1" });

    for (const payload of [pB, pA]) {
      const r = await handleFetch(
        new Request("https://relay.ingot.fi/v1/bids", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(r.status).toBe(201);
    }

    // Duplicate bid -> 409
    const dup = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(dup.status).toBe(409);

    // GET /v1/quote picks Maker A (10 bps < 15 bps) with exact payout conservation
    const qResp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580&seller=${SELLER}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qResp.status).toBe(200);
    const quote = (await qResp.json()) as Record<string, unknown>;
    expect(quote["bidHash"]).toBe(hashBid(pA.bid));
    expect(quote["simulated"]).toBe(true);
    expect(BigInt(quote["sellerPayout"] as string) + BigInt(quote["fee"] as string)).toBe(
      BigInt(quote["grossPayout"] as string),
    );
    expect(quote["call"]).toMatchObject({ to: TEST_RFQ });

    // Liquid stETH 1-TX variant returns requestAndFillStETH calldata routed to LidoWithdrawalAdapter
    const stResp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=${(25n * 10n ** 18n).toString()}&seller=${SELLER}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(stResp.status).toBe(200);
    const stQuote = (await stResp.json()) as {
      simulated: boolean;
      sellerPayout: string;
      minSellerPayout: string;
      call: { to: Address; data: Hex };
    };
    expect(stQuote.simulated).toBe(true);
    expect(stQuote.call.to).toBe(TEST_LIDO_ADAPTER);
    const expectedMinSteth = BigInt(stQuote.sellerPayout) - 4n;
    expect(BigInt(stQuote.minSellerPayout)).toBe(expectedMinSteth);
    const decodedSteth = decodeFunctionData({ abi: LIDO_ADAPTER_ABI, data: stQuote.call.data });
    expect(decodedSteth.args[3]).toBe(expectedMinSteth);
    expect(st.lastStethSimData?.toLowerCase()).toBe(stQuote.call.data.toLowerCase());

    // DELETE /v1/bids/:hash by wrong signer -> 401
    const bidHashA = hashBid(pA.bid);
    const cancelDigest = hashCancelBidDigest(1, TEST_RFQ, bidHashA, NOW);
    const badSig = await MAKER_B.sign({ hash: cancelDigest });
    const badDel = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/bids/${bidHashA}`, {
        method: "DELETE",
        headers: { "x-signature": badSig, "x-issued-at": String(NOW) },
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(badDel.status).toBe(401);

    // DELETE by Maker A -> 200 with onchain: false notice
    const goodSig = await MAKER_A.sign({ hash: cancelDigest });
    const goodDel = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/bids/${bidHashA}`, {
        method: "DELETE",
        headers: { "x-signature": goodSig, "x-issued-at": String(NOW) },
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(goodDel.status).toBe(200);
    expect(await goodDel.json()).toMatchObject({ status: "cancelled", onchain: false });

    // Replay of same cancel signature within 60 s -> 409
    const replay = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/bids/${bidHashA}`, {
        method: "DELETE",
        headers: { "x-signature": goodSig, "x-issued-at": String(NOW) },
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(replay.status).toBe(409);

    // Next /v1/quote falls back to Maker B (15 bps)
    const q2 = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(q2.status).toBe(200);
    expect(((await q2.json()) as Record<string, unknown>)["bidHash"]).toBe(hashBid(pB.bid));
  });

  it("enforces admission (403), origin check (403), bad sig (401), dead nonce (409), unfunded (422), and live-bid cap (429)", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address, maxLiveBids: 1 }]);

    // Disallowed browser Origin -> 403
    const pA = await signBid(MAKER_A, { nonce: "1" });
    const badOrigin = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(badOrigin.status).toBe(403);

    // Unadmitted maker B -> 403
    const pB = await signBid(MAKER_B, { nonce: "1" });
    const unadm = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pB),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(unadm.status).toBe(403);

    // Tampered discountCbp -> 401 invalid signature
    const tampered = { ...pA, bid: { ...pA.bid, discountCbp: 999 } };
    const badSig = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(tampered),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(badSig.status).toBe(401);

    // Cancelled nonce -> 409
    st.cancelledNonces.add("1");
    const deadNonce = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(deadNonce.status).toBe(409);
    st.cancelledNonces.clear();

    // Unfunded -> 422
    st.balance = 0n;
    const unfunded = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(unfunded.status).toBe(422);
    st.balance = 1000n * 10n ** 18n;

    // 1st bid succeeds, 2nd exceeds maxLiveBids=1 -> 429
    const first = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(first.status).toBe(201);

    const pA2 = await signBid(MAKER_A, { nonce: "2" });
    const capped = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA2),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(capped.status).toBe(429);
  });

  it("auto-pauses a maker whose bids repeatedly fail simulation and purges their live book entries", async () => {
    const h = createTestHarness(); // FAIL_SCORE_PAUSE_THRESHOLD = 3
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }, { address: MAKER_B.address }]);

    const pA = await signBid(MAKER_A, { discountCbp: 800, nonce: "1" });
    const pB = await signBid(MAKER_B, { discountCbp: 1200, nonce: "1" });
    for (const p of [pA, pB]) {
      const r = await handleFetch(
        new Request("https://relay.ingot.fi/v1/bids", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(p),
        }),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(r.status).toBe(201);
    }

    // Maker A fails fill simulation (maker fault: InsufficientDelivery); quote falls through to Maker B
    st.failFillForMaker.add(MAKER_A.address);
    for (let i = 0; i < 3; i++) {
      const qr = await handleFetch(
        new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(qr.status).toBe(200);
      expect(((await qr.json()) as Record<string, unknown>)["bidHash"]).toBe(hashBid(pB.bid));
      await h.flushWaitUntil();
    }

    // Maker A should now be paused in D1 + KV and purged from BidBook
    const row = h.d1Raw
      .prepare("SELECT status, fail_score FROM makers WHERE address = ?")
      .get(MAKER_A.address) as { status: string; fail_score: number };
    expect(row.status).toBe("paused");
    expect(row.fail_score).toBe(3);

    const pANew = await signBid(MAKER_A, { nonce: "2" });
    const rejected = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pANew),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(rejected.status).toBe(403);
  });

  it("GET /v1/queues serves fresh (<=12s), stale:true on outage (<=5m), then 503 with Retry-After", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, []);

    let clock = NOW;
    const r1 = await handleFetch(new Request("https://relay.ingot.fi/v1/queues"), h.env, h.ctx, {
      nowSec: () => clock,
      rpcFetch,
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({
      stale: false,
      blockNumber: BLOCK,
      ethUsd: "1438.89",
      aave: { wethSupplyAprBps: 157, usdcSupplyAprBps: 322 },
    });

    // RPC goes down after 20s -> serves stale: true
    st.down = true;
    clock = NOW + 20;
    const r2 = await handleFetch(new Request("https://relay.ingot.fi/v1/queues"), h.env, h.ctx, {
      nowSec: () => clock,
      rpcFetch,
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ stale: true, ageSec: 20 });

    // Past 5 min (301s) -> 503 with Retry-After, never fabricated numbers
    clock = NOW + 301;
    const r3 = await handleFetch(new Request("https://relay.ingot.fi/v1/queues"), h.env, h.ctx, {
      nowSec: () => clock,
      rpcFetch,
    });
    expect(r3.status).toBe(503);
    expect(r3.headers.get("retry-after")).toBe("15");
  });

  it("cron indexer processes BidFilled + reorg restoration + MinNonceUpdated + N-14 oracle pause, and feeds /v1/makers/:addr/tickets", async () => {
    const h = createTestHarness();
    h.kvStore.set("bench:last_run:1", String(NOW));
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);
    const cfg = parseEnvConfig(h.env);
    const rpc = new RpcQuorumClient(
      ["https://r1.example", "https://r2.example"],
      2,
      rpcFetch,
    );

    // Submit a 100 ETH single-fill bid (nonce 5)
    const pA = await signBid(MAKER_A, {
      nonce: "5",
      minFaceValue: (100n * 10n ** 18n).toString(),
      maxFaceValue: (100n * 10n ** 18n).toString(),
      maxTotalFace: (100n * 10n ** 18n).toString(),
    });
    const bidHash = hashBid(pA.bid);
    const sub = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(sub.status).toBe(201);

    // Tick 1: bootstrap cursor at safeHead (BLOCK - 2)
    await runScheduledSync(h.env, cfg, rpc, NOW);

    // Advance chain +1 block so BLOCK - 1 enters finality, emitting BidFilled for 100 ETH
    const fillBlock = BLOCK - 1;
    st.block = BLOCK + 1;
    st.logs = [
      {
        address: TEST_RFQ,
        blockHash: st.blockHashes[fillBlock],
        blockNumber: toHex(fillBlock),
        logIndex: "0x0",
        removed: false,
        transactionHash: `0x${"f1".repeat(32)}`,
        topics: [
          TOPIC_BID_FILLED,
          bidHash,
          `0x000000000000000000000000${MAKER_A.address.slice(2).toLowerCase()}`,
          `0x000000000000000000000000${SELLER.slice(2).toLowerCase()}`,
        ],
        data: encodeAbiParameters(
          [
            { type: "address" },
            { type: "address" },
            { type: "uint256" },
            { type: "address" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
          ],
          [
            SELLER,
            TEST_LIDO_ADAPTER,
            143580n,
            TEST_WETH,
            100n * 10n ** 18n,
            999n * 10n ** 17n,
            9988n * 10n ** 16n,
            2n * 10n ** 16n,
          ],
        ),
      },
    ];
    const s2 = await runScheduledSync(h.env, cfg, rpc, NOW + 10);
    expect(s2.fillsProcessed).toBe(1);

    // Bid is marked filled & pruned from BidBook
    const bidStatus = h.d1Raw
      .prepare("SELECT status, filled_face FROM bids WHERE bid_hash = ?")
      .get(bidHash) as { status: string; filled_face: string };
    expect(bidStatus.status).toBe("filled");

    // Auto-claimer feed sees the claimable ticket when finalized on chain
    st.claim.isClaimable = true;
    const tResp = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/makers/${MAKER_A.address}/tickets?status=claimable`),
      h.env,
      h.ctx,
      { nowSec: () => NOW + 12, rpcFetch },
    );
    expect(tResp.status).toBe(200);
    const tJson = (await tResp.json()) as { tickets: Array<{ ticketId: string }> };
    expect(tJson.tickets.map((t) => t.ticketId)).toEqual(["143580"]);
    st.claim.isClaimable = false;

    // Simulate reorg at `fillBlock`: block hash changes and fill disappears -> bid restored to live!
    st.blockHashes[fillBlock] = `0x${"bb".repeat(32)}`;
    st.logs = [];
    const s3 = await runScheduledSync(h.env, cfg, rpc, NOW + 20);
    expect(s3.reorgRolledBackFrom).toBe(fillBlock);
    const restored = h.d1Raw
      .prepare("SELECT status, filled_face FROM bids WHERE bid_hash = ?")
      .get(bidHash) as { status: string; filled_face: string };
    expect(restored).toEqual({ status: "live", filled_face: "0" });

    // N-14: Oracle report active pauses Lido BidBook -> /v1/quote returns 404 book_paused_oracle-report
    st.oracleSubmitting = true;
    const s4 = await runScheduledSync(h.env, cfg, rpc, NOW + 25);
    expect(s4.lidoPausedOracle).toBe(true);
    const qPaused = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
      h.env,
      h.ctx,
      { nowSec: () => NOW + 26, rpcFetch },
    );
    expect(qPaused.status).toBe(404);
    expect(await qPaused.json()).toMatchObject({
      error: { reason: "book_paused_oracle-report" },
    });
    st.oracleSubmitting = false;

    // MinNonceUpdated(MAKER_A, 10) prunes nonce 5
    st.block = BLOCK + 2;
    st.logs = [
      {
        address: TEST_RFQ,
        blockHash: st.blockHashes[BLOCK],
        blockNumber: toHex(BLOCK),
        logIndex: "0x0",
        removed: false,
        transactionHash: `0x${"f2".repeat(32)}`,
        topics: [
          TOPIC_MIN_NONCE_UPDATED,
          `0x000000000000000000000000${MAKER_A.address.slice(2).toLowerCase()}`,
        ],
        data: encodeAbiParameters([{ type: "uint256" }], [10n]),
      },
    ];
    await runScheduledSync(h.env, cfg, rpc, NOW + 30);
    const book = h.env.BID_BOOK.getByName(bidBookKey(1, TEST_LIDO_ADAPTER, TEST_WETH));
    expect((await book.getStatus()).liveCount).toBe(0);
  });

  it("hydrates BidBook from D1 on cold start and protects admin endpoints (503 unset, 401 bad, 200 valid)", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);

    const pA = await signBid(MAKER_A, { nonce: "42", discountCbp: 900 });
    const sub = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(sub.status).toBe(201);

    // Simulate Durable Object eviction (empty SQLite instance) -> must hydrate from D1
    h.bidBooks.clear();
    const qResp = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qResp.status).toBe(200);
    expect(((await qResp.json()) as Record<string, unknown>)["bidHash"]).toBe(hashBid(pA.bid));

    // Admin endpoint rejects invalid Bearer token with 401
    const unauth = await handleFetch(
      new Request("https://relay.ingot.fi/v1/admin/makers", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
        body: JSON.stringify({ address: MAKER_A.address, status: "revoked" }),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(unauth.status).toBe(401);

    // Valid Bearer token revokes Maker A and immediately purges live bids
    const revoke = await handleFetch(
      new Request("https://relay.ingot.fi/v1/admin/makers", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
        },
        body: JSON.stringify({ address: MAKER_A.address, status: "revoked" }),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(revoke.status).toBe(200);
    const qAfter = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qAfter.status).toBe(404);

    // Admin endpoint fails closed (503) when ADMIN_TOKEN secret is absent
    const hNoAdmin = createTestHarness({ ADMIN_TOKEN: "" });
    const disabled = await handleFetch(
      new Request("https://relay.ingot.fi/v1/admin/pause", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      hNoAdmin.env,
      hNoAdmin.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(disabled.status).toBe(503);
  });

  it("supports Maple ?shares= 1-TX liquid exit with safety fail-closed rules and 422 on non-Maple adapters", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);

    const adapters: AdapterConfig[] = [
      {
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        kind: "lido",
        symbol: "WETH",
        decimals: 18,
        enabled: true,
      },
      {
        adapter: TEST_MAPLE_ADAPTER,
        payoutToken: TEST_USDC,
        kind: "maple",
        symbol: "USDC",
        decimals: 6,
        enabled: true,
      },
    ];
    h.kvStore.set(kvAdaptersKey(1), JSON.stringify(adapters));

    const wrongKind = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&shares=100000000`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(wrongKind.status).toBe(422);
    expect(await wrongKind.json()).toMatchObject({ error: { code: "unsupported_liquid_exit" } });

    const pMaple = await signBid(MAKER_A, {
      adapter: TEST_MAPLE_ADAPTER,
      payoutToken: TEST_USDC,
      discountCbp: 2000,
      maxQueuePos: "80",
      minFaceValue: "1000000",
      maxFaceValue: "500000000",
      maxTotalFace: "500000000",
      nonce: "11",
      requireSafe: true,
    });
    const sub = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pMaple),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(sub.status).toBe(201);

    const shares = 100_000_000n;
    const qResp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}&seller=${SELLER}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qResp.status).toBe(200);
    const quote = (await qResp.json()) as {
      bidHash: Hex;
      faceValue: string;
      grossPayout: string;
      fee: string;
      sellerPayout: string;
      minSellerPayout: string;
      call: { to: Address; data: Hex };
      simulated: boolean;
    };
    expect(quote.bidHash).toBe(hashBid(pMaple.bid));
    expect(quote.faceValue).toBe("118000000");
    expect(quote.minSellerPayout).toBe(quote.sellerPayout);
    expect(quote.call.to).toBe(TEST_MAPLE_ADAPTER);
    expect(quote.call.data).toBe(
      encodeRequestAndFillMaple(shares, pMaple.bid, pMaple.signature, BigInt(quote.sellerPayout)),
    );
    expect(quote.simulated).toBe(true);
    expect(st.lastMapleSimData?.toLowerCase()).toBe(quote.call.data.toLowerCase());

    // Queue position = lastRequestId + 1; pushing lastRequestId to 80 exceeds maxQueuePos=80
    st.maple.lastRequestId = 80n;
    const qTooFar = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qTooFar.status).toBe(404);
    expect(await qTooFar.json()).toMatchObject({ error: { reason: "queue_position_too_far" } });
    st.maple.lastRequestId = 79n;

    // protocolPaused revert fails closed -> unsafe_queue_state
    st.maple.protocolPaused = "revert";
    const qProtoRev = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qProtoRev.status).toBe(404);
    expect(await qProtoRev.json()).toMatchObject({ error: { reason: "unsafe_queue_state" } });
    st.maple.protocolPaused = false;

    // isFunctionPaused returning true fails closed; reverting stays safe
    st.maple.functionPaused = true;
    const qFnPaused = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qFnPaused.status).toBe(404);
    expect(await qFnPaused.json()).toMatchObject({ error: { reason: "unsafe_queue_state" } });

    st.maple.functionPaused = "revert";
    const qFnRev = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qFnRev.status).toBe(200);
    expect(((await qFnRev.json()) as { simulated: boolean }).simulated).toBe(false);

    // Zero face value returns 404 no_fillable_quote
    st.maple.exitAssets = 0n;
    const qZero = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qZero.status).toBe(404);
    expect(await qZero.json()).toMatchObject({ error: { code: "no_fillable_quote" } });

    // globals == zeroAddress skips globals checks cleanly
    st.maple.exitAssets = 125_000_000n;
    st.maple.globals = zeroAddress;
    const qSpotMin = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qSpotMin.status).toBe(200);
    expect(((await qSpotMin.json()) as { faceValue: string }).faceValue).toBe("120000000");

    // Partial-fill sync also runs in ?shares= mode
    const mapleBidHash = hashBid(pMaple.bid);
    st.filledByHash.set(mapleBidHash, 400_000_000n);
    const qMaplePartial = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_MAPLE_ADAPTER}&shares=${shares}`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qMaplePartial.status).toBe(404);
    expect(await qMaplePartial.json()).toMatchObject({ error: { reason: "budget_exceeded" } });
    await h.flushWaitUntil();
    const mapleBook = h.env.BID_BOOK.getByName(bidBookKey(1, TEST_MAPLE_ADAPTER, TEST_USDC));
    const mapleAfter = await mapleBook.onFill(mapleBidHash, "400000000", BLOCK);
    expect(mapleAfter.newFilledFace).toBe("400000000");
  });

  it("rolls back intermediate-block fills on multi-block batch reorgs and pauses on zero-extra-data or pre-submit Lido oracle", async () => {
    const h = createTestHarness();
    h.kvStore.set("bench:last_run:1", String(NOW));
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);
    const cfg = parseEnvConfig(h.env);
    const rpc = new RpcQuorumClient(
      ["https://r1.example", "https://r2.example"],
      2,
      rpcFetch,
    );

    const makeFillLog = (bidHash: Hex, blockNum: number, txByte: string) => ({
      address: TEST_RFQ,
      blockHash: st.blockHashes[blockNum],
      blockNumber: toHex(blockNum),
      logIndex: "0x0",
      removed: false,
      transactionHash: `0x${txByte.repeat(32)}`,
      topics: [
        TOPIC_BID_FILLED,
        bidHash,
        `0x000000000000000000000000${MAKER_A.address.slice(2).toLowerCase()}`,
        `0x000000000000000000000000${SELLER.slice(2).toLowerCase()}`,
      ],
      data: encodeAbiParameters(
        [
          { type: "address" },
          { type: "address" },
          { type: "uint256" },
          { type: "address" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "uint256" },
        ],
        [
          SELLER,
          TEST_LIDO_ADAPTER,
          143581n,
          TEST_WETH,
          100n * 10n ** 18n,
          999n * 10n ** 17n,
          9988n * 10n ** 16n,
          2n * 10n ** 16n,
        ],
      ),
    });

    for (let b = BLOCK - 2; b <= BLOCK + 6; b++) {
      st.blockHashes[b] = `0x${(b - (BLOCK - 10)).toString(16).padStart(2, "0").repeat(32)}` as Hex;
    }

    const pA = await signBid(MAKER_A, {
      nonce: "7",
      minFaceValue: (100n * 10n ** 18n).toString(),
      maxFaceValue: (100n * 10n ** 18n).toString(),
      maxTotalFace: (100n * 10n ** 18n).toString(),
    });
    const bidHash = hashBid(pA.bid);
    const sub = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(sub.status).toBe(201);

    // Bootstrap cursor at BLOCK - 2
    await runScheduledSync(h.env, cfg, rpc, NOW);

    // Advance 5 blocks in a single tick with BidFilled in intermediate block BLOCK + 1
    const midFillBlock = BLOCK + 1;
    st.block = BLOCK + 5; // safeHead = BLOCK + 3
    st.logs = [makeFillLog(bidHash, midFillBlock, "c1")];
    const batchSync = await runScheduledSync(h.env, cfg, rpc, NOW + 10);
    expect(batchSync.fillsProcessed).toBe(1);

    const persisted = h.d1Raw
      .prepare("SELECT block_number FROM indexed_blocks WHERE chain_id = 1 ORDER BY block_number ASC")
      .all() as Array<{ block_number: number }>;
    expect(persisted.map((r) => r.block_number)).toEqual([
      BLOCK - 2,
      BLOCK - 1,
      BLOCK,
      BLOCK + 1,
      BLOCK + 2,
      BLOCK + 3,
    ]);

    // Reorg BLOCK + 1 .. BLOCK + 3; fill in intermediate block BLOCK + 1 must be deleted
    st.blockHashes[BLOCK + 1] = `0x${"d1".repeat(32)}`;
    st.blockHashes[BLOCK + 2] = `0x${"d2".repeat(32)}`;
    st.blockHashes[BLOCK + 3] = `0x${"d3".repeat(32)}`;
    st.logs = [];
    const reorgSync = await runScheduledSync(h.env, cfg, rpc, NOW + 20);
    expect(reorgSync.reorgRolledBackFrom).toBe(BLOCK + 1);

    const remainingFills = h.d1Raw.prepare("SELECT COUNT(*) AS c FROM fills").get() as { c: number };
    expect(remainingFills.c).toBe(0);
    expect(
      h.d1Raw.prepare("SELECT status, filled_face FROM bids WHERE bid_hash = ?").get(bidHash),
    ).toEqual({ status: "live", filled_face: "0" });

    // Sparse indexed_blocks gap rollback: delete intermediate headers so only BLOCK and BLOCK + 3 exist
    st.logs = [makeFillLog(bidHash, BLOCK + 1, "c2")];
    h.d1Raw
      .prepare("UPDATE cursor SET last_block = ?, last_block_hash = ? WHERE chain_id = 1")
      .run(BLOCK, st.blockHashes[BLOCK]!);
    await runScheduledSync(h.env, cfg, rpc, NOW + 25);
    h.d1Raw
      .prepare("DELETE FROM indexed_blocks WHERE chain_id = 1 AND block_number IN (?, ?)")
      .run(BLOCK + 1, BLOCK + 2);
    st.blockHashes[BLOCK + 3] = `0x${"e3".repeat(32)}`;
    st.logs = [];
    const sparseReorg = await runScheduledSync(h.env, cfg, rpc, NOW + 30);
    expect(sparseReorg.reorgRolledBackFrom).toBe(BLOCK + 1);
    expect((h.d1Raw.prepare("SELECT COUNT(*) AS c FROM fills").get() as { c: number }).c).toBe(0);

    // Zero-extra-data Lido oracle report pauses book
    st.oracleState = {
      deadlineTime: BigInt(NOW + 600),
      mainDataHash: `0x${"22".repeat(32)}`,
      mainDataSubmitted: true,
      extraDataSubmitted: false,
      extraDataItemsCount: 0n,
    };
    expect((await runScheduledSync(h.env, cfg, rpc, NOW + 35)).lidoPausedOracle).toBe(true);

    // Consensus-to-submission window (non-zero mainDataHash, mainDataSubmitted=false) pauses book
    st.oracleState = {
      deadlineTime: BigInt(NOW + 600),
      mainDataHash: `0x${"33".repeat(32)}`,
      mainDataSubmitted: false,
      extraDataSubmitted: false,
      extraDataItemsCount: 0n,
    };
    expect((await runScheduledSync(h.env, cfg, rpc, NOW + 40)).lidoPausedOracle).toBe(true);

    // Completed report clears pause
    st.oracleState = {
      deadlineTime: BigInt(NOW + 600),
      mainDataHash: `0x${"33".repeat(32)}`,
      mainDataSubmitted: true,
      extraDataSubmitted: true,
      extraDataItemsCount: 0n,
    };
    expect((await runScheduledSync(h.env, cfg, rpc, NOW + 45)).lidoPausedOracle).toBe(false);

    // Large catch-up gap is bounded to 50 blocks per tick (toBlock - fromBlock <= 49)
    const prevBlock = st.block - 2;
    st.block = prevBlock + 122;
    const catchup = await runScheduledSync(h.env, cfg, rpc, NOW + 105);
    expect(catchup.fromBlock).toBe(prevBlock + 1);
    expect(catchup.toBlock).toBe(prevBlock + 50);
  });

  it("caps /v1/makers/:address/tickets with ?limit=, persists claimed=1, and serves persisted claimed rows with zero RPC calls", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);

    const ins = h.d1Raw.prepare(
      `INSERT INTO fills (
         tx_hash, log_index, block_number, block_hash, bid_hash, maker, recipient,
         seller, payout_recipient, adapter, ticket_id, payout_token,
         face, gross, seller_payout, fee, claimed
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 12; i++) {
      const hexByte = i.toString(16).padStart(2, "0");
      ins.run(
        `0x${hexByte.repeat(32)}`,
        0,
        BLOCK - 20 + i,
        `0x${"aa".repeat(32)}`,
        `0x${"bb".repeat(32)}`,
        MAKER_A.address,
        MAKER_A.address,
        SELLER,
        SELLER,
        TEST_LIDO_ADAPTER,
        String(1000 + i),
        TEST_WETH,
        "1000",
        "990",
        "988",
        "2",
        0,
      );
    }

    for (const qs of [
      "limit=0",
      "limit=16",
      "limit=-1",
      "limit=01",
      "limit=abc",
      "limit=2&limit=3",
      "foo=bar",
    ]) {
      const bad = await handleFetch(
        new Request(`https://relay.ingot.fi/v1/makers/${MAKER_A.address}/tickets?${qs}`),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(bad.status).toBe(400);
    }

    // Default limit is 10
    const defResp = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/makers/${MAKER_A.address}/tickets?status=all`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(defResp.status).toBe(200);
    expect(((await defResp.json()) as { tickets: unknown[] }).tickets.length).toBe(10);

    // Mark newest ticket (1012) as claimed on chain -> persisted to D1 claimed=1 via waitUntil
    st.claimByTicketId.set("1012", { isClaimed: true, isClaimable: false });
    st.claimByTicketId.set("1011", { isClaimed: false, isClaimable: true });
    st.getClaimInfoCalls = [];

    const liveResp = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/makers/${MAKER_A.address}/tickets?status=claimed&limit=2`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(liveResp.status).toBe(200);
    const liveJson = (await liveResp.json()) as {
      tickets: Array<{ ticketId: string; onchainStatus: string; claimInfo: unknown }>;
    };
    expect(liveJson.tickets.map((t) => t.ticketId)).toEqual(["1012"]);
    expect(liveJson.tickets[0]!.claimInfo).not.toBeNull();
    await h.flushWaitUntil();

    const dbClaimed = h.d1Raw
      .prepare("SELECT claimed FROM fills WHERE ticket_id = '1012'")
      .get() as { claimed: number };
    expect(dbClaimed.claimed).toBe(1);

    // Next query serves ticket 1012 directly from D1 with zero getClaimInfo RPC calls for 1012
    st.getClaimInfoCalls = [];
    const cachedResp = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/makers/${MAKER_A.address}/tickets?status=all&limit=2`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(cachedResp.status).toBe(200);
    const cachedJson = (await cachedResp.json()) as {
      tickets: Array<{ ticketId: string; onchainStatus: string; claimInfo: unknown }>;
    };
    expect(cachedJson.tickets).toEqual([
      expect.objectContaining({ ticketId: "1012", onchainStatus: "claimed", claimInfo: null }),
      expect.objectContaining({ ticketId: "1011", onchainStatus: "claimable" }),
    ]);
    expect(st.getClaimInfoCalls.includes("1012")).toBe(false);
    expect(st.getClaimInfoCalls.includes("1011")).toBe(true);
  });

  it("rejects malformed admin payloads (null, array, unknown keys, wrong optional types) with HTTP 400", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
    };

    for (const body of [
      "null",
      "[]",
      '"bad"',
      JSON.stringify({
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        action: "pause",
        unknown: true,
      }),
      JSON.stringify({
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        action: "pause",
        durationSec: "300",
      }),
      JSON.stringify({
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        action: "pause",
        reason: null,
      }),
    ]) {
      const r = await handleFetch(
        new Request("https://relay.ingot.fi/v1/admin/pause", { method: "POST", headers, body }),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "invalid_schema" } });
    }

    for (const body of [
      "null",
      "[]",
      JSON.stringify({ address: MAKER_A.address, status: "active", extra: 1 }),
      JSON.stringify({ address: MAKER_A.address, status: "active", label: 42 }),
      JSON.stringify({ address: MAKER_A.address, status: "active", maxLiveBids: "200" }),
    ]) {
      const r = await handleFetch(
        new Request("https://relay.ingot.fi/v1/admin/makers", { method: "POST", headers, body }),
        h.env,
        h.ctx,
        { nowSec: () => NOW, rpcFetch },
      );
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "invalid_schema" } });
    }
  });

  it("monotonically syncs partial fills on /v1/quote without double-counting cron onFill or breaking same-block/reorg math", async () => {
    const h = createTestHarness();
    const st = defaultState();
    const rpcFetch = makeRpcFetch(st);
    seedAdaptersAndMakers(h, [{ address: MAKER_A.address }]);

    const pA = await signBid(MAKER_A, {
      nonce: "9",
      minFaceValue: (10n * 10n ** 18n).toString(),
      maxFaceValue: (200n * 10n ** 18n).toString(),
      maxTotalFace: (300n * 10n ** 18n).toString(),
    });
    const bidHash = hashBid(pA.bid);
    const sub = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pA),
      }),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(sub.status).toBe(201);

    // On-chain filledFaceValue moved to 150 ETH at BLOCK; ticket is 100 ETH -> quote succeeds and syncs 150 ETH
    const fill150 = 150n * 10n ** 18n;
    st.filledByHash.set(bidHash, fill150);
    const q1 = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(q1.status).toBe(200);
    await h.flushWaitUntil();

    const book = h.env.BID_BOOK.getByName(bidBookKey(1, TEST_LIDO_ADAPTER, TEST_WETH));

    // Stale lower setFilledFace never decreases filled_face
    const dec = await book.setFilledFace(bidHash, (100n * 10n ** 18n).toString(), BLOCK - 1);
    expect(dec.updated).toBe(false);
    expect(dec.filledFace).toBe(fill150.toString());

    // Cron onFill at <= BLOCK must NOT double-count
    const sameBlk = await book.onFill(bidHash, fill150.toString(), BLOCK);
    expect(sameBlk.exhausted).toBe(false);
    expect(sameBlk.newFilledFace).toBe(fill150.toString());

    // Two distinct fills in a strictly newer block BLOCK + 1 both accumulate accurately
    const f2 = await book.onFill(bidHash, (40n * 10n ** 18n).toString(), BLOCK + 1);
    expect(f2.newFilledFace).toBe((190n * 10n ** 18n).toString());
    const f3 = await book.onFill(bidHash, (60n * 10n ** 18n).toString(), BLOCK + 1);
    expect(f3.newFilledFace).toBe((250n * 10n ** 18n).toString());

    // Remaining budget is 50 ETH, so a 100 ETH ticket now gets rejected directly in BidBook.match
    const mRes = await book.match(
      {
        claim: {
          owner: SELLER,
          payoutToken: TEST_WETH,
          faceValue: (100n * 10n ** 18n).toString(),
          queuePosition: "144000",
          isSafe: true,
          isClaimable: false,
          isClaimed: false,
        },
        ticketId: "143580",
        limit: 3,
        nowSec: NOW,
      },
      { chainId: 1, adapter: TEST_LIDO_ADAPTER, payoutToken: TEST_WETH },
    );
    expect(mRes.candidates.length).toBe(0);
    expect(mRes.bestRejectionReason).toBe("budget_exceeded");

    // Exhausting via stETH /v1/quote prunes the bid from live book
    st.filledByHash.set(bidHash, 300n * 10n ** 18n);
    const qSteth = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=${(25n * 10n ** 18n).toString()}`,
      ),
      h.env,
      h.ctx,
      { nowSec: () => NOW, rpcFetch },
    );
    expect(qSteth.status).toBe(404);
    await h.flushWaitUntil();
    expect((await book.getStatus()).liveCount).toBe(0);

    // Restoring after reorg resets last_sync_block so a new fill at BLOCK is accepted
    await book.restoreBid(
      {
        bidHash,
        chainId: 1,
        bid: pA.bid,
        signature: pA.signature,
        filledFace: "0",
        status: "live",
        receivedAt: NOW,
        updatedAt: NOW,
      },
      NOW,
    );
    const postReorg = await book.onFill(bidHash, (50n * 10n ** 18n).toString(), BLOCK);
    expect(postReorg.newFilledFace).toBe((50n * 10n ** 18n).toString());
  });

  it("GET /.well-known/security.txt returns RFC 9116 text with security headers", async () => {
    const h = createTestHarness();
    const res = await handleFetch(
      new Request("https://relay.ingot.fi/.well-known/security.txt"),
      h.env,
      h.ctx,
      { nowSec: () => NOW },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await res.text();
    expect(body).toContain("Contact: mailto:security@ingot.fi");
    expect(body).toContain("Expires: 2027-12-08T00:00:00.000Z");
    expect(body).toContain("Preferred-Languages: en");
    expect(body).toContain("Canonical: https://relay.ingot.fi/.well-known/security.txt");
    expect(body).toContain("Policy: https://github.com/ingot-fi/ingot/blob/main/SECURITY.md");
  });
});
