/**
 * Read-only HTTP client for the Ingot RFQ Quote Relay (`rfq-relay`).
 * Zero keys, zero signing — every quote is independently verified client-side.
 */
import { getAddress } from "viem";
import type {
  Address,
  FetchLike,
  LiquidExitRoute,
  RelayHealthResponse,
  RelayQueuesResponse,
  RelayQuoteResponse,
  VerifiedQuote,
} from "./types.js";
import { verifyRelayQuote } from "./verify.js";

export class RelayHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason: string | null;

  constructor(status: number, code: string, message: string, reason: string | null = null) {
    super(message);
    this.name = "RelayHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

export interface IngotClientConfig {
  relayUrl: string;
  queueRfq: Address;
  protocolFeeCbp?: bigint;
  timeoutMs?: number;
  minRemainingTtlSec?: number;
  fetchFn?: FetchLike;
  nowSec?: () => number;
}

export class IngotRelayClient {
  readonly relayUrl: string;
  readonly queueRfq: Address;
  readonly protocolFeeCbp: bigint;
  readonly timeoutMs: number;
  readonly minRemainingTtlSec: number;
  private readonly fetchFn: FetchLike;
  private readonly nowSecFn: () => number;

  constructor(config: IngotClientConfig) {
    const parsed = new URL(config.relayUrl);
    const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
      throw new Error("relayUrl must use https:// (or http://localhost for local dev)");
    }
    this.relayUrl = parsed.toString().replace(/\/+$/, "");
    this.queueRfq = getAddress(config.queueRfq);
    this.protocolFeeCbp = config.protocolFeeCbp ?? 200n;
    this.timeoutMs = config.timeoutMs ?? 2500;
    this.minRemainingTtlSec = config.minRemainingTtlSec ?? 12;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.nowSecFn = config.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  private async getJson<T>(pathAndQuery: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchFn(`${this.relayUrl}${pathAndQuery}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
      if (!resp.ok) {
        const errObj = (body?.["error"] as Record<string, unknown> | undefined) ?? {};
        throw new RelayHttpError(
          resp.status,
          typeof errObj["code"] === "string" ? errObj["code"] : `http_${resp.status}`,
          typeof errObj["message"] === "string" ? errObj["message"] : `HTTP ${resp.status}`,
          typeof errObj["reason"] === "string" ? errObj["reason"] : null,
        );
      }
      return body as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth(): Promise<RelayHealthResponse> {
    return this.getJson<RelayHealthResponse>("/v1/health");
  }

  async getQueues(): Promise<RelayQueuesResponse> {
    return this.getJson<RelayQueuesResponse>("/v1/queues");
  }

  /** Fetch and cryptographically verify the best fillable bid for an existing exit-queue ticket. */
  async quoteTicket(params: {
    adapter: Address;
    payoutToken: Address;
    ticketId: bigint;
    seller?: Address;
    requireSimulated?: boolean;
  }): Promise<VerifiedQuote | null> {
    const q = new URLSearchParams({
      adapter: getAddress(params.adapter),
      ticketId: params.ticketId.toString(),
    });
    if (params.seller) q.set("seller", getAddress(params.seller));
    try {
      const raw = await this.getJson<RelayQuoteResponse>(`/v1/quote?${q.toString()}`);
      return verifyRelayQuote(raw, {
        protocolFeeCbp: this.protocolFeeCbp,
        nowSec: this.nowSecFn(),
        minRemainingTtlSec: this.minRemainingTtlSec,
        requireSimulated: params.requireSimulated ?? true,
        expected: {
          mode: "ticket",
          ticketId: params.ticketId,
          queueRfq: this.queueRfq,
          adapter: getAddress(params.adapter),
          payoutToken: getAddress(params.payoutToken),
        },
      });
    } catch (err) {
      if (err instanceof RelayHttpError && err.status === 404) return null;
      throw err;
    }
  }

  /** Fetch and verify a 1-TX liquid-token instant exit quote (`stETH`, `wstETH`, `syrupUSDC`, `syrupUSDT`, `syrupUSDG`). */
  async quoteLiquidExit(params: {
    route: LiquidExitRoute;
    sellAmount: bigint;
    seller?: Address;
    requireSimulated?: boolean;
  }): Promise<VerifiedQuote | null> {
    const paramKey =
      params.route.kind === "lido-steth"
        ? "stETH"
        : params.route.kind === "lido-wsteth"
          ? "wstETH"
          : params.route.kind === "etherfi-weeth"
            ? "weETH"
            : "shares";
    const q = new URLSearchParams({
      adapter: getAddress(params.route.adapter),
      [paramKey]: params.sellAmount.toString(),
    });
    if (params.seller) q.set("seller", getAddress(params.seller));
    try {
      const raw = await this.getJson<RelayQuoteResponse>(`/v1/quote?${q.toString()}`);
      const expected: {
        mode: "liquid";
        kind: LiquidExitRoute["kind"];
        sellAmount: bigint;
        adapter: Address;
        payoutToken: Address;
        roundingSlackWei: bigint;
        router?: Address;
        multiBidRouter?: Address;
      } = {
        mode: "liquid",
        kind: params.route.kind,
        sellAmount: params.sellAmount,
        adapter: getAddress(params.route.adapter),
        payoutToken: getAddress(params.route.buyToken),
        roundingSlackWei: params.route.roundingSlackWei,
      };
      if (params.route.router) expected.router = getAddress(params.route.router);
      if (params.route.multiBidRouter) {
        expected.multiBidRouter = getAddress(params.route.multiBidRouter);
      }
      return verifyRelayQuote(raw, {
        protocolFeeCbp: this.protocolFeeCbp,
        nowSec: this.nowSecFn(),
        minRemainingTtlSec: this.minRemainingTtlSec,
        requireSimulated: params.requireSimulated ?? Boolean(params.seller),
        expected,
      });
    } catch (err) {
      if (err instanceof RelayHttpError && err.status === 404) return null;
      throw err;
    }
  }
}
