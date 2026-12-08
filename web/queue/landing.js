import {
  BRAND, h, s, $, mount, stateBlock, skeletonRows, quotePayout, discountCbpForApr, aprPctForDiscount,
  toBig, parseUnits, fmtUnits, fmtWei, fmtNum, fmtUsd, fmtUsdCompact, fmtPct, fmtSigned, fmtInt, fmtDays,
  shortHex, ago, apiGet, describeError, createSnapshotStore, bindThemeToggle, copyButton, codeBlock, applyBrand,
  CBP_DENOM, PROTOCOL_FEE_CBP,
} from "./core.js";

const MODEL_APR = 10;                       // % — the modelled maker target, stated wherever it is used
const store = createSnapshotStore(30000);
const num = (text, cls = "") => h("span", { class: ("num " + cls).trim() }, text);
const sub = (text) => h("span", { class: "cell-sub" }, text);

// ── Banner + source line ─────────────────────────────────────────────────────
function renderStatus(st) {
  const banner = $("#banner"), line = $("#source-line");
  if (st.status === "error" || (st.status === "stale" && st.error)) {
    const [title, detail] = describeError(st.error);
    const retry = h("button", { type: "button", class: "btn btn-secondary btn-sm", on: { click: () => store.refresh() } }, "Retry");
    mount(banner, h("strong", null, title + "."), h("span", { class: "muted" },
      st.data ? "Showing figures received " + ago((Date.now() - st.receivedAt) / 1000) + ". " + detail : detail), retry);
    banner.hidden = false;
  } else if (st.status === "stale") {
    mount(banner, h("strong", null, "Upstream data is stale."), h("span", { class: "muted" },
      "The data service is serving its last good snapshot while a source recovers."));
    banner.hidden = false;
  } else banner.hidden = true;

  const d = st.data;
  if (!d) { line.textContent = st.status === "loading" ? "Connecting to the data service." : "No live data. Figures are withheld rather than estimated."; return; }
  const src = d.sources || {};
  line.textContent = [
    "Ethereum block " + fmtInt(d.blockNumber),
    "received " + ago((Date.now() - st.receivedAt) / 1000),
    "RPC " + String(src.rpc || "—").slice(0, 12),
    "CoW " + String(src.cow || "—").slice(0, 8),
    "KyberSwap " + String(src.kyber || "—").slice(0, 8),
    "ETH " + fmtUsd(d.ethUsd),
  ].join("  ·  ");
}

// ── Ticker ───────────────────────────────────────────────────────────────────
function renderTicker(d) {
  const set = (id, main, subText) => { mount($("#" + id), main); $("#" + id + "-sub").textContent = subText; };
  if (!d) { ["tk-lido", "tk-etherfi", "tk-aave", "tk-tvl"].forEach((id) => set(id, "—", "unavailable")); return; }
  const q = d.queues || {}, lido = q.lido || {}, ef = q.etherfi || {}, aave = d.aave || {}, p = d.onchainProbe || {};
  set("tk-lido", fmtUsdCompact(lido.unfinalizedUsd), fmtInt(lido.pendingCount) + " requests, " + fmtNum(lido.unfinalizedStETH, 0) + " stETH");
  set("tk-etherfi", fmtInt(ef.pendingCount), "estimated wait " + fmtDays(ef.estWaitDays));
  set("tk-aave", fmtPct(aave.WETH && aave.WETH.supplyAprPct, 3), "supply APR; USDC " + fmtPct(aave.USDC && aave.USDC.supplyAprPct, 3));
  const zero = p.probed === true && p.tvlUsd === 0;
  set("tk-tvl", [zero ? h("span", { class: "dot dot--verified", title: "Read on-chain" }) : null, p.probed ? fmtUsd(p.tvlUsd) : "—"],
    p.probed ? "ETH, WETH, USDC balances at block " + fmtInt(d.blockNumber) : "balance probe unavailable");
}

