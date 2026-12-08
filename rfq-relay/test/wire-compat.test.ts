import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionResult, toFunctionSelector, toHex, zeroAddress } from "viem";
import { kvAdaptersKey } from "../src/config.js";
import {
  ERC20_ABI,
  LIDO_WQ_ABI,
  MAPLE_ADAPTER_ABI,
  MAPLE_MANAGER_ABI,
  MAPLE_POOL_ABI,
  MAPLE_WM_ABI,
  MULTICALL3_ABI,
  MULTICALL3_ADDRESS,
  QUEUE_RFQ_ABI,
} from "../src/crypto.js";
import { handleFetch } from "../src/index.js";
import type { FetchLike } from "../src/rpc.js";
import type { AdapterConfig, Address, Hex } from "../src/types.js";
import { createTestHarness, TEST_LIDO_WQ, TEST_USDC, TEST_WETH } from "./mocks/env.js";
import { verifyRelayQuote, type RelayQuoteResponse } from "../../solver-sdk/src/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "deployments", "mainnet.dryrun.json"), "utf8"),
) as {
  chainId: number;
  protocolFeeCbp: number;
  core: { queueRFQ: Address; lidoAdapter: Address; etherFiAdapter: Address };
  domainSeparator: Hex;
};

// Public throwaway Anvil test key #0 (never holds real funds)
const ANVIL_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const MAKER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SELLER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
const MAPLE_ADAPTER = "0x1111111111111111111111111111111111111111" as const;
const MAPLE_POOL = "0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b" as const;
const MAPLE_MGR = "0x2222222222222222222222222222222222222222" as const;
const MAPLE_WM = "0x3333333333333333333333333333333333333333" as const;

const NOW = 1_796_720_000;
const BLOCK = 26_583_500;

