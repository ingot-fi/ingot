// Shared module for the landing page and the app.
//
// Security posture (see contracts/SECURITY_AUDIT_V2.md, P-11):
//   * No innerHTML / outerHTML / insertAdjacentHTML / document.write anywhere. Every dynamic
//     string — including everything that comes back from the API or a wallet — reaches the
//     DOM through textContent or a validated attribute.
//   * All token amounts are BigInt. Number is used only for display-only ratios (bps, APR, USD).
//   * The page runs under `default-src 'none'; script-src 'self'; style-src 'self'`.

/** Brand configuration constant for Ingot (ingot.fi). */
export const BRAND = Object.freeze({
  name: "Ingot",
  domain: "ingot.fi",
  intakeEmail: "desk@ingot.fi",
  securityEmail: "security@ingot.fi",
  githubUrl: "https://github.com/ingot-fi",
  xUrl: "https://x.com/ingot_fi",
});

// ── DOM ──────────────────────────────────────────────────────────────────────
const SVG_NS = "http://www.w3.org/2000/svg";
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href"]);

function safeUrl(value) {
  const v = String(value).trim();
  if (/^(https?:\/\/|mailto:|#)/i.test(v)) return v;
  if (/^(?!\/\/)[A-Za-z0-9_.\-\/]+([?#][^\s]*)?$/.test(v)) return v;   // same-origin relative path
  if (/^data:image\/(png|svg\+xml|jpeg|webp|gif);/i.test(v)) return v;
  return "#";
}

function build(el, attrs, kids) {
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.setAttribute("class", v);
      else if (k === "text") el.textContent = String(v);
      else if (k === "on") for (const [evt, fn] of Object.entries(v)) el.addEventListener(evt, fn);
      else if (k === "data") for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
      else if (/^on/i.test(k) || k === "style" || k === "srcdoc") throw new Error("forbidden attribute: " + k);
      else if (URL_ATTRS.has(k)) el.setAttribute(k, safeUrl(v));
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
export const h = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
export const s = (tag, attrs, ...kids) => build(document.createElementNS(SVG_NS, tag), attrs, kids);
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
export function mount(el, ...kids) { el.replaceChildren(...kids.flat(Infinity).filter(Boolean)); return el; }

const ICONS = {
  check: "M3.5 8.5l3 3 6-7",
  alert: "M8 2.5l6 11H2l6-11zM8 6.5v3.5M8 11.8v.2",
  info: "M8 14A6 6 0 108 2a6 6 0 000 12zM8 7.2v4M8 4.8v.2",
  x: "M4 4l8 8M12 4l-8 8",
  arrow: "M3 8h10M9 4l4 4-4 4",
  copy: "M5.5 5.5v-3h8v8h-3M2.5 5.5h8v8h-8z",
  offline: "M2 2l12 12M4.2 8.6a5.4 5.4 0 012-1.4M11.8 8.6a5.4 5.4 0 00-1.3-1M6.3 10.8a2.6 2.6 0 013.4 0M8 13v.2",
  clock: "M8 14A6 6 0 108 2a6 6 0 000 12zM8 4.8V8l2.2 1.6",
};
export function icon(name) {
  return s("svg", { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.5",
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", width: "14", height: "14" },
    s("path", { d: ICONS[name] || ICONS.info }));
}

/** A state block: kind ∈ empty | error | sim-failed | ok | offline | stale. */
export function stateBlock(kind, title, body, actions) {
  const glyph = { error: "alert", "sim-failed": "x", ok: "check", offline: "offline", stale: "clock" }[kind] || "info";
  return h("div", { class: "state state--" + kind, role: kind === "error" || kind === "sim-failed" ? "alert" : "status" },
    h("div", { class: "state-title" }, icon(glyph), title),
    body ? h("div", null, body) : null,
    actions && actions.length ? h("div", { class: "state-actions" }, actions) : null);
}

export function skeletonRows(n, cols) {
  return Array.from({ length: n }, () =>
    h("tr", { "aria-hidden": "true" }, Array.from({ length: cols }, (_, i) =>
      h("td", null, h("span", { class: "skeleton " + (i === 0 ? "skeleton--w16" : "skeleton--w8") }, "0")))));
}

// ── BigInt math (exact mirror of QueueRFQ.quotePayout) ───────────────────────
export const CBP_DENOM = 1_000_000n;          // 1 cbp = 0.01 bps
export const PROTOCOL_FEE_CBP = 200n;         // 2.00 bps of face

/** gross = floor(face·(1e6−d)/1e6); fee = ceil(face·feeCbp/1e6); seller = gross − fee. */
export function quotePayout(face, discountCbp, feeCbp = PROTOCOL_FEE_CBP) {
  if (discountCbp < 0n || discountCbp >= CBP_DENOM) throw new RangeError("discountCbp out of range");
  const gross = (face * (CBP_DENOM - discountCbp)) / CBP_DENOM;
  const fee = feeCbp === 0n ? 0n : (face * feeCbp + CBP_DENOM - 1n) / CBP_DENOM;
  if (fee > gross) throw new RangeError("fee exceeds gross");
  return { gross, fee, seller: gross - fee };
}

/** Discount (cbp, rounded half-up, min 1) that earns `aprPct` simple APR over `days`. */
export function discountCbpForApr(aprPct, days) {
  const aprBp = BigInt(Math.round(aprPct * 100));        // % → bps
  const milliDays = BigInt(Math.round(days * 1000));
  const den = 10_000n * 1000n * 365n;
  const cbp = (aprBp * milliDays * CBP_DENOM + den / 2n) / den;
  return cbp < 1n ? 1n : cbp;
}
export const aprPctForDiscount = (cbp, days) => (days > 0 ? (Number(cbp) / 1e6) * (365 / days) * 100 : NaN);

/** Parse an unsigned integer string from the API into BigInt, or null. */
export function toBig(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d{1,78}$/.test(v)) return BigInt(v);
  return null;
}
/** Parse a user-typed decimal ("1,000.5") into base units. Returns null when invalid. */
export function parseUnits(text, decimals) {
  const t = String(text).replace(/[,\s_]/g, "");
  if (!/^\d{1,30}(\.\d{0,30})?$/.test(t)) return null;
  const [int, frac = ""] = t.split(".");
  if (frac.length > decimals) return null;
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}
const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
/** Base units → "1,234.567890" truncated (never rounded up) to `dp` places. */
export function fmtUnits(raw, decimals, dp = 6, { sign = false } = {}) {
  if (raw === null || raw === undefined) return "—";
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const int = (abs / base).toString();
  const frac = (abs % base).toString().padStart(decimals, "0").slice(0, Math.min(dp, decimals));
  const out = group(int) + (dp > 0 && frac ? "." + frac.padEnd(Math.min(dp, decimals), "0") : "");
  return (neg ? "−" : sign ? "+" : "") + out;
}
export const fmtWei = (raw) => (raw === null || raw === undefined ? "—" : group(raw.toString()));

// ── Display-only number formatting ───────────────────────────────────────────
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
export function fmtNum(n, dp = 2) {
  return isNum(n) ? n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }) : "—";
}
export function fmtUsd(n, dp = 2) {
  if (!isNum(n)) return "—";
  return (n < 0 ? "−$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
export function fmtUsdCompact(n) {
  if (!isNum(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return fmtUsd(n);
}
export const fmtBps = (n, dp = 2) => (isNum(n) ? fmtNum(n, dp) + " bps" : "—");
export const fmtPct = (n, dp = 2) => (isNum(n) ? fmtNum(n, dp) + "%" : "—");
export const fmtSigned = (n, dp = 2) => (isNum(n) ? (n < 0 ? "−" : "+") + fmtNum(Math.abs(n), dp) : "—");
export const fmtInt = (n) => (isNum(n) ? Math.round(n).toLocaleString("en-US") : "—");
export const fmtDays = (n) => (isNum(n) ? (n < 1 ? fmtNum(n * 24, 1) + " h" : fmtNum(n, n < 10 ? 2 : 1) + " d") : "—");
export const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
export const isHex = (v) => typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v);
export const shortHex = (v, head = 6, tail = 4) =>
  (typeof v === "string" && v.length > head + tail + 2 ? v.slice(0, head) + "…" + v.slice(-tail) : String(v ?? "—"));
export function ago(sec) {
  if (!isNum(sec)) return "—";
  if (sec < 60) return Math.max(0, Math.round(sec)) + " s ago";
  if (sec < 3600) return Math.round(sec / 60) + " min ago";
  return fmtNum(sec / 3600, 1) + " h ago";
}

// ── API client ───────────────────────────────────────────────────────────────
export class ApiError extends Error {
  constructor(kind, status = 0, field = "") { super(kind); this.kind = kind; this.status = status; this.field = field; }
}
async function request(path, init, timeoutMs) {
  if (navigator.onLine === false) throw new ApiError("offline");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, { ...init, signal: ctl.signal, credentials: "omit", cache: "no-store", redirect: "error" });
  } catch (e) {
    throw new ApiError(e && e.name === "AbortError" ? "timeout" : "network");
  } finally { clearTimeout(timer); }
  let body = null;
  try { body = await res.json(); } catch (e) { if (res.ok) throw new ApiError("bad_json", res.status); }
  if (!res.ok) {
    const field = body && typeof body.field === "string" ? body.field.slice(0, 40) : "";
    throw new ApiError(res.status === 502 || res.status === 503 ? "upstream" : "http", res.status, field);
  }
  if (body === null || typeof body !== "object") throw new ApiError("bad_json", res.status);
  return body;
}
export const apiGet = (path, timeoutMs = 15000) => request(path, { method: "GET" }, timeoutMs);
export const apiPost = (path, payload, timeoutMs = 15000) =>
  request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }, timeoutMs);

export function describeError(err) {
  const k = err instanceof ApiError ? err.kind : "network";
  return {
    offline: ["You are offline", "No request was sent. Figures shown are the last ones received."],
    timeout: ["The data service did not answer", "The request timed out after 15 seconds."],
    upstream: ["Upstream data unavailable", "The RPC or a quote venue failed. Nothing is shown rather than an estimate."],
    bad_json: ["Unreadable response", "The data service returned something that is not valid JSON."],
    http: ["Request rejected", err.field ? "Field not accepted: " + err.field + "." : "The data service refused the request (HTTP " + (err.status || "?") + ")."],
    network: ["Data service unreachable", "Could not connect to the quote service on this host."],
  }[k];
}

/**
 * Polling store for /api/snapshot.
 * status: loading → ok | stale | error. `stale` keeps the last good data on screen and says so;
 * nothing is ever replaced by a placeholder number.
 */
export function createSnapshotStore(intervalMs = 30000) {
  const subs = new Set();
  const state = { status: "loading", data: null, error: null, receivedAt: 0 };
  let timer = 0, inflight = null;
  const emit = () => subs.forEach((fn) => fn(state));
  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const data = await apiGet("/api/snapshot");
        if (!Number.isSafeInteger(data.blockNumber) || !Array.isArray(data.spreads)) throw new ApiError("bad_json");
        state.data = data; state.error = null; state.receivedAt = Date.now();
        state.status = data.stale ? "stale" : "ok";
      } catch (e) {
        state.error = e;
        state.status = state.data ? "stale" : "error";
      } finally { inflight = null; emit(); }
    })();
    return inflight;
  }
  function schedule() {
    clearInterval(timer);
    if (!document.hidden) timer = setInterval(refresh, intervalMs);
  }
  document.addEventListener("visibilitychange", () => { schedule(); if (!document.hidden) refresh(); });
  window.addEventListener("online", refresh);
  window.addEventListener("offline", () => { state.error = new ApiError("offline"); if (state.data) state.status = "stale"; emit(); });
  return {
    state, refresh,
    subscribe(fn) { subs.add(fn); fn(state); return () => subs.delete(fn); },
    start() { schedule(); return refresh(); },
  };
}