// ── Hero ticket: a real pending request priced as a bill ─────────────────────
let ticketIdx = 0, ticketList = [];
function renderTicket(d) {
  ticketList = d ? (d.pendingNfts || []).filter((n) => toBig(n.safeFaceWei) && Number.isFinite(n.estRemainingDays)) : [];
  const prev = $("#ticket-prev"), next = $("#ticket-next");
  if (!ticketList.length) {
    $("#ticket-title").textContent = "No pending request to show";
    $("#ticket-sub").textContent = d ? "The queue tape is empty at this block." : "The live queue could not be read.";
    mount($("#ticket-body"), stateBlock("empty", "Nothing priced", "A ticket is shown here only when it is read from the chain."));
    $("#ticket-count").textContent = "0/0"; prev.disabled = next.disabled = true;
    return;
  }
  ticketIdx = ((ticketIdx % ticketList.length) + ticketList.length) % ticketList.length;
  const n = ticketList[ticketIdx];
  const face = toBig(n.safeFaceWei), days = Math.max(n.estRemainingDays, 0.01);
  const cbp = discountCbpForApr(MODEL_APR, days);
  const p = quotePayout(face, cbp);
  $("#ticket-title").textContent = String(n.protocol).slice(0, 24) + " #" + fmtInt(n.tokenId).replace(/,/g, "");
  $("#ticket-sub").textContent = (n.isFinalized ? "Finalised" : "Unfinalised") + ", queue rank " + fmtInt(n.queueRank) + ", owner " + shortHex(String(n.owner));
  $("#ticket-count").textContent = (ticketIdx + 1) + "/" + ticketList.length;
  prev.disabled = next.disabled = ticketList.length < 2;
  const sym = String(n.payoutSymbol || "WETH").slice(0, 8);
  mount($("#ticket-body"),
    h("dl", { class: "kv" },
      h("div", { class: "kv-row" }, h("dt", null, "Face value"), h("dd", null, num(fmtUnits(face, 18, 6) + " ETH"))),
      h("div", { class: "kv-row" }, h("dt", null, "Estimated maturity"), h("dd", null, num(fmtDays(n.estRemainingDays)))),
      h("div", { class: "kv-row" }, h("dt", null, "Maker discount, modelled"), h("dd", null, num("−" + fmtNum(Number(cbp) / 100, 2) + " bps"))),
      h("div", { class: "kv-row" }, h("dt", null, "Protocol fee"), h("dd", null, num("−" + fmtNum(Number(PROTOCOL_FEE_CBP) / 100, 2) + " bps")))),
    h("div", { class: "ticket-total" },
      h("span", { class: "label" }, "Proceeds today"),
      h("span", { class: "ticket-figure num" }, fmtUnits(p.seller, 18, 6), h("small", null, sym)),
      h("span", { class: "ticket-wei num" }, fmtWei(p.seller) + " wei")),
    h("p", { class: "ticket-note" }, "Waiting " + fmtDays(n.estRemainingDays) + " for the queue instead pays ", num(fmtUnits(face - p.seller, 18, 6) + " ETH"), " more.",
      n.slashCapped ? " Face is capped after a negative rebase." : ""));
  $("#ticket-foot").textContent = "Live request at block " + fmtInt(d.blockNumber) + ". Bid modelled at a " + MODEL_APR +
    "% maker APR target; no makers are live before launch.";
}

