import { describe, expect, it } from "vitest";
import { computeStEthBatchChunks, LIDO_MAX_STETH_PER_REQUEST } from "../src/crypto.js";
import {
  MAX_BODY_BYTES,
  parseDecimalUint256,
  readBoundedJson,
  validateAdminMakerBody,
  validateAdminPauseBody,
  validateCancelHeaders,
  validateDeadlineTtl,
  validateQuoteQuery,
  validateSubmitBidBody,
} from "../src/validation.js";
import { TEST_LIDO_ADAPTER, TEST_RFQ, TEST_WETH } from "./mocks/env.js";

const MAKER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;

function validBody() {
  return {
    chainId: 1,
    bid: {
      maker: MAKER,
      recipient: MAKER,
      adapter: TEST_LIDO_ADAPTER,
      payoutToken: TEST_WETH,
      discountCbp: 1000,
      maxQueuePos: "145000",
      minFaceValue: "1000000000000000000",
      maxFaceValue: "100000000000000000000",
      maxTotalFace: "500000000000000000000",
      deadline: 1796700120,
      nonce: "1",
      requireSafe: true,
      allowClaimable: false,
      useCallback: false,
    },
    signature: `0x${"11".repeat(65)}`,
  };
}

describe("validation: strict schema, 4 KB streaming cap, EIP-55, uint256", () => {
  it("accepts a canonical SubmitBidRequest", () => {
    const res = validateSubmitBidBody(validBody(), 1, TEST_RFQ);
    expect(res.ok).toBe(true);
  });

  it("rejects unknown top-level and nested bid fields", () => {
    const b1 = { ...validBody(), extra: 1 };
    expect(validateSubmitBidBody(b1, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });

    const b2 = validBody();
    (b2.bid as Record<string, unknown>)["rogue"] = true;
    expect(validateSubmitBidBody(b2, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });
  });

  it("rejects lowercase (non-EIP-55) and zero addresses, and recipient == QueueRFQ (N-07)", () => {
    const b1 = validBody();
    b1.bid.maker = MAKER.toLowerCase() as typeof MAKER;
    expect(validateSubmitBidBody(b1, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });

    const b2 = validBody();
    b2.bid.recipient = "0x0000000000000000000000000000000000000000" as typeof MAKER;
    expect(validateSubmitBidBody(b2, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });

    const b3 = validBody();
    b3.bid.recipient = TEST_RFQ as typeof MAKER;
    expect(validateSubmitBidBody(b3, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 422 });
  });

  it("rejects non-canonical uint256 strings", () => {
    expect(parseDecimalUint256("0")).toBe(0n);
    expect(parseDecimalUint256("01")).toBeNull();
    expect(parseDecimalUint256("-1")).toBeNull();
    expect(parseDecimalUint256("0x10")).toBeNull();
    expect(parseDecimalUint256("1.0")).toBeNull();
    expect(parseDecimalUint256(100)).toBeNull();
    expect(parseDecimalUint256(((1n << 256n) - 1n).toString())).toBe((1n << 256n) - 1n);
    expect(parseDecimalUint256((1n << 256n).toString())).toBeNull();
  });

  it("enforces minFaceValue <= maxFaceValue <= maxTotalFace and discount bounds", () => {
    const b1 = validBody();
    b1.bid.minFaceValue = "200";
    b1.bid.maxFaceValue = "100";
    expect(validateSubmitBidBody(b1, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });

    const b2 = validBody();
    b2.bid.discountCbp = 1_000_000;
    expect(validateSubmitBidBody(b2, 1, TEST_RFQ)).toMatchObject({ ok: false, status: 400 });
  });

  it("enforces exact TTL window: now + 15 < deadline <= now + 300", () => {
    const now = 1_796_700_000;
    expect(validateDeadlineTtl(now + 15, now, 15, 300).ok).toBe(false);
    expect(validateDeadlineTtl(now + 16, now, 15, 300).ok).toBe(true);
    expect(validateDeadlineTtl(now + 300, now, 15, 300).ok).toBe(true);
    expect(validateDeadlineTtl(now + 301, now, 15, 300).ok).toBe(false);
  });

  it("rejects bodies exceeding 4 KB even without Content-Length (chunked stream)", async () => {
    const oversized = new Uint8Array(MAX_BODY_BYTES + 10).fill(0x20);
    const stream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(oversized.slice(0, 2048));
        ctrl.enqueue(oversized.slice(2048));
        ctrl.close();
      },
    });
    const req = new Request("https://relay.ingot.fi/v1/bids", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await readBoundedJson(req);
    expect(res).toMatchObject({ ok: false, status: 413 });
  });

  it("rejects NaN JSON literals and wrong Content-Type", async () => {
    const reqNan = new Request("https://relay.ingot.fi/v1/bids", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"discountCbp": NaN}',
    });
    expect(await readBoundedJson(reqNan)).toMatchObject({ ok: false, status: 400 });

    const reqCt = new Request("https://relay.ingot.fi/v1/bids", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(await readBoundedJson(reqCt)).toMatchObject({ ok: false, status: 415 });
  });

  it("enforces +-60 s window on cancel headers", () => {
    const now = 1_796_700_000;
    const mk = (ts: number) =>
      new Request("https://relay.ingot.fi/v1/bids/0x" + "aa".repeat(32), {
        method: "DELETE",
        headers: { "x-signature": `0x${"22".repeat(65)}`, "x-issued-at": String(ts) },
      });
    expect(validateCancelHeaders(mk(now - 60), now).ok).toBe(true);
    expect(validateCancelHeaders(mk(now - 61), now).ok).toBe(false);
    expect(validateCancelHeaders(mk(now + 61), now).ok).toBe(false);
  });

  it("validates /v1/quote query modes and rejects unknown params", () => {
    const okTicket = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=143580`),
    );
    expect(okTicket).toMatchObject({ ok: true, value: { mode: "ticket", ticketId: 143580n } });

    const okStEth = validateQuoteQuery(
      new URL(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=1000000000000000000`,
      ),
    );
    expect(okStEth).toMatchObject({ ok: true, value: { mode: "stETH" } });

    const okShares = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&shares=5000000000`),
    );
    expect(okShares).toMatchObject({
      ok: true,
      value: { mode: "shares", sharesAmount: 5_000_000_000n },
    });

    const zeroShares = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&shares=0`),
    );
    expect(zeroShares).toMatchObject({ ok: false, status: 400, code: "invalid_shares_amount" });

    const leadingZeroShares = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&shares=01`),
    );
    expect(leadingZeroShares).toMatchObject({
      ok: false,
      status: 400,
      code: "invalid_shares_amount",
    });

    const both = validateQuoteQuery(
      new URL(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=1&stETH=1`,
      ),
    );
    expect(both).toMatchObject({ ok: false, status: 400, code: "invalid_quote_mode" });

    const sharesAndSteth = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=1&shares=1`),
    );
    expect(sharesAndSteth).toMatchObject({ ok: false, status: 400, code: "invalid_quote_mode" });

    const noneMode = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}`),
    );
    expect(noneMode).toMatchObject({ ok: false, status: 400, code: "invalid_quote_mode" });

    const okWstEth = validateQuoteQuery(
      new URL(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&wstETH=2000000000000000000`,
      ),
    );
    expect(okWstEth).toMatchObject({
      ok: true,
      value: { mode: "wstETH", wstETHAmount: 2_000_000_000_000_000_000n },
    });

    const zeroWstEth = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&wstETH=0`),
    );
    expect(zeroWstEth).toMatchObject({ ok: false, status: 400, code: "invalid_wsteth_amount" });

    const stEthAndWstEth = validateQuoteQuery(
      new URL(`https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&stETH=1&wstETH=1`),
    );
    expect(stEthAndWstEth).toMatchObject({ ok: false, status: 400, code: "invalid_quote_mode" });

    expect(computeStEthBatchChunks(99n)).toBeNull();
    expect(computeStEthBatchChunks(2_500n * 10n ** 18n)).toEqual([
      LIDO_MAX_STETH_PER_REQUEST,
      LIDO_MAX_STETH_PER_REQUEST,
      500n * 10n ** 18n,
    ]);
    expect(computeStEthBatchChunks(2_000n * 10n ** 18n + 50n)).toEqual([
      LIDO_MAX_STETH_PER_REQUEST,
      LIDO_MAX_STETH_PER_REQUEST,
    ]);
    expect(computeStEthBatchChunks(20_000n * 10n ** 18n + 100n)).toBeNull();

    const extra = validateQuoteQuery(
      new URL(
        `https://relay.ingot.fi/v1/quote?adapter=${TEST_LIDO_ADAPTER}&ticketId=1&foo=bar`,
      ),
    );
    expect(extra.ok).toBe(false);
  });

  it("strictly validates admin pause and maker payloads", () => {
    const validPause = {
      adapter: TEST_LIDO_ADAPTER,
      payoutToken: TEST_WETH,
      action: "pause",
    };
    expect(validateAdminPauseBody(validPause)).toEqual({
      ok: true,
      value: {
        adapter: TEST_LIDO_ADAPTER,
        payoutToken: TEST_WETH,
        action: "pause",
        reason: "admin",
        durationSec: 300,
      },
    });
    for (const bad of [
      null,
      [],
      "pause",
      42,
      { ...validPause, extra: 1 },
      JSON.parse(
        `{"adapter":"${TEST_LIDO_ADAPTER}","payoutToken":"${TEST_WETH}","action":"pause","__proto__":{}}`,
      ),
      { ...validPause, constructor: {} },
      { ...validPause, reason: null },
      { ...validPause, reason: "other" },
      { ...validPause, durationSec: "300" },
      { ...validPause, durationSec: null },
      { ...validPause, durationSec: 0 },
      { ...validPause, durationSec: 86_401 },
      { ...validPause, durationSec: 12.5 },
    ]) {
      expect(validateAdminPauseBody(bad)).toMatchObject({
        ok: false,
        status: 400,
        code: "invalid_schema",
      });
    }

    const validMaker = { address: MAKER, status: "active" };
    expect(validateAdminMakerBody(validMaker)).toEqual({
      ok: true,
      value: {
        address: MAKER,
        status: "active",
        label: null,
        maxLiveBids: 200,
      },
    });
    expect(
      validateAdminMakerBody({ ...validMaker, label: "x".repeat(80), maxLiveBids: 50 }),
    ).toEqual({
      ok: true,
      value: {
        address: MAKER,
        status: "active",
        label: "x".repeat(64),
        maxLiveBids: 50,
      },
    });
    for (const bad of [
      null,
      [],
      "maker",
      true,
      { ...validMaker, rogue: true },
      JSON.parse(`{"address":"${MAKER}","status":"active","__proto__":{}}`),
      { ...validMaker, prototype: {} },
      { ...validMaker, label: 123 },
      { ...validMaker, label: null },
      { ...validMaker, maxLiveBids: "200" },
      { ...validMaker, maxLiveBids: null },
      { ...validMaker, maxLiveBids: 0 },
      { ...validMaker, maxLiveBids: 5001 },
      { ...validMaker, maxLiveBids: 1.5 },
    ]) {
      expect(validateAdminMakerBody(bad)).toMatchObject({
        ok: false,
        status: 400,
        code: "invalid_schema",
      });
    }
  });
});