// ── Theme, clipboard ─────────────────────────────────────────────────────────
export function bindThemeToggle(btn) {
  const root = document.documentElement;
  const sync = () => {
    const dark = root.getAttribute("data-theme") !== "light";
    btn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
    btn.setAttribute("aria-pressed", String(!dark));
  };
  btn.addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem("qrfq-theme", next); } catch (e) { /* not persisted */ }
    sync();
  });
  sync();
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall through */ }
  const ta = h("textarea", { class: "sr-only", readonly: true, "aria-hidden": "true" });
  ta.value = text; document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}
/** A small "Copy" button. `getText` is read at click time. */
export function copyButton(getText, label = "Copy") {
  const btn = h("button", { type: "button", class: "btn btn-secondary btn-sm copy-btn" }, label);
  btn.addEventListener("click", async () => {
    const ok = await copyText(String(getText()));
    btn.textContent = ok ? "Copied" : "Copy failed";
    btn.dataset.copied = String(ok);
    setTimeout(() => { btn.textContent = label; delete btn.dataset.copied; }, 1600);
  });
  return btn;
}
export function codeBlock(title, text, { wrap = false } = {}) {
  return h("div", { class: "code" + (wrap ? " code--wrap" : "") },
    h("div", { class: "code-head" }, h("span", null, title), copyButton(() => text)),
    h("pre", { tabindex: "0" }, text));
}
export function applyBrand(root = document) {
  $$("[data-brand]", root).forEach((el) => { el.textContent = BRAND.name; });
}