// ── Proof table ──────────────────────────────────────────────────────────────
function diffCell(r) {
  if (r.quality === "live" && Number.isFinite(r.sellerSavingsBps)) {
    const pos = r.sellerSavingsBps > 0;
    return h("td", { class: "r" }, num(fmtSigned(r.sellerSavingsBps, 2), pos ? "diff-pos" : "diff-neg"),
      sub(pos ? fmtSigned(r.sellerSavingsUsd, 2).replace(/^([+−])/, "$1$") + " kept by seller" : "DEX route pays " + fmtUsd(Math.abs(r.sellerSavingsUsd)) + " more"));
  }
  if (r.quality === "outlier") return h("td", { class: "r" }, h("span", { class: "muted" }, "Not comparable"), sub("no liquid DEX route at this size"));
  return h("td", { class: "r" }, h("span", { class: "muted" }, "—"), sub("venue quote unavailable"));
}
function renderProof(d, st) {
  const body = $("#proof-body");
  if (!d) {
    if (st.status === "loading") return mount(body, skeletonRows(6, 8));
    const [title, detail] = describeError(st.error);
    return mount(body, h("tr", null, h("td", { colspan: "8", class: "wrap-cell" }, stateBlock("error", title, detail,
      [h("button", { type: "button", class: "btn btn-secondary btn-sm", on: { click: () => store.refresh() } }, "Retry")]))));
  }
  const bps = (v) => (Number.isFinite(v) ? fmtNum(v, 2) : "—");
  mount(body, d.spreads.map((r) => h("tr", { class: r.quality === "outlier" ? "is-flagged" : "" },
    h("th", { scope: "row", class: "route-name" }, String(r.label).slice(0, 40)),
    h("td", { class: "r" }, num(fmtUsdCompact(r.notionalUsd))),
    h("td", { class: "r" }, num(fmtDays(r.waitDays))),
    h("td", { class: "r" }, num(bps(r.cowDiscountBps))),
    h("td", { class: "r" }, num(bps(r.kyberDiscountBps))),
    h("td", { class: "r" }, num(bps(r.bestSpotBps)), sub(r.quality === "outlier" ? "quote above 5%" : String(r.bestSpotVenue || "—").slice(0, 16))),
    h("td", { class: "r" }, num(bps(r.rfqAllInBps)), sub("maker " + bps(r.rfqMakerBps) + " + fee " + bps(r.rfqFeeBps))),
    diffCell(r))));
}

