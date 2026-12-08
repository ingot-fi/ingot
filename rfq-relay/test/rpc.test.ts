import { describe, expect, it } from "vitest";
import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, getAddress, toHex, zeroHash } from "viem";
import { AAVE_POOL_ABI, EIP1271_GAS, ERC20_ABI, MULTICALL3_ABI, MULTICALL3_ADDRESS, QUEUE_RFQ_ABI } from "../src/crypto.js";
import { parseRpcUrls, RpcQuorumClient, RpcQuorumError, type FetchLike } from "../src/rpc.js";
import type { Hex, QueueBidInput } from "../src/types.js";
import { TEST_AAVE_POOL, TEST_LIDO_ADAPTER, TEST_RFQ, TEST_WETH } from "./mocks/env.js";

const VAULT = getAddress("0xaa0000000000000000000000000000000000aa01");
const AWETH = "0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8" as const;

function jsonRpcOk(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function jsonRpcRevert(data: Hex): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("RpcQuorumClient: 2-of-3 quorum, N-05 gas cap, N-06 from=QueueRFQ", () => {
  it("parses only https:// URLs (plus localhost http:// for dev)", () => {
    expect(
      parseRpcUrls("https://a.example, http://evil.example, http://127.0.0.1:8545, ftp://x.example"),
    ).toEqual(["https://a.example/", "http://127.0.0.1:8545/"]);
  });

  it("fails closed if configured providers < quorum", () => {
    expect(() => new RpcQuorumClient(["https://a.example"], 2)).toThrow(RpcQuorumError);
  });

  it("pins quorum block to highest block reached by >= 2 of 3 providers", async () => {
    const blocks: Record<string, string> = {
      "https://r1.example": "0x100",
      "https://r2.example": "0x102",
      "https://r3.example": "0x101",
    };
    const fn: FetchLike = async (input) => jsonRpcOk(blocks[String(input)]);
    const client = new RpcQuorumClient(Object.keys(blocks), 2, fn);
    expect(await client.getQuorumBlockNumber()).toBe(0x101);
  });

  it("tolerates 1 dishonest provider when 2 of 3 agree, and throws 503 error on 3-way split", async () => {
    const twoAgree: FetchLike = async (input) => {
      const u = String(input);
      return jsonRpcOk(u.includes("r3") ? "0xdead" : "0x1234");
    };
    const c1 = new RpcQuorumClient(["https://r1.example", "https://r2.example", "https://r3.example"], 2, twoAgree);
    expect(await c1.ethCall({ to: TEST_RFQ, data: "0x12345678" }, 100)).toEqual({
      ok: true,
      data: "0x1234",
    });

    const threeSplit: FetchLike = async (input) => {
      const u = String(input);
      if (u.includes("r1")) return jsonRpcOk("0x01");
      if (u.includes("r2")) return jsonRpcOk("0x02");
      return jsonRpcOk("0x03");
    };
    const c2 = new RpcQuorumClient(["https://r1.example", "https://r2.example", "https://r3.example"], 2, threeSplit);
    await expect(c2.ethCall({ to: TEST_RFQ, data: "0x12345678" }, 100)).rejects.toThrow(RpcQuorumError);
  });

  it("calls EIP-1271 isValidSignature with from=QueueRFQ (N-06) and gas=200_000 (N-05)", async () => {
    const seen: Array<{ from?: string; gas?: string; to?: string }> = [];
    const fn: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      if (body.method === "eth_getCode") return jsonRpcOk("0x60806040");
      if (body.method === "eth_call") {
        seen.push(body.params[0] as { from?: string; gas?: string; to?: string });
        return jsonRpcOk(`0x1626ba7e${"0".repeat(56)}`);
      }
      throw new Error(`unexpected ${body.method}`);
    };
    const client = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, fn);
    const ok = await client.verifyMakerSignature(
      VAULT,
      `0x${"aa".repeat(32)}`,
      `0x${"bb".repeat(65)}`,
      TEST_RFQ,
      26_583_000,
    );
    expect(ok).toBe(true);
    expect(seen.length).toBe(2);
    for (const c of seen) {
      expect(c.to).toBe(VAULT);
      expect(c.from).toBe(TEST_RFQ);
      expect(BigInt(c.gas ?? "0x0")).toBe(EIP1271_GAS);
    }
  });

  it("accepts AaveV3MakerVault TicketNotReceived probe when aToken covers grossPayout, rejects VaultPaused", async () => {
    const bid: QueueBidInput = {
      maker: VAULT,
      recipient: VAULT,
      adapter: TEST_LIDO_ADAPTER,
      payoutToken: TEST_WETH,
      discountCbp: 1000,
      maxQueuePos: "145000",
      minFaceValue: (10n * 10n ** 18n).toString(),
      maxFaceValue: (100n * 10n ** 18n).toString(),
      maxTotalFace: (200n * 10n ** 18n).toString(),
      deadline: 1_796_700_120,
      nonce: "1",
      requireSafe: true,
      allowClaimable: false,
      useCallback: true,
    };

    const ticketNotRec = encodeErrorResult({ abi: QUEUE_RFQ_ABI, errorName: "TicketNotReceived" });
    const vaultPaused = encodeErrorResult({ abi: QUEUE_RFQ_ABI, errorName: "VaultPaused" });

    const okFetch: FetchLike = async (_in, init) => {
      const { params } = JSON.parse(String(init?.body)) as { params: [{ to: string }] };
      const to = params[0].to.toLowerCase();
      if (to === VAULT.toLowerCase()) return jsonRpcRevert(ticketNotRec);
      if (to === TEST_WETH.toLowerCase()) {
        return jsonRpcOk(encodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", result: 0n }));
      }
      if (to === TEST_AAVE_POOL.toLowerCase()) {
        return jsonRpcOk(
          encodeFunctionResult({
            abi: AAVE_POOL_ABI,
            functionName: "getReserveData",
            result: [0n, 0n, 0n, 0n, 0n, 0n, 0, 0, AWETH, AWETH, AWETH, AWETH, 0n, 0n, 0n],
          }),
        );
      }
      if (to === AWETH.toLowerCase()) {
        return jsonRpcOk(
          encodeFunctionResult({
            abi: ERC20_ABI,
            functionName: "balanceOf",
            result: 50n * 10n ** 18n,
          }),
        );
      }
      throw new Error(`unexpected to=${to}`);
    };
    const cOk = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, okFetch);
    expect(await cOk.checkBidFunding(bid, TEST_RFQ, TEST_AAVE_POOL, 200n, 100)).toEqual({ ok: true });

    const pausedFetch: FetchLike = async () => jsonRpcRevert(vaultPaused);
    const cPaused = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, pausedFetch);
    expect(await cPaused.checkBidFunding(bid, TEST_RFQ, TEST_AAVE_POOL, 200n, 100)).toEqual({
      ok: false,
      reason: "callback_VaultPaused",
    });

    // Adapters whose queue reverts on unminted ticket 0 (e.g. Lido InvalidRequestId(0) or mock UNKNOWN_ID)
    // bubble identical revert bytes after OnlyQueueRFQ, VaultPaused, and AdapterNotAllowed pass.
    const unknownIdRevert =
      "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000a554e4b4e4f574e5f494400000000000000000000000000000000000000000000" as Hex;
    const bubbledFetch: FetchLike = async (_in, init) => {
      const { params } = JSON.parse(String(init?.body)) as { params: [{ to: string }] };
      const to = params[0].to.toLowerCase();
      if (to === VAULT.toLowerCase()) return jsonRpcRevert(unknownIdRevert);
      if (to === TEST_LIDO_ADAPTER.toLowerCase()) return jsonRpcRevert(unknownIdRevert);
      if (to === TEST_WETH.toLowerCase()) {
        return jsonRpcOk(encodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", result: 0n }));
      }
      if (to === TEST_AAVE_POOL.toLowerCase()) {
        return jsonRpcOk(
          encodeFunctionResult({
            abi: AAVE_POOL_ABI,
            functionName: "getReserveData",
            result: [0n, 0n, 0n, 0n, 0n, 0n, 0, 0, AWETH, AWETH, AWETH, AWETH, 0n, 0n, 0n],
          }),
        );
      }
      if (to === AWETH.toLowerCase()) {
        return jsonRpcOk(
          encodeFunctionResult({
            abi: ERC20_ABI,
            functionName: "balanceOf",
            result: 50n * 10n ** 18n,
          }),
        );
      }
      throw new Error(`unexpected to=${to}`);
    };
    const cBubbled = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, bubbledFetch);
    expect(await cBubbled.checkBidFunding(bid, TEST_RFQ, TEST_AAVE_POOL, 200n, 100)).toEqual({ ok: true });

    // Mismatched revert bytes between vault and adapter.getClaimInfo(0) must still fail closed.
    const mismatchFetch: FetchLike = async (_in, init) => {
      const { params } = JSON.parse(String(init?.body)) as { params: [{ to: string }] };
      const to = params[0].to.toLowerCase();
      if (to === VAULT.toLowerCase()) return jsonRpcRevert(unknownIdRevert);
      if (to === TEST_LIDO_ADAPTER.toLowerCase()) return jsonRpcRevert("0xdeadbeef");
      throw new Error(`unexpected to=${to}`);
    };
    const cMismatch = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, mismatchFetch);
    expect(await cMismatch.checkBidFunding(bid, TEST_RFQ, TEST_AAVE_POOL, 200n, 100)).toMatchObject({
      ok: false,
    });

    const adapterNotAllowed = encodeErrorResult({ abi: QUEUE_RFQ_ABI, errorName: "AdapterNotAllowed" });
    const cDisallowed = new RpcQuorumClient(
      ["https://r1.example", "https://r2.example"],
      2,
      async () => jsonRpcRevert(adapterNotAllowed),
    );
    expect(await cDisallowed.checkBidFunding(bid, TEST_RFQ, TEST_AAVE_POOL, 200n, 100)).toEqual({
      ok: false,
      reason: "callback_AdapterNotAllowed",
    });
  });

  it("batches read-only eth_call via Multicall3.aggregate3 with per-call allowFailure and getBlockHashes fallback", async () => {
    const seenMethods: string[] = [];
    const revErr = encodeErrorResult({ abi: QUEUE_RFQ_ABI, errorName: "BidExpired" });
    const h99 = `0x${"99".repeat(32)}` as Hex;
    const h10 = `0x${"10".repeat(32)}` as Hex;

    const batchFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      seenMethods.push(body.method);
      if (body.method === "eth_call") {
        const tx = body.params[0] as { to: string; data: Hex };
        expect(tx.to.toLowerCase()).toBe(MULTICALL3_ADDRESS.toLowerCase());
        const dec = decodeFunctionData({ abi: MULTICALL3_ABI, data: tx.data });
        if (dec.functionName === "aggregate3") {
          const calls = dec.args[0];
          if (calls.length === 2 && calls[0]?.target.toLowerCase() === TEST_WETH.toLowerCase()) {
            return jsonRpcOk(
              encodeFunctionResult({
                abi: MULTICALL3_ABI,
                functionName: "aggregate3",
                result: [
                  { success: true, returnData: `0x${"01".repeat(32)}` },
                  { success: false, returnData: revErr },
                ],
              }),
            );
          }
          return jsonRpcOk(
            encodeFunctionResult({
              abi: MULTICALL3_ABI,
              functionName: "aggregate3",
              result: [{ success: true, returnData: h99 }],
            }),
          );
        }
        if (dec.functionName === "getBlockHash") {
          return jsonRpcOk(
            encodeFunctionResult({
              abi: MULTICALL3_ABI,
              functionName: "getBlockHash",
              result: dec.args[0] === 99n ? h99 : zeroHash,
            }),
          );
        }
      }
      if (body.method === "eth_getBlockByNumber") {
        return jsonRpcOk({ number: toHex(10), hash: h10, timestamp: toHex(1700000000) });
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = new RpcQuorumClient(["https://r1.example", "https://r2.example"], 2, batchFetch);
    const out = await client.ethCallBatch(
      [
        { to: TEST_WETH, data: "0x18160ddd" },
        { to: TEST_RFQ, data: "0x12345678" },
      ],
      300,
    );
    expect(out[0]).toEqual({ ok: true, data: `0x${"01".repeat(32)}` });
    expect(out[1]).toEqual({ ok: false, revertData: revErr.toLowerCase(), reason: "BidExpired" });
    // Exactly 1 HTTP fetch per provider (2 total), not 2 per provider (4 total)
    expect(seenMethods.filter((m) => m === "eth_call").length).toBe(2);

    // Block 99 is inside [300-255..299] (served by getBlockHash), block 10 falls back to eth_getBlockByNumber
    const hashes = await client.getBlockHashes([99, 10], 300);
    expect(hashes.get(99)).toBe(h99);
    expect(hashes.get(10)).toBe(h10);
  });
});
