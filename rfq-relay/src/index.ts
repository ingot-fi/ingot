/**
 * Ingot Production RFQ Quote Relay - Cloudflare Worker Entrypoint (Audit v2 s5).
 *
 * SECURITY INVARIANT (P-07): Zero private keys, zero funds, zero signing code paths.
 *
 * Routes:
 *   GET    /.well-known/security.txt
 *   GET    /v1/health
 *   GET    /v1/queues
 *   GET    /v1/benchmark[?asset=stETH|weETH|syrupUSDC|syrupUSDT][&hours=1..720]
 *   POST   /v1/bids
 *   DELETE /v1/bids/:hash
 *   GET    /v1/quote?adapter=0x...&ticketId=...[&seller=0x...]
 *   GET    /v1/quote?adapter=0x...&stETH=...[&seller=0x...]
 *   GET    /v1/quote?adapter=0x...&wstETH=...[&seller=0x...]
 *   GET    /v1/quote?adapter=0x...&weETH=...[&seller=0x...]
 *   GET    /v1/quote?adapter=0x...&shares=...[&seller=0x...]
 *   GET    /v1/makers/:address/tickets[?status=claimable|pending|claimed|all][&limit=1..15]
 *   POST   /v1/admin/pause     (Bearer ADMIN_TOKEN)
 *   POST   /v1/admin/makers    (Bearer ADMIN_TOKEN)
 */
import { BidBook } from "./bid-book.js";
import { parseEnvConfig } from "./config.js";
import {
  buildCorsHeaders,
  errorResponse,
  getClientIp,
  isWriteOriginAllowed,
  jsonResponse,
  logEvent,
  parseAllowedOrigins,
  textResponse,
} from "./http.js";
import { runScheduledSync } from "./indexer.js";
import { MakerGate } from "./maker-gate.js";
import { getOrRefreshQueues } from "./queues.js";
import { handleAdminMakers, handleAdminPause } from "./routes/admin.js";
import { handleGetBenchmark } from "./routes/benchmark.js";
import { handleCancelBid, handleSubmitBid } from "./routes/bids.js";
import { createRpc, type RouteContext } from "./routes/context.js";
import { handleGetQuote } from "./routes/quote.js";
import { handleMakerTickets } from "./routes/tickets.js";
import { RpcQuorumError, type FetchLike } from "./rpc.js";
import type { RelayEnv } from "./types.js";

export { BidBook, MakerGate };

const MAKER_TICKETS_RE = /^\/v1\/makers\/([^/]+)\/tickets$/;

const SECURITY_TXT = [
  "Contact: mailto:security@ingot.fi",
  "Expires: 2027-12-08T00:00:00.000Z",
  "Preferred-Languages: en",
  "Canonical: https://relay.ingot.fi/.well-known/security.txt",
  "Policy: https://github.com/ingot-fi/ingot/blob/main/SECURITY.md",
  "",
].join("\n");

export interface HandlerDeps {
  nowSec?: () => number;
  rpcFetch?: FetchLike;
}

export async function handleFetch(
  request: Request,
  env: RelayEnv,
  ctx: ExecutionContext,
  deps: HandlerDeps = {},
): Promise<Response> {
  const nowSec = deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000);
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const isWrite = method === "POST" || method === "DELETE";
  const cors = buildCorsHeaders(request, isWrite, allowedOrigins);

  if (method === "OPTIONS") {
    const reqMethod = (request.headers.get("access-control-request-method") ?? "").toUpperCase();
    const preflightWrite = reqMethod === "POST" || reqMethod === "DELETE";
    const preflightCors = buildCorsHeaders(request, preflightWrite, allowedOrigins);
    if (preflightWrite && !isWriteOriginAllowed(request, allowedOrigins)) {
      return errorResponse(403, "origin_not_allowed", "Origin is not permitted for write methods");
    }
    return new Response(null, { status: 204, headers: preflightCors });
  }

  const cfg = parseEnvConfig(env);
  const rc: RouteContext = {
    request,
    url,
    env,
    ctx,
    cfg,
    cors,
    nowSec,
    allowedOrigins,
    createRpc: () => createRpc(env, cfg.rpcQuorum, deps.rpcFetch),
  };

  try {
    if (method === "GET" && path === "/.well-known/security.txt") {
      return textResponse(SECURITY_TXT, 200, { ...cors, "cache-control": "public, max-age=3600" });
    }

    if (method === "GET" && path === "/v1/health") {
      return jsonResponse(
        {
          ok: true,
          service: "ingot-rfq-relay",
          chainId: cfg.chainId,
          verifyingContract: cfg.queueRfq,
          signingEnabled: false,
          ts: nowSec,
        },
        200,
        cors,
      );
    }

    if (method === "GET" && path === "/v1/queues") {
      const rl = await env.RL_READ.limit({ key: `q:${getClientIp(request)}` });
      if (!rl.success) {
        return errorResponse(429, "rate_limited", "Too many requests", {
          ...cors,
          "retry-after": "10",
        });
      }
      const snapshot = await getOrRefreshQueues(env, cfg, rc.createRpc, nowSec);
      if (!snapshot) {
        return errorResponse(
          503,
          "upstream_unavailable",
          "Queue snapshot unavailable from RPC quorum",
          { ...cors, "retry-after": "15" },
        );
      }
      return jsonResponse(snapshot, 200, {
        ...cors,
        "cache-control": snapshot.stale
          ? "no-store"
          : "public, max-age=6, stale-while-revalidate=6",
      });
    }

    if (method === "GET" && path === "/v1/benchmark") return await handleGetBenchmark(rc);
    if (method === "POST" && path === "/v1/bids") return await handleSubmitBid(rc);
    if (method === "DELETE" && path.startsWith("/v1/bids/")) return await handleCancelBid(rc);
    if (method === "GET" && path === "/v1/quote") return await handleGetQuote(rc);

    const ticketsMatch = MAKER_TICKETS_RE.exec(path);
    if (method === "GET" && ticketsMatch && ticketsMatch[1] !== undefined) {
      return await handleMakerTickets(rc, ticketsMatch[1]);
    }

    if (method === "POST" && path === "/v1/admin/pause") return await handleAdminPause(rc);
    if (method === "POST" && path === "/v1/admin/makers") return await handleAdminMakers(rc);

    return errorResponse(404, "not_found", "Route not found", cors);
  } catch (err) {
    if (err instanceof RpcQuorumError) {
      logEvent("warn", "rpc_quorum_error", { path, message: err.message });
      return errorResponse(
        503,
        "rpc_quorum_failed",
        "Upstream Ethereum RPC quorum unavailable",
        { ...cors, "retry-after": "5" },
      );
    }
    logEvent("error", "unhandled_error", { path, method });
    return errorResponse(500, "internal_error", "Internal relay error", cors);
  }
}

export default {
  async fetch(request: Request, env: RelayEnv, ctx: ExecutionContext): Promise<Response> {
    return handleFetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: RelayEnv, ctx: ExecutionContext): Promise<void> {
    const cfg = parseEnvConfig(env);
    const rpc = createRpc(env, cfg.rpcQuorum);
    ctx.waitUntil(
      runScheduledSync(env, cfg, rpc).catch((err) => {
        logEvent("error", "cron_sync_failed", {
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof RpcQuorumError ? err.message : null,
        });
      }),
    );
  },
} satisfies ExportedHandler<RelayEnv>;