// ── Estimator ────────────────────────────────────────────────────────────────
const est = { asset: null, t: 0.5, apr: MODEL_APR, assets: [] };
const toUnits = (raw, dec) => Number(raw) / 10 ** dec;                    // display-only
const lerp = (a, b, t) => a + (b - a) * t;
function sizeAt(a, t) {                                                    // log slider → size, 2 significant digits
  const v = Math.exp(lerp(Math.log(a.min), Math.log(a.max), t));
  const mag = 10 ** (Math.floor(Math.log10(v)) - 1);
  return Math.min(a.max, Math.max(a.min, Math.round(v / mag) * mag));
}
const tFor = (a, size) => (Math.log(size) - Math.log(a.min)) / (Math.log(a.max) - Math.log(a.min));
function interp(points, size, key) {                                       // points sorted by size
  if (size <= points[0].size) return points[0][key];
  for (let i = 1; i < points.length; i++) {
    if (size <= points[i].size) return lerp(points[i - 1][key], points[i][key], (size - points[i - 1].size) / (points[i].size - points[i - 1].size));
  }
  return points[points.length - 1][key];
}
function buildAssets(d) {
  const by = new Map();
  for (const r of d.spreads) {
    const amountIn = toBig(r.amountInRaw), navOut = toBig(r.navOutRaw);
    if (!amountIn || !navOut || !Number.isInteger(r.inDecimals) || !Number.isInteger(r.outDecimals)) continue;
    const key = String(r.asset).slice(0, 16);
    if (!by.has(key)) by.set(key, { asset: key, out: String(r.outSymbol).slice(0, 8), inDec: r.inDecimals, outDec: r.outDecimals, amountIn, navOut, all: [], live: [] });
    const a = by.get(key), pt = { size: toUnits(amountIn, r.inDecimals), days: r.waitDays, bps: r.bestSpotBps, venue: String(r.bestSpotVenue || "").slice(0, 16) };
    a.all.push(pt);
    if (r.quality === "live" && Number.isFinite(r.bestSpotBps)) a.live.push(pt);
  }
  return Array.from(by.values()).map((a) => {
    a.all.sort((x, y) => x.size - y.size); a.live.sort((x, y) => x.size - y.size);
    const hi = a.all[a.all.length - 1].size, lo = a.all[0].size;
    a.max = hi === lo ? hi * 5 : hi; a.min = lo / 10;
    return a;
  });
}
function renderEstimator(d) {
  const out = $("#est-out");
  if (!d) {
    mount($("#est-receive"), "—"); $("#est-receive-wei").textContent = "";
    mount($("#est-kv")); mount($("#est-verdict"), stateBlock("empty", "No live prices", "The estimator runs only on quotes read in this session."));
    return;
  }
  est.assets = buildAssets(d);
  if (!est.assets.length) return;
  if (!est.assets.some((a) => a.asset === est.asset)) { est.asset = est.assets[0].asset; est.t = tFor(est.assets[0], est.assets[0].all[0].size); }
  const a = est.assets.find((x) => x.asset === est.asset);

  // asset radio group (roving tabindex)
  mount($("#est-assets"), est.assets.map((x) => h("button", {
    type: "button", role: "radio", "aria-checked": String(x.asset === a.asset), tabindex: x.asset === a.asset ? "0" : "-1",
    on: { click: () => { est.asset = x.asset; est.t = tFor(x, x.all[0].size); renderEstimator(store.state.data); $("#est-assets [aria-checked=true]").focus(); } },
  }, x.asset)));
  mount($("#est-presets"), a.all.map((pt) => h("button", { type: "button", class: "btn btn-secondary btn-sm",
    on: { click: () => { est.t = tFor(a, pt.size); renderEstimator(store.state.data); } } }, fmtInt(pt.size) + " " + a.asset)));

  const size = sizeAt(a, est.t);
  const slider = $("#est-size");
  slider.value = String(Math.round(est.t * 1000));
  slider.setAttribute("aria-valuetext", fmtInt(size) + " " + a.asset);
  $("#est-size-out").textContent = fmtInt(size) + " " + a.asset;
  const liveLo = a.live.length ? a.live[0].size : null, liveHi = a.live.length ? a.live[a.live.length - 1].size : null;
  $("#est-size-hint").textContent = !a.live.length ? "No tradable DEX quote exists for " + a.asset + " at any sampled size."
    : liveLo === liveHi ? "A DEX quote exists at " + fmtInt(liveLo) + " " + a.asset + " only."
    : "DEX quotes sampled at " + fmtInt(liveLo) + " and " + fmtInt(liveHi) + " " + a.asset + "; interpolated between them.";

  // exact proceeds
  const amountRaw = parseUnits(String(size), a.inDec);
  const face = (amountRaw * a.navOut) / a.amountIn;
  const days = interp(a.all, size, "days");
  const cbp = discountCbpForApr(est.apr, days);
  const p = quotePayout(face, cbp);
  const price = a.out === "USDC" ? 1 : d.ethUsd;
  mount($("#est-receive"), fmtUnits(p.seller, a.outDec, 6), h("small", null, a.out));
  $("#est-receive-wei").textContent = fmtWei(p.seller) + (a.outDec === 18 ? " wei" : " base units") + "  ·  " + fmtUsd(toUnits(p.seller, a.outDec) * price);

  const aaveBase = a.out === "USDC" ? d.aave.USDC.supplyAprPct : d.aave.WETH.supplyAprPct;
  const realised = aprPctForDiscount(cbp, days);
  const rows = [
    ["Face at net asset value", fmtUnits(face, a.outDec, 6) + " " + a.out],
    ["Maker discount, " + fmtNum(Number(cbp) / 100, 2) + " bps", "−" + fmtUnits(face - p.gross, a.outDec, 6) + " " + a.out],
    ["Protocol fee, 2.00 bps", "−" + fmtUnits(p.fee, a.outDec, 6) + " " + a.out],
    ["Queue wait avoided", fmtDays(days)],
    ["Implied maker APR", fmtPct(realised, 2) + ", " + fmtSigned(realised - aaveBase, 2) + " pts over Aave " + fmtPct(aaveBase, 2)],
  ];

  let verdict;
  const inRange = a.live.length && size >= liveLo * 0.995 && size <= liveHi * 1.005;
  if (inRange) {
    const dexBps = interp(a.live, size, "bps");
    const dexOut = (face * (CBP_DENOM - BigInt(Math.round(dexBps * 100)))) / CBP_DENOM;
    const diff = p.seller - dexOut, usd = toUnits(diff, a.outDec) * price;
    const venue = a.live.length === 1 || size === liveLo ? a.live[0].venue : "interpolated";
    rows.push(["Best DEX route, " + fmtNum(dexBps, 2) + " bps (" + venue + ")", fmtUnits(dexOut, a.outDec, 6) + " " + a.out]);
    verdict = diff > 0n
      ? stateBlock("ok", "Seller keeps " + fmtUnits(diff, a.outDec, 6) + " " + a.out + " more than on the best DEX route",
          [num(fmtSigned(usd, 2).replace(/^([+−])/, "$1$")), " at this size, on a modelled bid."])
      : stateBlock("empty", "The DEX route pays more at this size",
          ["Selling on the DEX returns ", num(fmtUnits(-diff, a.outDec, 6) + " " + a.out), " (", num(fmtUsd(Math.abs(usd))), ") more. Use the DEX."]);
  } else {
    verdict = stateBlock("empty", "No DEX comparison at this size",
      a.live.length ? "No venue was quoted at this size, so no saving is claimed. Choose a sampled size to compare."
        : "Venue quotes for " + a.asset + " exceeded 5% of value and are not treated as tradable prices.");
  }
  mount($("#est-kv"), rows.map(([k, v]) => h("div", { class: "kv-row" }, h("dt", null, k), h("dd", null, num(v)))));
  mount($("#est-verdict"), verdict);
  out.dataset.asset = a.asset;
}
function initEstimator() {
  $("#est-size").addEventListener("input", (e) => { est.t = Number(e.target.value) / 1000; renderEstimator(store.state.data); });
  $("#est-apr").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    const ok = Number.isFinite(v) && v >= 2 && v <= 40;
    e.target.setAttribute("aria-invalid", String(!ok));
    if (ok) { est.apr = v; renderEstimator(store.state.data); }
  });
  $("#est-form").addEventListener("submit", (e) => e.preventDefault());
  $("#est-assets").addEventListener("keydown", (e) => {
    const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!dir || !est.assets.length) return;
    e.preventDefault();
    const i = est.assets.findIndex((x) => x.asset === est.asset);
    const nxt = est.assets[(i + dir + est.assets.length) % est.assets.length];
    est.asset = nxt.asset; est.t = tFor(nxt, nxt.all[0].size);
    renderEstimator(store.state.data);
    $("#est-assets [aria-checked=true]").focus();
  });
}