function runPython(code: string): string {
  const bins = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let lastErr: unknown;
  for (const bin of bins) {
    try {
      return execFileSync(bin, ["-c", code], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function makeWireRpc(): FetchLike {
  const selMinNonce = toFunctionSelector("minValidNonce(address)");
  const selNonceCancelled = toFunctionSelector("isNonceCancelled(address,uint256)");
  const selFilled = toFunctionSelector("filledFaceValue(bytes32)");
  const selBal = toFunctionSelector("balanceOf(address)");
  const selAllow = toFunctionSelector("allowance(address,address)");
  const selLastReq = toFunctionSelector("getLastRequestId()");
  const selBunker = toFunctionSelector("isBunkerModeActive()");
  const selPaused = toFunctionSelector("isPaused()");
  const selPool = toFunctionSelector("pool()");
  const selManager = toFunctionSelector("manager()");
  const selConvAssets = toFunctionSelector("convertToAssets(uint256)");
  const selConvExit = toFunctionSelector("convertToExitAssets(uint256)");
  const selLosses = toFunctionSelector("unrealizedLosses()");
  const selActive = toFunctionSelector("active()");
  const selWm = toFunctionSelector("withdrawalManager()");
  const selGlobals = toFunctionSelector("globals()");
  const selQueue = toFunctionSelector("queue()");
  const selReqFillSteth = toFunctionSelector(
    "requestAndFillStETH(uint256,(address,address,address,address,uint32,uint256,uint256,uint256,uint256,uint256,uint256,bool,bool,bool),bytes,uint256,bytes)",
  );
  const selReqFillMaple = toFunctionSelector(
    "requestAndFill(uint256,(address,address,address,address,uint32,uint256,uint256,uint256,uint256,uint256,uint256,bool,bool,bool),bytes,uint256,bytes)",
  );

  const handler: FetchLike = async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id: number;
      method: string;
      params: unknown[];
    };
    const ok = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (req.method === "eth_blockNumber") return ok(toHex(BLOCK));
    if (req.method === "eth_getCode") return ok("0x");
    if (req.method === "eth_call") {
      const call = req.params[0] as { to: string; data: Hex };
      if (call.to.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: MULTICALL3_ABI, data: call.data });
        if (decoded.functionName === "aggregate3") {
          const results: { success: boolean; returnData: Hex }[] = [];
          for (const sub of decoded.args[0]) {
            const subResp = await handler(_url, {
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
      const sel = call.data.slice(0, 10).toLowerCase();
      if (sel === selMinNonce) {
        return ok(encodeFunctionResult({ abi: QUEUE_RFQ_ABI, functionName: "minValidNonce", result: 0n }));
      }
      if (sel === selNonceCancelled) {
        return ok(encodeFunctionResult({ abi: QUEUE_RFQ_ABI, functionName: "isNonceCancelled", result: false }));
      }
      if (sel === selFilled) {
        return ok(encodeFunctionResult({ abi: QUEUE_RFQ_ABI, functionName: "filledFaceValue", result: 0n }));
      }
      if (sel === selBal) {
        return ok(encodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", result: 10n ** 27n }));
      }
      if (sel === selAllow) {
        return ok(encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: 10n ** 27n }));
      }
      if (call.to.toLowerCase() === TEST_LIDO_WQ.toLowerCase()) {
        if (sel === selLastReq) {
          return ok(encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "getLastRequestId", result: 144_200n }));
        }
        if (sel === selBunker) {
          return ok(encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isBunkerModeActive", result: false }));
        }
        if (sel === selPaused) {
          return ok(encodeFunctionResult({ abi: LIDO_WQ_ABI, functionName: "isPaused", result: false }));
        }
      }
      if (sel === selPool) {
        return ok(encodeFunctionResult({ abi: MAPLE_ADAPTER_ABI, functionName: "pool", result: MAPLE_POOL }));
      }
      if (sel === selManager) {
        return ok(encodeFunctionResult({ abi: MAPLE_POOL_ABI, functionName: "manager", result: MAPLE_MGR }));
      }
      if (sel === selConvAssets) {
        return ok(
          encodeFunctionResult({ abi: MAPLE_POOL_ABI, functionName: "convertToAssets", result: 106_000_000_000n }),
        );
      }
      if (sel === selConvExit) {
        return ok(
          encodeFunctionResult({ abi: MAPLE_POOL_ABI, functionName: "convertToExitAssets", result: 105_000_000_000n }),
        );
      }
      if (sel === selLosses) {
        return ok(encodeFunctionResult({ abi: MAPLE_POOL_ABI, functionName: "unrealizedLosses", result: 0n }));
      }
      if (sel === selActive) {
        return ok(encodeFunctionResult({ abi: MAPLE_MANAGER_ABI, functionName: "active", result: true }));
      }
      if (sel === selWm) {
        return ok(encodeFunctionResult({ abi: MAPLE_MANAGER_ABI, functionName: "withdrawalManager", result: MAPLE_WM }));
      }
      if (sel === selGlobals) {
        return ok(encodeFunctionResult({ abi: MAPLE_MANAGER_ABI, functionName: "globals", result: zeroAddress }));
      }
      if (sel === selQueue) {
        return ok(encodeFunctionResult({ abi: MAPLE_WM_ABI, functionName: "queue", result: [1n, 20_500n] }));
      }
      if (sel === selReqFillSteth || sel === selReqFillMaple) {
        return ok(`0x${"00".repeat(96)}`);
      }
    }
    return ok("0x");
  };
  return handler;
}

describe("cross-package wire compatibility (Python maker -> rfq-relay -> solver-sdk)", () => {
  it("accepts Python-signed POST /v1/bids, quotes stETH (4 wei slack) and Maple ?shares=, passes solver-sdk verification, and cancels via Python EIP-712", async () => {
    const pyOut = runPython(`
import json, sys
sys.path.insert(0, "scripts")
import queue_quoter as qq

dep = qq.load_default_deployment()
rfq = dep["core"]["queueRFQ"]
lido = dep["core"]["lidoAdapter"]
assert rfq == "${MANIFEST.core.queueRFQ}", rfq

lido_bid = {
    "maker": "${MAKER}",
    "recipient": "${MAKER}",
    "adapter": lido,
    "payoutToken": "${TEST_WETH}",
    "discountCbp": 1000,
    "maxQueuePos": 144500,
    "minFaceValue": 10 * 10**18,
    "maxFaceValue": 200 * 10**18,
    "maxTotalFace": 500 * 10**18,
    "deadline": ${NOW + 120},
    "nonce": 42,
    "requireSafe": True,
    "allowClaimable": False,
    "useCallback": False,
}
lido_hash = "0x" + qq.hash_bid(lido_bid).hex()
_, lido_sig = qq.sign_digest_hex(qq.hash_digest(1, rfq, lido_bid), "${ANVIL_PK}")
lido_payload = qq.build_submit_bid_payload(1, lido_bid, lido_sig)

_, cancel_sig = qq.sign_digest_hex(qq.hash_cancel_bid_digest(1, rfq, lido_hash, ${NOW}), "${ANVIL_PK}")

maple_bid = {
    "maker": "${MAKER}",
    "recipient": "${MAKER}",
    "adapter": "${MAPLE_ADAPTER}",
    "payoutToken": "${TEST_USDC}",
    "discountCbp": 1500,
    "maxQueuePos": 21000,
    "minFaceValue": 1000 * 10**6,
    "maxFaceValue": 500000 * 10**6,
    "maxTotalFace": 1000000 * 10**6,
    "deadline": ${NOW + 120},
    "nonce": 43,
    "requireSafe": True,
    "allowClaimable": False,
    "useCallback": False,
}
maple_hash = "0x" + qq.hash_bid(maple_bid).hex()
_, maple_sig = qq.sign_digest_hex(qq.hash_digest(1, rfq, maple_bid), "${ANVIL_PK}")
maple_payload = qq.build_submit_bid_payload(1, maple_bid, maple_sig)

print(json.dumps({
    "lidoHash": lido_hash,
    "lidoPayload": lido_payload,
    "cancelSig": cancel_sig,
    "mapleHash": maple_hash,
    "maplePayload": maple_payload,
}))
`);
    const fixtures = JSON.parse(pyOut) as {
      lidoHash: Hex;
      lidoPayload: Record<string, unknown>;
      cancelSig: Hex;
      mapleHash: Hex;
      maplePayload: Record<string, unknown>;
    };

    const expectedRfq = "0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd" as const;
    expect(MANIFEST.core.queueRFQ).toBe(expectedRfq);
    const h = createTestHarness({ QUEUE_RFQ_ADDRESS: expectedRfq });
    const adapters: AdapterConfig[] = [
      {
        adapter: MANIFEST.core.lidoAdapter,
        payoutToken: TEST_WETH,
        kind: "lido",
        symbol: "WETH",
        decimals: 18,
        enabled: true,
        label: "Lido unstETH",
      },
      {
        adapter: MAPLE_ADAPTER,
        payoutToken: TEST_USDC,
        kind: "maple",
        symbol: "USDC",
        decimals: 6,
        enabled: true,
        label: "Maple syrupUSDC",
      },
    ];
    await h.env.RELAY_KV.put(kvAdaptersKey(1), JSON.stringify(adapters));
    await h.env.DB.prepare(
      "INSERT INTO makers (address, label, status, max_live_bids, fail_score, created_at) VALUES (?, 'maker1', 'active', 200, 0, ?)",
    )
      .bind(MAKER, NOW)
      .run();

    const deps = { nowSec: () => NOW, rpcFetch: makeWireRpc() };

    // 1. Submit exact Python JSON payloads to POST /v1/bids
    const postLido = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixtures.lidoPayload),
      }),
      h.env,
      h.ctx,
      deps,
    );
    expect(postLido.status).toBe(201);
    const postLidoBody = (await postLido.json()) as { bidHash: string };
    expect(postLidoBody.bidHash).toBe(fixtures.lidoHash);

    const postMaple = await handleFetch(
      new Request("https://relay.ingot.fi/v1/bids", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixtures.maplePayload),
      }),
      h.env,
      h.ctx,
      deps,
    );
    expect(postMaple.status).toBe(201);
    const postMapleBody = (await postMaple.json()) as { bidHash: string };
    expect(postMapleBody.bidHash).toBe(fixtures.mapleHash);

    // 2. Quote 100 stETH and verify through real @ingot-fi/solver-sdk verifier (4-wei rounding slack)
    const sellSteth = 100n * 10n ** 18n;
    const qSteth = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${MANIFEST.core.lidoAdapter}&stETH=${sellSteth.toString()}&seller=${SELLER}`,
      ),
      h.env,
      h.ctx,
      deps,
    );
    expect(qSteth.status).toBe(200);
    const stethJson = (await qSteth.json()) as RelayQuoteResponse;
    expect(BigInt(stethJson.sellerPayout) - BigInt(stethJson.minSellerPayout)).toBe(4n);

    const verifiedSteth = verifyRelayQuote(stethJson, {
      protocolFeeCbp: 200n,
      nowSec: NOW,
      minRemainingTtlSec: 12,
      requireSimulated: true,
      expected: {
        mode: "liquid",
        kind: "lido-steth",
        sellAmount: sellSteth,
        adapter: MANIFEST.core.lidoAdapter,
        payoutToken: TEST_WETH,
        roundingSlackWei: 4n,
      },
    });
    expect(verifiedSteth.bidHash).toBe(fixtures.lidoHash);
    expect(verifiedSteth.minSellerPayout).toBe(BigInt(stethJson.minSellerPayout));

    // 3. Quote Maple ?shares= and verify through real @ingot-fi/solver-sdk verifier
    const sellShares = 100_000_000_000n;
    const qMaple = await handleFetch(
      new Request(
        `https://relay.ingot.fi/v1/quote?adapter=${MAPLE_ADAPTER}&shares=${sellShares.toString()}&seller=${SELLER}`,
      ),
      h.env,
      h.ctx,
      deps,
    );
    expect(qMaple.status).toBe(200);
    const mapleJson = (await qMaple.json()) as RelayQuoteResponse;
    // Uses min(convertToExitAssets=105B, convertToAssets=106B)
    expect(mapleJson.faceValue).toBe("105000000000");

    const verifiedMaple = verifyRelayQuote(mapleJson, {
      protocolFeeCbp: 200n,
      nowSec: NOW,
      minRemainingTtlSec: 12,
      requireSimulated: true,
      expected: {
        mode: "liquid",
        kind: "maple-syrup",
        sellAmount: sellShares,
        adapter: MAPLE_ADAPTER,
        payoutToken: TEST_USDC,
        roundingSlackWei: 0n,
      },
    });
    expect(verifiedMaple.bidHash).toBe(fixtures.mapleHash);
    expect(verifiedMaple.faceValue).toBe(105_000_000_000n);

    // 4. Cancel Lido bid with Python-signed IngotRelay CancelBid EIP-712 digest
    const delResp = await handleFetch(
      new Request(`https://relay.ingot.fi/v1/bids/${fixtures.lidoHash}`, {
        method: "DELETE",
        headers: {
          "x-signature": fixtures.cancelSig,
          "x-issued-at": String(NOW),
        },
      }),
      h.env,
      h.ctx,
      deps,
    );
    expect(delResp.status).toBe(200);
    const delJson = (await delResp.json()) as { status: string };
    expect(delJson.status).toBe("cancelled");
  });
});