// ── EIP-6963 wallet discovery ────────────────────────────────────────────────
/** Calls `onChange(list)` whenever a provider announces itself. Wallet-supplied strings are untrusted. */
export function discoverWallets(onChange) {
  const found = new Map();
  window.addEventListener("eip6963:announceProvider", (ev) => {
    const d = ev.detail;
    if (!d || !d.info || !d.provider || typeof d.provider.request !== "function") return;
    const uuid = String(d.info.uuid || d.info.rdns || d.info.name).slice(0, 80);
    found.set(uuid, {
      uuid,
      name: String(d.info.name || "Wallet").slice(0, 40),
      rdns: String(d.info.rdns || "").slice(0, 80),
      icon: typeof d.info.icon === "string" && /^data:image\//.test(d.info.icon) && d.info.icon.length < 200000 ? d.info.icon : "",
      provider: d.provider,
    });
    onChange(Array.from(found.values()));
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  // Legacy single-injection fallback, only when nothing announces itself.
  setTimeout(() => {
    if (found.size === 0 && window.ethereum && typeof window.ethereum.request === "function") {
      found.set("legacy", { uuid: "legacy", name: "Browser wallet", rdns: "", icon: "", provider: window.ethereum });
      onChange(Array.from(found.values()));
    }
  }, 400);
}

// ── ABI helpers (hand-rolled: the page has zero dependencies) ────────────────
export const word = (v) => BigInt(v).toString(16).padStart(64, "0");
export const addrWord = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
export function words(hex) {
  const body = hex.replace(/^0x/, "");
  const out = [];
  for (let i = 0; i + 64 <= body.length; i += 64) out.push(BigInt("0x" + body.slice(i, i + 64)));
  return out;
}

// ── Line chart ───────────────────────────────────────────────────────────────
/**
 * cfg: { ariaLabel, width, height, x:{min,max,ticks,fmt,title}, y:{min,max,ticks,fmt,title},
 *        series:[{name, cls, fn:(x)=>y}], samples:[x…] (hover stops),
 *        observations:[{x,y,label}], tip:(x)=>({title, rows:[[label,value]…]}) }
 * Pointer: crosshair snaps to the nearest sample. Keyboard: focus the chart, then ← → Home End.
 */
export function lineChart(container, cfg) {
  if (container._chartRO) container._chartRO.disconnect();
  let lastW = 0;
  const draw = () => { lastW = container.clientWidth; drawChart(container, cfg, lastW); };
  draw();
  if (typeof ResizeObserver === "function") {          // redraw at true pixel size so labels never shrink
    container._chartRO = new ResizeObserver(() => { if (Math.abs(container.clientWidth - lastW) > 8) draw(); });
    container._chartRO.observe(container);
  }
}
function drawChart(container, cfg, boxW) {
  const W = boxW >= 260 ? Math.round(boxW) : cfg.width || 640, narrow = W < 480;
  const H = narrow ? Math.min(cfg.height || 300, 240) : cfg.height || 300;
  const xTicks = narrow ? cfg.x.ticks.filter((_, i, a) => i % 2 === 0 || i === a.length - 1) : cfg.x.ticks;
  const m = { l: 44, r: 16, t: 28, b: 40 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const X = (v) => m.l + ((v - cfg.x.min) / (cfg.x.max - cfg.x.min)) * iw;
  const Y = (v) => m.t + ih - ((Math.min(Math.max(v, cfg.y.min), cfg.y.max) - cfg.y.min) / (cfg.y.max - cfg.y.min)) * ih;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": cfg.ariaLabel, tabindex: "0", focusable: "true" });

  for (const t of cfg.y.ticks) {
    svg.append(s("line", { class: "chart-grid", x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t) }),
      s("text", { class: "chart-axis-text", x: m.l - 8, y: Y(t) + 4, "text-anchor": "end" }, cfg.y.fmt(t)));
  }
  for (const t of xTicks) {
    svg.append(s("line", { class: "chart-grid", x1: X(t), x2: X(t), y1: m.t + ih, y2: m.t + ih + 4 }),
      s("text", { class: "chart-axis-text", x: X(t), y: m.t + ih + 18, "text-anchor": "middle" }, cfg.x.fmt(t)));
  }
  svg.append(s("text", { class: "chart-axis-title", x: W - m.r, y: H - 4, "text-anchor": "end" }, cfg.x.title),
    s("text", { class: "chart-axis-title", x: 0, y: 11, "text-anchor": "start" }, cfg.y.title));

  const N = 64;
  for (const ser of cfg.series) {
    let d = "";
    for (let i = 0; i <= N; i++) {
      const xv = cfg.x.min + ((cfg.x.max - cfg.x.min) * i) / N;
      d += (i ? "L" : "M") + X(xv).toFixed(1) + " " + Y(ser.fn(xv)).toFixed(1);
    }
    svg.append(s("path", { class: "chart-line " + ser.cls, d }));
  }
  for (const o of cfg.observations || []) {
    svg.append(s("circle", { class: "chart-point--obs", cx: X(o.x), cy: Y(o.y), r: 4 }, s("title", null, o.label)));
  }

  const cross = s("line", { class: "chart-cross", y1: m.t, y2: m.t + ih, visibility: "hidden" });
  const marks = cfg.series.map(() => s("circle", { class: "chart-point", r: 3.5, visibility: "hidden" }));
  const hit = s("rect", { class: "chart-hit", x: m.l, y: m.t, width: iw, height: ih });
  svg.append(cross, ...marks, hit);
  const tip = h("div", { class: "chart-tip", role: "status", "aria-live": "polite", hidden: true });
  mount(container, svg, tip);
  container.classList.add("chart");

  let idx = -1;
  function show(i) {
    idx = Math.max(0, Math.min(cfg.samples.length - 1, i));
    const xv = cfg.samples[idx], px = X(xv);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
    cfg.series.forEach((ser, k) => {
      marks[k].setAttribute("cx", px); marks[k].setAttribute("cy", Y(ser.fn(xv))); marks[k].setAttribute("visibility", "visible");
    });
    const t = cfg.tip(xv);
    mount(tip, h("div", { class: "chart-tip-title" }, t.title),
      t.rows.map(([k, v]) => h("div", { class: "chart-tip-row" }, h("span", null, k), h("span", { class: "num" }, v))));
    tip.hidden = false;
    const box = container.getBoundingClientRect(), scale = box.width / W;
    const left = px * scale + 12, tw = tip.offsetWidth;
    tip.style.left = Math.round(left + tw > box.width ? px * scale - tw - 12 : left) + "px";
    tip.style.top = Math.round(m.t * scale) + "px";
  }
  function hide() { idx = -1; cross.setAttribute("visibility", "hidden"); marks.forEach((c) => c.setAttribute("visibility", "hidden")); tip.hidden = true; }
  function nearest(clientX) {
    const box = svg.getBoundingClientRect();
    const xv = cfg.x.min + (((clientX - box.left) / box.width) * W - m.l) / iw * (cfg.x.max - cfg.x.min);
    let best = 0;
    cfg.samples.forEach((sx, i) => { if (Math.abs(sx - xv) < Math.abs(cfg.samples[best] - xv)) best = i; });
    return best;
  }
  hit.addEventListener("pointermove", (e) => show(nearest(e.clientX)));
  hit.addEventListener("pointerdown", (e) => show(nearest(e.clientX)));
  hit.addEventListener("pointerleave", () => { if (document.activeElement !== svg) hide(); });
  svg.addEventListener("focus", () => { if (idx < 0) show(Math.floor(cfg.samples.length / 2)); });
  svg.addEventListener("blur", hide);
  svg.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (step) { show((idx < 0 ? 0 : idx) + step); e.preventDefault(); }
    else if (e.key === "Home") { show(0); e.preventDefault(); }
    else if (e.key === "End") { show(cfg.samples.length - 1); e.preventDefault(); }
    else if (e.key === "Escape") hide();
  });
}