// ── Settlement flow diagram ──────────────────────────────────────────────────
const FLOW_NODES = () => [
  ["Seller", "holds a queue ticket"],
  [BRAND.name + " singleton", "$0 TVL: holds nothing"],
  ["AaveV3MakerVault", "the maker's own vault"],
  ["Aave v3", "maker capital at rest"],
  ["Instant settlement", "seller paid, ticket delivered"],
];
const FLOW_EDGES = ["ticket + signed bid", "callback: amount due", "withdraw, same block", "payout to seller, fee out"];
function arrowHead(x, y, dir) {
  return s("path", { class: "flow-head", d: dir === "right" ? `M${x} ${y}l-7 -4v8z` : `M${x} ${y}l-4 -7h8z` });
}
function renderFlow() {
  const wide = window.matchMedia("(min-width: 860px)").matches;
  const nodes = FLOW_NODES();
  const label = "Settlement sequence: " + nodes.map((n) => n[0]).join(", then ") + ". All steps occur in one transaction.";
  let svg;
  if (wide) {
    const W = 1120, nw = 184, nh = 68, gap = (W - nodes.length * nw) / (nodes.length - 1), y = 16;
    svg = s("svg", { viewBox: `0 0 ${W} 178`, role: "img", "aria-label": label });
    nodes.forEach(([name, role], i) => {
      const x = i * (nw + gap);
      svg.append(s("rect", { class: "flow-node" + (i === 1 ? " flow-node--hub" : ""), x: x + 0.5, y: y + 0.5, width: nw - 1, height: nh - 1, rx: 4 }),
        s("text", { class: "flow-name", x: x + 14, y: y + 29 }, name), s("text", { class: "flow-role", x: x + 14, y: y + 48 }, role));
      if (i < nodes.length - 1) {
        const x1 = x + nw, x2 = x + nw + gap, cy = y + nh / 2, cx = (x1 + x2) / 2;
        svg.append(s("path", { class: "flow-edge", d: `M${x1} ${cy}H${x2 - 6}` }), arrowHead(x2, cy, "right"),
          s("circle", { class: "flow-step-bg", cx, cy, r: 10 }), s("text", { class: "flow-step", x: cx, y: cy + 4, "text-anchor": "middle" }, String(i + 1)),
          s("text", { class: "flow-cap", x: cx, y: y + nh + 22, "text-anchor": "middle" }, FLOW_EDGES[i]));
      }
    });
    svg.append(s("path", { class: "flow-bracket", d: `M0.5 128v14h${W - 1}v-14` }),
      s("text", { class: "flow-cap", x: W / 2, y: 166, "text-anchor": "middle" },
        "One transaction. It reverts in full if the seller would receive less than minSellerPayout."));
  } else {
    const W = 340, nw = 250, nh = 60, step = 108, x = 8;
    svg = s("svg", { viewBox: `0 0 ${W} ${(nodes.length - 1) * step + nh + 44}`, role: "img", "aria-label": label });
    nodes.forEach(([name, role], i) => {
      const y = i * step + 4;
      svg.append(s("rect", { class: "flow-node" + (i === 1 ? " flow-node--hub" : ""), x: x + 0.5, y: y + 0.5, width: nw - 1, height: nh - 1, rx: 4 }),
        s("text", { class: "flow-name", x: x + 14, y: y + 26 }, name), s("text", { class: "flow-role", x: x + 14, y: y + 44 }, role));
      if (i < nodes.length - 1) {
        const cx = x + 32, y1 = y + nh, y2 = y + step, cy = (y1 + y2) / 2;
        svg.append(s("path", { class: "flow-edge", d: `M${cx} ${y1}V${y2 - 6}` }), arrowHead(cx, y2, "down"),
          s("circle", { class: "flow-step-bg", cx, cy, r: 10 }), s("text", { class: "flow-step", x: cx, y: cy + 4, "text-anchor": "middle" }, String(i + 1)),
          s("text", { class: "flow-cap", x: cx + 20, y: cy + 4 }, FLOW_EDGES[i]));
      }
    });
    const by = (nodes.length - 1) * step + nh + 12;
    svg.append(s("path", { class: "flow-bracket", d: `M${W - 40} 4h14V${by - 8}h-14` }),
      s("text", { class: "flow-cap", x: x, y: by + 16 }, "One transaction; it reverts in full on any failure."));
  }
  mount($("#flow-svg"), svg);
}

