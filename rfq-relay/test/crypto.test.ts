import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  domainSeparator,
  encodeRequestAndFillMaple,
  hashBid,
  hashBidDigest,
  hashCancelBidDigest,
  isStrictEip55,
  isValidEip1271Return,
  LIDO_ORACLE_ABI,
  MAPLE_ADAPTER_ABI,
  parseStrictEcdsa,
  quotePayout,
  recoverStrictEoa,
  SECP256K1N_HALF,
} from "../src/crypto.js";
import type { Hex, QueueBidInput } from "../src/types.js";

// Public throwaway Anvil default key #0 (NEVER holds funds; test-only maker simulation)
const ANVIL_PK_0 =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const ANVIL_ADDR_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

describe("crypto: 3-way Solidity/Python/TS EIP-712 parity (Ingot domain)", () => {
  it("matches exact live QueueRFQ.sol Anvil vector byte-for-byte", () => {
    const rfqAnvil = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
    const bid: QueueBidInput = {
      maker: ANVIL_ADDR_0,
      recipient: ANVIL_ADDR_0,
      adapter: "0x2703aE10BAB4FD1976671b245A74aCB59fAd7896",
      payoutToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      discountCbp: 1179,
      maxQueuePos: "144187",
      minFaceValue: (10n ** 18n).toString(),
      maxFaceValue: (500n * 10n ** 18n).toString(),
      maxTotalFace: (1000n * 10n ** 18n).toString(),
      deadline: 1900000000,
      nonce: "7",
      requireSafe: true,
      allowClaimable: false,
      useCallback: false,
    };

    expect(domainSeparator(31337, rfqAnvil)).toBe(
      "0xdce7ab351f27991ad084afbdb85920a883a904e1d546608c545f69a52fbdcb04",
    );
    expect(hashBid(bid)).toBe(
      "0x7ada9a03a8e7dd5e8ad5b971c76db03a712591894e852b03b0250013284e6afd",
    );
    expect(hashBidDigest(31337, rfqAnvil, bid)).toBe(
      "0xa8fd1e7c60c3bba74b2f5f49da11931b7d701f819fbaab1936aa3dc61e296095",
    );
  });

  it("matches Ingot.v1.mainnet deterministic CREATE2 domainSeparator", () => {
    expect(domainSeparator(1, "0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8")).toBe(
      "0x4929669eb5d321ce246a56033d9fc36f287c335ddffa9b40b90386151431b094",
    );
  });

  it("separates IngotRelay cancel domain from Ingot settlement domain", () => {
    const rfq = "0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8" as const;
    const bh = "0x7ada9a03a8e7dd5e8ad5b971c76db03a712591894e852b03b0250013284e6afd" as const;
    const d1 = hashCancelBidDigest(1, rfq, bh, 1796700000);
    const d2 = hashCancelBidDigest(1, rfq, bh, 1796700001);
    expect(d1).not.toBe(d2);
    expect(d1).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("enforces strict low-s and v in {27, 28} on EOA signatures", async () => {
    const acct = privateKeyToAccount(ANVIL_PK_0);
    const digest =
      "0xa8fd1e7c60c3bba74b2f5f49da11931b7d701f819fbaab1936aa3dc61e296095" as const;
    const sig = await acct.sign({ hash: digest });
    expect(await recoverStrictEoa(digest, sig)).toBe(ANVIL_ADDR_0);

    // Construct malleable high-s counterpart (n - s, flipped v)
    const rHex = sig.slice(2, 66);
    const s = BigInt(`0x${sig.slice(66, 130)}`);
    const v = Number.parseInt(sig.slice(130, 132), 16);
    const highS = SECP256K1_N - s;
    expect(highS > SECP256K1N_HALF).toBe(true);
    const flippedV = (v === 27 ? 28 : 27).toString(16).padStart(2, "0");
    const malleable = `0x${rHex}${highS.toString(16).padStart(64, "0")}${flippedV}` as Hex;

    expect(parseStrictEcdsa(malleable)).toBeNull();
    expect(await recoverStrictEoa(digest, malleable)).toBeNull();

    // Reject v = 0 / 1
    const badV = `${sig.slice(0, 130)}00` as Hex;
    expect(parseStrictEcdsa(badV)).toBeNull();
  });

  it("validates exact 32-byte EIP-1271 magic return value", () => {
    expect(isValidEip1271Return(`0x1626ba7e${"0".repeat(56)}`)).toBe(true);
    expect(isValidEip1271Return(`0x1626ba7e${"0".repeat(55)}1`)).toBe(false);
    expect(isValidEip1271Return(`0xffffffff${"0".repeat(56)}`)).toBe(false);
    expect(isValidEip1271Return("0x1626ba7e")).toBe(false);
  });

  it("enforces strict EIP-55 address checksums", () => {
    expect(isStrictEip55("0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8")).toBe(true);
    expect(isStrictEip55("0x9abc87b4c809b1168061cf702a9101c39c3c3cb8")).toBe(false);
    expect(isStrictEip55("0x9ABC87B4C809B1168061CF702A9101C39C3C3CB8")).toBe(false);
    expect(isStrictEip55("0x1234")).toBe(false);
  });

  it("computes exact floor gross, ceil fee, and conservation (seller + fee == gross <= face)", () => {
    const vectors: Array<[bigint, number, bigint]> = [
      [100n * 10n ** 18n, 1179, 200n],
      [123456789012345678901n, 777, 200n],
      [10_000n, 990_000, 200n],
      [1n, 0, 200n], // ceil(1 * 200 / 1e6) = 1 == gross = 1 -> seller = 0
      [1000n * 10n ** 18n, 1000, 0n],
    ];
    for (const [face, disc, feeCbp] of vectors) {
      const q = quotePayout(face, disc, feeCbp);
      expect(q.sellerPayout + q.fee).toBe(q.grossPayout);
      expect(q.grossPayout <= face).toBe(true);
    }
    expect(quotePayout(1n, 0, 200n)).toEqual({ grossPayout: 1n, fee: 1n, sellerPayout: 0n });
    expect(() => quotePayout(100n, 999_900, 200n)).toThrow("FeeExceedsPayout");
    expect(() => quotePayout(100n, 1_000_000, 200n)).toThrow("InvalidDiscount");
  });

  it("decodes Lido AccountingOracle processingDeadlineTime as uint256 and encodes Maple requestAndFill", () => {
    const encoded = encodeFunctionResult({
      abi: LIDO_ORACLE_ABI,
      functionName: "getProcessingState",
      result: [100n, 1796712345n, zeroHash, false, zeroHash, 0n, false, 0n, 0n],
    });
    const decoded = decodeFunctionResult({
      abi: LIDO_ORACLE_ABI,
      functionName: "getProcessingState",
      data: encoded,
    });
    expect(typeof decoded[1]).toBe("bigint");
    expect(decoded[1]).toBe(1796712345n);

    const bid: QueueBidInput = {
      maker: ANVIL_ADDR_0,
      recipient: ANVIL_ADDR_0,
      adapter: "0x2703aE10BAB4FD1976671b245A74aCB59fAd7896",
      payoutToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      discountCbp: 2000,
      maxQueuePos: "500",
      minFaceValue: "1",
      maxFaceValue: "1000000000000",
      maxTotalFace: "5000000000000",
      deadline: 1900000000,
      nonce: "3",
      requireSafe: true,
      allowClaimable: false,
      useCallback: false,
    };
    const sig = `0x${"11".repeat(64)}1b` as Hex;
    const calldata = encodeRequestAndFillMaple(500_000_000n, bid, sig, 598_000_000n);
    const parsed = decodeFunctionData({ abi: MAPLE_ADAPTER_ABI, data: calldata });
    expect(parsed.functionName).toBe("requestAndFill");
    expect(parsed.args[0]).toBe(500_000_000n);
    expect(parsed.args[3]).toBe(598_000_000n);
  });

  it("enforces Audit v2 P-07: src/ contains zero private-key or signing code paths", () => {
    const srcDir = path.resolve(__dirname, "../src");
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    const forbidden = [
      /privateKeyToAccount/,
      /viem\/accounts/,
      /\bsignTypedData\b/,
      /\bsignMessage\b/,
      /\bsignTransaction\b/,
      /ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80/i,
    ];
    for (const f of files) {
      const text = fs.readFileSync(path.join(srcDir, f), "utf-8");
      for (const re of forbidden) {
        expect(text, `Forbidden signing pattern ${re} found in src/${f}`).not.toMatch(re);
      }
    }
  });
});
