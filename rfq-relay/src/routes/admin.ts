import { bidBookKey } from "../bid-book.js";
import { kvMakerKey, setMakerStatusAndPurge } from "../config.js";
import { timingSafeTokenEqual } from "../crypto.js";
import { errorResponse, jsonResponse } from "../http.js";
import type { RelayEnv } from "../types.js";
import {
  readBoundedJson,
  validateAdminMakerBody,
  validateAdminPauseBody,
} from "../validation.js";
import type { RouteContext } from "./context.js";

export async function requireAdmin(request: Request, env: RelayEnv): Promise<boolean> {
  const expected = env.ADMIN_TOKEN;
  if (!expected || expected.length < 16) return false;
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice(7);
  if (!provided) return false;
  return timingSafeTokenEqual(provided, expected);
}

export async function handleAdminPause(rc: RouteContext): Promise<Response> {
  const { request, env, cfg, cors, nowSec } = rc;

  if (!env.ADMIN_TOKEN) {
    return errorResponse(503, "admin_disabled", "Admin endpoint is not configured", cors);
  }
  if (!(await requireAdmin(request, env))) {
    return errorResponse(401, "unauthorized", "Invalid admin token", cors);
  }
  const bodyRes = await readBoundedJson(request);
  if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message, cors);
  const parsed = validateAdminPauseBody(bodyRes.value);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, parsed.message, cors);
  const { adapter, payoutToken, action, reason, durationSec } = parsed.value;
  const book = env.BID_BOOK.getByName(bidBookKey(cfg.chainId, adapter, payoutToken));
  if (action === "pause") {
    await book.pause(reason, nowSec * 1000 + durationSec * 1000);
  } else {
    await book.unpause(reason);
  }
  return jsonResponse({ ok: true, action, reason, adapter, payoutToken }, 200, cors);
}

export async function handleAdminMakers(rc: RouteContext): Promise<Response> {
  const { request, env, cfg, cors, nowSec } = rc;

  if (!env.ADMIN_TOKEN) {
    return errorResponse(503, "admin_disabled", "Admin endpoint is not configured", cors);
  }
  if (!(await requireAdmin(request, env))) {
    return errorResponse(401, "unauthorized", "Invalid admin token", cors);
  }
  const bodyRes = await readBoundedJson(request);
  if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message, cors);
  const parsed = validateAdminMakerBody(bodyRes.value);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, parsed.message, cors);
  const { address, status, label, maxLiveBids } = parsed.value;
  await env.DB.prepare(
    `INSERT INTO makers (address, label, status, max_live_bids, fail_score, created_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(address) DO UPDATE SET
       label = COALESCE(excluded.label, makers.label),
       status = excluded.status,
       max_live_bids = excluded.max_live_bids`,
  )
    .bind(address, label, status, maxLiveBids, nowSec)
    .run();

  if (status === "active") {
    await env.MAKER_GATE.getByName(address).resetFailScore();
    await env.RELAY_KV.put(
      kvMakerKey(address),
      JSON.stringify({ status, maxLiveBids }),
      { expirationTtl: 60 },
    );
  } else {
    await setMakerStatusAndPurge(env, cfg.chainId, address, status, maxLiveBids, nowSec);
  }

  return jsonResponse({ ok: true, address, status, maxLiveBids }, 200, cors);
}
