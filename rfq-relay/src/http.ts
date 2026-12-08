/**
 * Strict HTTP security headers, Origin/CORS policy, and structured JSON responses.
 * Never reflects raw attacker-controlled input into error bodies (Audit v2 P-06).
 */
import type { ErrorPayload } from "./types.js";

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "cross-origin-resource-policy": "cross-origin",
};

export function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

export function buildCorsHeaders(
  request: Request,
  isWrite: boolean,
  allowedOrigins: ReadonlySet<string>,
): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!isWrite) {
    return {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "Content-Type",
      "access-control-max-age": "600",
    };
  }
  if (origin && allowedOrigins.has(origin)) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "POST, DELETE, OPTIONS",
      "access-control-allow-headers": "Content-Type, X-Signature, X-Issued-At, Authorization",
      "access-control-max-age": "600",
      vary: "Origin",
    };
  }
  return { vary: "Origin" };
}

/**
 * For browser requests sending an `Origin` header on write routes, require membership
 * in `ALLOWED_ORIGINS`. Non-browser maker bots omitting `Origin` authenticate via EIP-712.
 */
export function isWriteOriginAllowed(
  request: Request,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  return allowedOrigins.has(origin);
}

export function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  if (!extraHeaders?.["cache-control"]) {
    headers.set("cache-control", "no-store");
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function textResponse(
  body: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("content-type", "text/plain; charset=utf-8");
  if (!extraHeaders?.["cache-control"]) {
    headers.set("cache-control", "no-store");
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(body, { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  const payload: ErrorPayload = { error: { code, message } };
  return jsonResponse(payload, status, extraHeaders);
}

export function getClientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

/** Structured JSON logging without wallet addresses or ticket IDs (Audit v2 §5.6 privacy). */
export function logEvent(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, string | number | boolean | null>,
): void {
  const entry = JSON.stringify({ ts: Math.floor(Date.now() / 1000), level, event, ...fields });
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}