// ── Maker snippets (tabs) ────────────────────────────────────────────────────
function initSnippets() {
  const origin = /^https?:\/\/[A-Za-z0-9.\-:\[\]]+$/.test(location.origin) ? location.origin : "http://127.0.0.1:8788";
  const snippets = {
    curl: ["Price and sign one bid (demo service)",
      "curl -s -X POST " + origin + "/api/quote \\\n  -H 'Content-Type: application/json' \\\n" +
      "  -d '{\"adapter\":\"lido\",\"faceWei\":\"1000000000000000000000\",\"waitDays\":3.5,\"targetApy\":10}'"],
    py: ["Quote from live Lido and Aave state",
      "# Signs with public Anvil test key #0. Simulation only; never a mainnet key.\n" +
      "python scripts/queue_quoter.py --live --target-apy 10 --wait-days 3.5 --max-eth 1000 --demo-key"],
  };
  const tabs = { curl: $("#snip-tab-curl"), py: $("#snip-tab-py") }, panel = $("#snip-panel");
  function select(key, focus) {
    for (const [k, t] of Object.entries(tabs)) { t.setAttribute("aria-selected", String(k === key)); t.tabIndex = k === key ? 0 : -1; }
    panel.setAttribute("aria-labelledby", tabs[key].id);
    mount(panel, codeBlock(snippets[key][0], snippets[key][1]));
    if (focus) tabs[key].focus();
  }
  tabs.curl.addEventListener("click", () => select("curl"));
  tabs.py.addEventListener("click", () => select("py"));
  $("#snip-tabs").addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); select(tabs.curl.getAttribute("aria-selected") === "true" ? "py" : "curl", true); }
  });
  select("curl");
}

// ── Access form: nothing is transmitted in this build ────────────────────────
function initAccessForm() {
  const form = $("#access-form"), result = $("#access-result");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const org = $("#af-org"), email = $("#af-email"), size = $("#af-size");
    const orgOk = org.value.trim().length > 1;
    const emailOk = /^[^\s@]{1,64}@[^\s@]{1,80}\.[^\s@]{2,24}$/.test(email.value.trim());
    org.setAttribute("aria-invalid", String(!orgOk)); email.setAttribute("aria-invalid", String(!emailOk));
    $("#af-email-err").hidden = emailOk;
    if (!orgOk) return org.focus();
    if (!emailOk) return email.focus();
    const text = "Access request: " + BRAND.name + "\nOrganisation: " + org.value.trim() + "\nEmail: " + email.value.trim() +
      "\nTypical ticket size: " + size.value;
    const actions = [copyButton(() => text, "Copy request")];
    if (BRAND.intakeEmail) actions.push(h("a", { class: "btn btn-secondary btn-sm",
      href: "mailto:" + BRAND.intakeEmail + "?subject=" + encodeURIComponent("Access request") + "&body=" + encodeURIComponent(text) }, "Open in mail"));
    mount(result, stateBlock("empty", "Request prepared, not sent",
      "This pre-launch build has no intake endpoint, so nothing left your browser. Copy the request and send it to your contact at the team.", actions));
  });
}

// ── Audit summary ────────────────────────────────────────────────────────────
async function loadAudit() {
  try {
    const a = await apiGet("/api/audit");
    const v2 = a.auditV2 && Array.isArray(a.auditV2.findings) ? a.auditV2.findings : null;
    if (!v2) return;
    const open = v2.filter((f) => f.status === "OPEN");
    const count = (sev) => open.filter((f) => f.sev === sev).length;
    const parts = [["HIGH", "High"], ["MEDIUM", "Medium"], ["LOW", "Low"], ["INFO", "Info"]].map(([k, l]) => [count(k), l]).filter(([n]) => n > 0).map(([n, l]) => n + " " + l);
    const blocking = count("HIGH") + count("MEDIUM");
    $("#ver-open-text").textContent = open.length
      ? "Second audit: " + open.length + " findings open (" + parts.join(", ") + "). " +
        (blocking ? "The High and Medium items block launch." : "None is High or Medium.") + " The fixes have not had an external audit."
      : "Second audit: no open findings. The fixes have not had an external audit.";
  } catch (e) { /* static text stays */ }
}

// ── Boot ─────────────────────────────────────────────────────────────────────
applyBrand();
document.title = BRAND.name + " — same-day settlement for Ethereum withdrawal queues";
bindThemeToggle($("#theme-toggle"));
initEstimator(); initSnippets(); initAccessForm(); renderFlow();
window.matchMedia("(min-width: 860px)").addEventListener("change", renderFlow);
$("#ticket-prev").addEventListener("click", () => { ticketIdx--; renderTicket(store.state.data); });
$("#ticket-next").addEventListener("click", () => { ticketIdx++; renderTicket(store.state.data); });
store.subscribe((st) => {
  renderStatus(st);
  if (st.status === "loading") return;
  renderTicker(st.data); renderTicket(st.data); renderProof(st.data, st); renderEstimator(st.data);
});
setInterval(() => renderStatus(store.state), 5000);
store.start();
loadAudit();
