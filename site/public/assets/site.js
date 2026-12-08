"use strict";

const RELAY_BASE = "https://relay.ingot.fi";
const SVG_NS = "http://www.w3.org/2000/svg";
const CBP_DENOM = 1_000_000n;
const PROTOCOL_FEE_CBP = 200n;
const WEI_PER_ETH = 10n ** 18n;
const MODEL_APR_PCT = 10;
const DEFAULT_MODEL_DAYS = 9;

const SNIPPETS = {
  curl: `curl -s https://relay.ingot.fi/v1/queues | jq .

curl -s "https://relay.ingot.fi/v1/quote?adapter=0x536def043e8f4C4D717e046EF9ca93E2d1330fF9&stETH=100000000000000000000"`,
  maker: `# Start in $0-risk shadow mode
docker compose -f maker-kit/docker-compose.yml up --build

# Live mode requires a remote SIGNER_URL (never plaintext keys on mainnet)
SIGNER_URL=https://signer.internal/sign RELAY_URL=https://relay.ingot.fi \\
  python scripts/maker_bot.py --live --vault 0xYourVault --recipient 0xYourSafe`,
  sdk: `import { IngotSolverClient, verifySignedQuote } from "@ingot-fi/solver-sdk";

const client = new IngotSolverClient({ relayUrl: "https://relay.ingot.fi" });
const quote = await client.quoteStETH({ adapter, amountWei: 100n * 10n ** 18n });
const ok = await verifySignedQuote(quote, { chainId: 1, verifyingContract });`,
};

const state = {
  ethUsdCents: null,
  ethUsdText: null,
  lidoHeadId: null,
  lidoWaitDays: null,
  assayMode: "sell",
  assayFaceEth: 1000,
  activeTab: "curl",
};

function $(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    Object.entries(attrs).forEach(([k, v]) => {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    });
  }
  return node;
}

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = text;
}

function formatInt(n) {
  return new Intl.NumberFormat("en-US").format(Math.round(n));
}

function formatWeiToEth(wei, decimals) {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const scale = 10n ** BigInt(18 - decimals);
  const truncated = abs / scale;
  const divisor = 10n ** BigInt(decimals);
  const whole = truncated / divisor;
  const wholeStr = whole.toLocaleString("en-US");
  if (decimals === 0) return `${neg ? "-" : ""}${wholeStr}`;
  const frac = (truncated % divisor).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${wholeStr}.${frac}`;
}

function parseEthToWei(raw) {
  const cleaned = String(raw || "").trim().replace(/[,\s_]/g, "");
  if (!/^\d{1,18}(\.\d{0,18})?$/.test(cleaned)) return null;
  const parts = cleaned.split(".");
  const whole = BigInt(parts[0] || "0");
  const fracRaw = (parts[1] || "").slice(0, 18).padEnd(18, "0");
  return whole * WEI_PER_ETH + BigInt(fracRaw);
}

function parseUsdToCents(raw) {
  const cleaned = String(raw || "").trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const parts = cleaned.split(".");
  const whole = BigInt(parts[0] || "0");
  const frac = (parts[1] || "").slice(0, 2).padEnd(2, "0");
  return whole * 100n + BigInt(frac);
}

function formatUsdCompactFromWei(wei, ethUsdCents) {
  if (ethUsdCents === null) return "";
  const cents = (wei * ethUsdCents) / WEI_PER_ETH;
  const dollars = Number(cents) / 100;
  if (!Number.isFinite(dollars)) return "";
  if (dollars >= 1_000_000_000) return `$${(dollars / 1_000_000_000).toFixed(2)}B`;
  if (dollars >= 1_000_000) return `$${(dollars / 1_000_000).toFixed(1)}M`;
  return `$${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(dollars)}`;
}

function formatUsdExactFromWei(wei, ethUsdCents) {
  if (ethUsdCents === null) return "";
  const cents = (wei * ethUsdCents) / WEI_PER_ETH;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, "0");
  return `$${whole.toLocaleString("en-US")}.${frac}`;
}

function quotePayout(faceWei, discountCbp, feeCbp) {
  if (discountCbp < 0n || discountCbp >= CBP_DENOM) return null;
  const gross = (faceWei * (CBP_DENOM - discountCbp)) / CBP_DENOM;
  const fee = feeCbp === 0n ? 0n : (faceWei * feeCbp + CBP_DENOM - 1n) / CBP_DENOM;
  if (fee > gross) return null;
  return { gross, fee, seller: gross - fee };
}

function discountCbpForApr(aprPct, days) {
  if (!Number.isFinite(aprPct) || !Number.isFinite(days) || aprPct <= 0 || days <= 0) return 0n;
  const aprBp = BigInt(Math.round(aprPct * 100));
  const milliDays = BigInt(Math.round(days * 1000));
  const denom = 10_000n * 1000n * 365n;
  const cbp = (aprBp * milliDays * CBP_DENOM + denom / 2n) / denom;
  return cbp > 999_000n ? 999_000n : cbp;
}

function formatFineness(sellerWei, faceWei) {
  if (faceWei <= 0n) return "--";
  const scaled = (sellerWei * 100_000n + faceWei / 2n) / faceWei;
  const whole = scaled / 100n;
  const frac = (scaled % 100n).toString().padStart(2, "0");
  return `${whole.toLocaleString("en-US")}.${frac}`;
}

function setStatusBadge(id, ok, text) {
  const node = $(id);
  if (!node) return;
  node.className = ok ? "status-inline status-inline--ok" : "status-inline";
  const dot = el("span", ok ? "dot dot--verified" : "dot");
  dot.setAttribute("aria-hidden", "true");
  node.replaceChildren(dot, document.createTextNode(text));
}

function bindRadioGroup(rootId, onSelect) {
  const root = $(rootId);
  if (!root) return;
  const buttons = () => Array.from(root.querySelectorAll('[role="radio"]'));
  function activate(btn, moveFocus) {
    buttons().forEach((b) => {
      const on = b === btn;
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    });
    if (moveFocus) btn.focus();
    onSelect(btn.dataset);
  }
  root.addEventListener("click", (e) => {
    const btn = e.target.closest('[role="radio"]');
    if (btn && root.contains(btn)) activate(btn, false);
  });
  root.addEventListener("keydown", (e) => {
    const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const list = buttons();
    const idx = list.findIndex((b) => b.getAttribute("aria-checked") === "true");
    activate(list[(idx + dir + list.length) % list.length], true);
  });
}

function renderAssayCard() {
  const faceWei = BigInt(state.assayFaceEth) * WEI_PER_ETH;
  const isLiveWait = typeof state.lidoWaitDays === "number" && Number.isFinite(state.lidoWaitDays) && state.lidoWaitDays > 0;
  const days = isLiveWait ? state.lidoWaitDays : DEFAULT_MODEL_DAYS;
  const discountCbp = discountCbpForApr(MODEL_APR_PCT, days);
  const q = quotePayout(faceWei, discountCbp, PROTOCOL_FEE_CBP);
  if (!q) return;

  const isSell = state.assayMode === "sell";
  const discountWei = faceWei - q.gross;
  const costWei = faceWei - q.seller;
  const discBps = (Number(discountCbp) / 100).toFixed(2);
  const feeBps = (Number(PROTOCOL_FEE_CBP) / 100).toFixed(2);

  setText("assay-horizon", `${days.toFixed(1)} D ${isLiveWait ? "QUEUE EST" : "MODEL"}`);
  setText("assay-face", `${formatWeiToEth(faceWei, 2)} ETH`);

  if (isSell) {
    setText("assay-fineness-label", "Fineness paid today");
    setText("assay-fineness", formatFineness(q.seller, faceWei));
    setText("assay-fineness-sub", `Modelled at ${MODEL_APR_PCT.toFixed(1)}% APR, ${days.toFixed(1)} d + ${feeBps} bps fee`);
    setText("assay-disc-label", "Maker discount (modelled)");
    setText("assay-disc", `-${discBps} bps (-${formatWeiToEth(discountWei, 4)} ETH)`);
    setText("assay-fee", `-${feeBps} bps (-${formatWeiToEth(q.fee, 4)} ETH)`);
    setText("assay-net-label", "Proceeds today (WETH)");
    setText("assay-net", `${formatWeiToEth(q.seller, 6)} ETH`);
    setText("assay-delta-label", "Fiat value (Chainlink)");
    setText("assay-delta", state.ethUsdCents !== null ? formatUsdExactFromWei(q.seller, state.ethUsdCents) : "--");
  } else {
    setText("assay-fineness-label", "Fineness at maturity");
    setText("assay-fineness", "1,000.00");
    setText("assay-fineness-sub", "Claimed directly from Lido queue at finalization");
    setText("assay-disc-label", "Maker discount");
    setText("assay-disc", "0.00 bps (0.0000 ETH)");
    setText("assay-fee", "0.00 bps (0.0000 ETH)");
    setText("assay-net-label", "Claimed at maturity (ETH)");
    setText("assay-net", `${formatWeiToEth(faceWei, 6)} ETH`);
    setText("assay-delta-label", "Kept by waiting vs today");
    setText("assay-delta", `+${formatWeiToEth(costWei, 4)} ETH (${((Number(discountCbp + PROTOCOL_FEE_CBP)) / 100).toFixed(2)} bps)`);
  }

  document.querySelectorAll("#assay-sizes .assay-size-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", Number(btn.dataset.face) === state.assayFaceEth ? "true" : "false");
  });
}

function renderSliver(faceWei, sellerWei, discountWei, feeWei, totalBps) {
  const host = $("sliver-chart");
  if (!host) return;

  const W = 560;
  const fullY = 2;
  const fullH = 16;
  const loupeY = 36;
  const loupeH = 14;
  const H = 52;

  const sellerRatio = Number((sellerWei * 1_000_000n) / faceWei) / 1_000_000;
  const discRatio = Number((discountWei * 1_000_000n) / faceWei) / 1_000_000;
  const feeRatio = Number((feeWei * 1_000_000n) / faceWei) / 1_000_000;

  const zoomBps = Math.max(100, Math.min(10_000, Math.ceil(totalBps / 100) * 100));
  const zoomStartRatio = 1 - zoomBps / 10_000;
  const zoomStartX = W * zoomStartRatio;

  const fullSellerW = Math.max(0, Math.min(W, W * sellerRatio));
  const fullDiscW = Math.max(discRatio > 0 ? 1 : 0, W * discRatio);
  const fullFeeW = Math.max(feeRatio > 0 ? 1 : 0, W - fullSellerW - fullDiscW);
  const clampedSellerW = Math.max(0, W - fullDiscW - fullFeeW);

  const lDiscBps = (discRatio * 10_000);
  const lFeeBps = (feeRatio * 10_000);
  const lSellerBps = Math.max(0, zoomBps - lDiscBps - lFeeBps);

  const lSellerW = (lSellerBps / zoomBps) * W;
  const lDiscW = (lDiscBps / zoomBps) * W;
  const lFeeW = Math.max(feeWei > 0n ? 2 : 0, W - lSellerW - lDiscW);
  const lSellerAdj = Math.max(0, W - lDiscW - lFeeW);

  const svg = svgEl("svg", {
    class: "sliver-svg",
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": `Full bar: ${(sellerRatio * 100).toFixed(2)}% seller proceeds, ${(discRatio * 100).toFixed(4)}% maker discount, ${(feeRatio * 100).toFixed(2)}% protocol fee. Magnified zoom shows final ${(zoomBps / 100).toFixed(2)}%.`,
  });

  svg.appendChild(svgEl("rect", { x: 0, y: fullY, width: W, height: fullH, rx: 1, class: "sliver-track" }));
  svg.appendChild(svgEl("rect", { x: 0, y: fullY, width: clampedSellerW.toFixed(2), height: fullH, class: "sliver-steel" }));
  if (discountWei > 0n) {
    svg.appendChild(svgEl("rect", { x: clampedSellerW.toFixed(2), y: fullY, width: fullDiscW.toFixed(2), height: fullH, class: "sliver-brass" }));
  }
  if (feeWei > 0n) {
    svg.appendChild(svgEl("rect", { x: (W - fullFeeW).toFixed(2), y: fullY, width: fullFeeW.toFixed(2), height: fullH, class: "sliver-fee" }));
  }
  svg.appendChild(svgEl("rect", { x: zoomStartX.toFixed(2), y: fullY - 1, width: Math.max(4, W - zoomStartX).toFixed(2), height: fullH + 2, class: "sliver-frame" }));

  svg.appendChild(svgEl("line", { x1: zoomStartX.toFixed(2), y1: fullY + fullH + 1, x2: 0.5, y2: loupeY, class: "sliver-link" }));
  svg.appendChild(svgEl("line", { x1: W - 0.5, y1: fullY + fullH + 1, x2: W - 0.5, y2: loupeY, class: "sliver-link" }));

  svg.appendChild(svgEl("rect", { x: 0, y: loupeY, width: W, height: loupeH, rx: 1, class: "sliver-track" }));
  svg.appendChild(svgEl("rect", { x: 0, y: loupeY, width: lSellerAdj.toFixed(2), height: loupeH, class: "sliver-steel" }));
  if (discountWei > 0n) {
    svg.appendChild(svgEl("rect", { x: lSellerAdj.toFixed(2), y: loupeY, width: lDiscW.toFixed(2), height: loupeH, class: "sliver-brass" }));
  }
  if (feeWei > 0n) {
    svg.appendChild(svgEl("rect", { x: (W - lFeeW).toFixed(2), y: loupeY, width: lFeeW.toFixed(2), height: loupeH, class: "sliver-fee" }));
  }

  host.replaceChildren(svg);

  const loPct = (100 - zoomBps / 100).toFixed(2);
  const midPct = (100 - zoomBps / 200).toFixed(2);
  setText("sliver-zoom-label", `Loupe: final ${(zoomBps / 100).toFixed(2)}% (${formatInt(zoomBps)} bps)`);
  setText("sliver-scale-lo", `${loPct}%`);
  setText("sliver-scale-mid", `${midPct}%`);
  setText("sliver-leg-seller", `${(sellerRatio * 100).toFixed(4)}%`);
  setText("sliver-leg-disc", `${(discRatio * 100).toFixed(4)}% (${lDiscBps.toFixed(2)} bps)`);
  setText("sliver-leg-fee", `${(feeRatio * 100).toFixed(4)}% (${lFeeBps.toFixed(2)} bps)`);
}

function updateCalculator() {
  const faceInput = $("calc-face");
  const daysInput = $("calc-days");
  const aprInput = $("calc-apr");
  if (!faceInput || !daysInput || !aprInput) return;

  const faceWei = parseEthToWei(faceInput.value);
  const days = Number(daysInput.value);
  const apr = Number(aprInput.value);

  if (faceWei === null || faceWei <= 0n || !Number.isFinite(days) || days < 0 || !Number.isFinite(apr) || apr < 0) {
    setText("calc-receive", "--");
    setText("calc-receive-sub", "Enter a positive ETH amount, wait days, and APR.");
    return;
  }

  const discountCbp = discountCbpForApr(apr, days);
  const q = quotePayout(faceWei, discountCbp, PROTOCOL_FEE_CBP);
  if (!q) {
    setText("calc-receive", "--");
    setText("calc-receive-sub", "Discount and fee exceed face value.");
    return;
  }

  const discountWei = faceWei - q.gross;
  const discountBps = Number(discountCbp) / 100;
  const totalCostBps = discountBps + Number(PROTOCOL_FEE_CBP) / 100;
  const usdText = formatUsdExactFromWei(q.seller, state.ethUsdCents);

  setText("calc-receive", `${formatWeiToEth(q.seller, 6)} ETH`);
  setText("calc-receive-sub", usdText ? `${usdText} | ${q.seller.toString()} wei` : `${q.seller.toString()} wei`);
  setText("calc-face-out", `${formatWeiToEth(faceWei, 4)} ETH`);
  setText("calc-disc-bps", `${discountBps.toFixed(2)} bps (${discountCbp.toString()} cbp)`);
  setText("calc-disc-eth", `-${formatWeiToEth(discountWei, 6)} ETH`);
  setText("calc-fee-eth", `-${formatWeiToEth(q.fee, 6)} ETH (2.00 bps)`);
  setText("calc-allin", `${totalCostBps.toFixed(2)} bps`);
  setText("calc-gross-out", `${formatWeiToEth(q.gross, 6)} ETH`);

  const holds = q.seller + q.fee === q.gross && q.gross <= faceWei;
  setStatusBadge("calc-invariant", holds, holds ? "seller + fee == gross <= face" : "Check failed");

  renderSliver(faceWei, q.seller, discountWei, q.fee, totalCostBps);

  const normalized = faceInput.value.trim().replace(/,/g, "");
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", btn.dataset.eth === normalized ? "true" : "false");
  });
}

function pickNum(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

function normalizeBenchmarkPayload(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw.latest || raw.rows || raw.spreads || raw.benchmarks || raw.entries || raw.quotes || [])
      : [];
  if (!Array.isArray(list)) return { rows: [], blockNumber: null, ageSec: null };

  const rows = list
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const labelRaw = item.label || item.route || item.pair || item.asset || "stETH";
      const sizeEth = pickNum(item, ["sizeEth", "amountEth", "size_eth", "notionalEth"]);
      const label = sizeEth !== null && !String(labelRaw).includes(String(sizeEth))
        ? `${String(labelRaw).slice(0, 28)} (${formatInt(sizeEth)} ETH)`
        : String(labelRaw).slice(0, 48);
      const waitDays = pickNum(item, ["waitDays", "estWaitDays", "wait_days"]);
      const cowBps = pickNum(item, ["cowDiscountBps", "cowBps", "cow_bps"]);
      const kyberBps = pickNum(item, ["kyberDiscountBps", "kyberBps", "kyber_bps"]);
      let bestDexBps = pickNum(item, ["bestDexBps", "bestSpotBps", "bestBps", "dexDiscountBps", "best_dex_bps"]);
      if (bestDexBps === null) {
        const cands = [cowBps, kyberBps].filter((v) => v !== null);
        if (cands.length) bestDexBps = Math.min(...cands);
      }
      const venueRaw = item.bestSpotVenue || item.bestDexVenue || item.bestVenue || item.venue || "";
      let bestVenue = venueRaw ? String(venueRaw).slice(0, 18) : null;
      if (!bestVenue && bestDexBps !== null) {
        if (cowBps !== null && bestDexBps === cowBps) bestVenue = "CoW";
        else if (kyberBps !== null && bestDexBps === kyberBps) bestVenue = "KyberSwap";
      }
      let ingotAllInBps = pickNum(item, ["ingot10pctBps", "rfqAllInBps", "ingotAllInBps", "ingotBps", "ingot_all_in_bps"]);
      if (ingotAllInBps === null) {
        const refDays = waitDays !== null && waitDays > 0 ? waitDays : DEFAULT_MODEL_DAYS;
        const cbp = discountCbpForApr(MODEL_APR_PCT, refDays);
        ingotAllInBps = Number(cbp + PROTOCOL_FEE_CBP) / 100;
      }
      const explicitSavings = pickNum(item, ["sellerSavingsBps", "savingsBps", "savings_bps"]);
      const savingsBps = explicitSavings !== null
        ? explicitSavings
        : bestDexBps !== null
          ? bestDexBps - ingotAllInBps
          : null;
      const flagged = item.dexFlagged === true || item.dex_flagged === 1;
      const qualityRaw = String(item.quality || item.status || (bestDexBps !== null ? "live" : "unavailable")).toLowerCase();
      const quality = flagged || qualityRaw === "outlier" || qualityRaw === "no_route"
        ? "outlier"
        : bestDexBps !== null && (qualityRaw === "live" || qualityRaw === "ok")
          ? "live"
          : "unavailable";
      return { label, waitDays, cowBps, kyberBps, bestDexBps, bestVenue, ingotAllInBps, savingsBps, quality };
    });

  const firstItem = list[0] && typeof list[0] === "object" ? list[0] : null;
  const blockNumber = raw && typeof raw === "object" && typeof raw.blockNumber === "number"
    ? raw.blockNumber
    : firstItem && typeof firstItem.blockNumber === "number"
      ? firstItem.blockNumber
      : null;
  const updatedAt = raw && typeof raw === "object" && typeof raw.updatedAt === "number" ? raw.updatedAt : null;
  const ageSec = raw && typeof raw === "object" && typeof raw.ageSec === "number"
    ? raw.ageSec
    : updatedAt !== null
      ? Math.max(0, Math.floor(Date.now() / 1000) - updatedAt)
      : null;
  return { rows, blockNumber, ageSec };
}

function renderRoutesEmpty(title, detail) {
  const body = $("routes-body");
  if (!body) return;
  const note = el("div", "state-note");
  note.appendChild(el("span", "state-note-title", title));
  note.appendChild(document.createTextNode(detail));
  const td = el("td", "wrap-cell");
  td.colSpan = 7;
  td.appendChild(note);
  const tr = el("tr");
  tr.appendChild(td);
  body.replaceChildren(tr);
  setText("route-dex-summary", "Pending feed");
}

async function loadBenchmark() {
  const defaultCbp = discountCbpForApr(MODEL_APR_PCT, DEFAULT_MODEL_DAYS);
  setText("route-ingot-summary", `${(Number(defaultCbp + PROTOCOL_FEE_CBP) / 100).toFixed(2)} bps`);

  try {
    const res = await fetch(`${RELAY_BASE}/v1/benchmark`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      const detail = res.status === 404
        ? "No benchmark row is recorded yet on relay.ingot.fi/v1/benchmark (HTTP 404). DEX spreads are withheld rather than simulated."
        : `Relay returned HTTP ${res.status}. DEX spreads are withheld rather than simulated.`;
      renderRoutesEmpty("No DEX benchmark snapshot recorded yet", detail);
      setText("routes-meta", `Source: relay.ingot.fi/v1/benchmark (HTTP ${res.status})`);
      return;
    }
    const raw = await res.json();
    const parsed = normalizeBenchmarkPayload(raw);
    if (!parsed.rows.length) {
      renderRoutesEmpty(
        "No DEX benchmark rows recorded yet",
        "relay.ingot.fi/v1/benchmark returned zero rows for this window. Quotes are withheld rather than simulated.",
      );
      setText("routes-meta", "Source: relay.ingot.fi/v1/benchmark (0 rows)");
      return;
    }

    const body = $("routes-body");
    if (!body) return;
    const trs = parsed.rows.map((r) => {
      const tr = el("tr");
      const th = el("th", "", r.label);
      th.scope = "row";
      tr.appendChild(th);

      const waitCell = el("td", "r num", "0.00 bps");
      if (r.waitDays !== null) waitCell.appendChild(el("span", "cell-sub", `est. ${r.waitDays.toFixed(1)} d wait`));
      tr.appendChild(waitCell);

      tr.appendChild(el("td", "r num", r.cowBps !== null ? `${r.cowBps.toFixed(2)} bps` : "--"));
      tr.appendChild(el("td", "r num", r.kyberBps !== null ? `${r.kyberBps.toFixed(2)} bps` : "--"));

      const bestCell = el("td", "r num", r.bestDexBps !== null ? `${r.bestDexBps.toFixed(2)} bps` : "--");
      if (r.quality === "outlier") bestCell.appendChild(el("span", "cell-sub", "above 5% threshold"));
      else if (r.bestVenue) bestCell.appendChild(el("span", "cell-sub", r.bestVenue));
      tr.appendChild(bestCell);

      const ingotCell = el("td", "r num", `${r.ingotAllInBps.toFixed(2)} bps`);
      ingotCell.appendChild(el("span", "cell-sub", r.waitDays !== null ? `${r.waitDays.toFixed(1)} d horizon` : `${DEFAULT_MODEL_DAYS}.0 d model`));
      tr.appendChild(ingotCell);

      const diffCell = el("td", "r num");
      if (r.quality === "live" && r.savingsBps !== null) {
        const positive = r.savingsBps > 0;
        const sign = positive ? "+" : r.savingsBps < 0 ? "-" : "";
        diffCell.appendChild(el("span", positive ? "diff-pos" : "diff-neg", `${sign}${Math.abs(r.savingsBps).toFixed(2)} bps`));
        diffCell.appendChild(el("span", "cell-sub", positive ? "saved vs DEX" : "DEX is cheaper"));
      } else if (r.quality === "outlier") {
        diffCell.appendChild(el("span", "muted", "No route"));
      } else {
        diffCell.appendChild(el("span", "muted", "--"));
      }
      tr.appendChild(diffCell);
      return tr;
    });
    body.replaceChildren(...trs);

    const liveRows = parsed.rows.filter((r) => r.quality === "live" && r.bestDexBps !== null);
    if (liveRows.length) {
      const sample = liveRows[liveRows.length - 1];
      setText("route-dex-summary", `${sample.bestDexBps.toFixed(2)} bps`);
    } else {
      setText("route-dex-summary", "Unavailable");
    }

    const parts = ["Source: relay.ingot.fi/v1/benchmark"];
    if (parsed.blockNumber !== null) parts.push(`block ${formatInt(parsed.blockNumber)}`);
    if (parsed.ageSec !== null) parts.push(`${formatInt(parsed.ageSec)}s old`);
    parts.push(`${parsed.rows.length} routes`);
    setText("routes-meta", parts.join(" · "));
  } catch (_err) {
    renderRoutesEmpty(
      "Benchmark feed unreachable",
      "Could not reach relay.ingot.fi/v1/benchmark. DEX spreads are withheld rather than simulated.",
    );
    setText("routes-meta", "Source: relay.ingot.fi/v1/benchmark (unreachable)");
  }
}

function renderQueuesError(message) {
  const err = $("q-error");
  if (err) {
    err.textContent = message;
    err.hidden = false;
  }
  setStatusBadge("assay-lido-state", false, "Unavailable");
  setText("assay-block", "BLOCK --");
  setText("assay-head-id", "HEAD #--");
  setText("tk-lido", "--");
  setText("tk-lido-sub", "Relay quorum unavailable");
  setText("tk-ef", "--");
  setText("tk-ef-sub", "Relay quorum unavailable");
  setText("tk-aave", "--");
  setText("tk-aave-sub", "Relay quorum unavailable");
  setText("source-text", "Source: relay.ingot.fi/v1/queues (upstream RPC quorum unavailable).");
  state.ethUsdCents = null;
  renderAssayCard();
}

async function loadQueues() {
  const btn = $("q-refresh");
  if (btn) btn.disabled = true;
  const err = $("q-error");
  if (err) err.hidden = true;

  try {
    const res = await fetch(`${RELAY_BASE}/v1/queues`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      renderQueuesError(`Relay returned HTTP ${res.status}. Numbers are withheld rather than simulated.`);
      return;
    }
    const data = await res.json();
    const ethUsdCents = parseUsdToCents(data.ethUsd);
    state.ethUsdCents = ethUsdCents;
    state.ethUsdText = data.ethUsd
      ? `$${Number(data.ethUsd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : null;

    const markets = Array.isArray(data.markets) ? data.markets : [];
    const lido = markets.find((m) => m.kind === "lido");
    const ef = markets.find((m) => m.kind === "etherfi");

    const blockText = typeof data.blockNumber === "number" ? formatInt(data.blockNumber) : "--";
    const staleTag = data.stale ? `stale cache, ${data.ageSec ?? 0}s old` : `live, ${data.ageSec ?? 0}s old`;
    setText("assay-block", `BLOCK #${blockText}`);

    if (lido) {
      const lidoOk = lido.paused === false && lido.bunker === false;
      const lidoLabel = lido.bunker ? "Bunker mode" : lido.paused ? "Paused" : "Lido active";
      setStatusBadge("assay-lido-state", lidoOk, lidoLabel);

      state.lidoHeadId = lido.lastRequestId ? String(lido.lastRequestId) : null;
      state.lidoWaitDays = typeof lido.estWaitDays === "number" && Number.isFinite(lido.estWaitDays) ? lido.estWaitDays : null;
      setText("assay-head-id", state.lidoHeadId ? `HEAD #${state.lidoHeadId}` : "HEAD #--");

      if (typeof lido.pendingFaceWei === "string" && /^\d+$/.test(lido.pendingFaceWei)) {
        const wei = BigInt(lido.pendingFaceWei);
        const usdCompact = formatUsdCompactFromWei(wei, ethUsdCents);
        const countStr = typeof lido.pendingCount === "number" ? `${formatInt(lido.pendingCount)} requests` : "pending";
        setText("tk-lido", `${formatWeiToEth(wei, 0)} ETH`);
        setText("tk-lido-sub", usdCompact ? `${usdCompact} across ${countStr}` : countStr);
      } else {
        setText("tk-lido", "--");
        setText("tk-lido-sub", "Pending total unavailable");
      }
    }

    if (ef) {
      const cnt = typeof ef.pendingCount === "number" ? formatInt(ef.pendingCount) : "--";
      setText("tk-ef", cnt);
      setText(
        "tk-ef-sub",
        ef.lastFinalizedId && ef.lastRequestId
          ? `Finalized #${ef.lastFinalizedId} -> #${ef.lastRequestId}`
          : "WithdrawRequestNFT",
      );
    }

    const wethApr = data.aave && typeof data.aave.wethSupplyAprBps === "number"
      ? `${(data.aave.wethSupplyAprBps / 100).toFixed(2)}%`
      : "--";
    const usdcApr = data.aave && typeof data.aave.usdcSupplyAprBps === "number"
      ? `${(data.aave.usdcSupplyAprBps / 100).toFixed(2)}%`
      : "--";
    setText("tk-aave", wethApr);
    setText("tk-aave-sub", `USDC supply ${usdcApr}`);

    const usdPart = state.ethUsdText ? ` · Chainlink ETH/USD ${state.ethUsdText}` : "";
    setText("source-text", `2-of-3 RPC quorum at block ${blockText} (${staleTag})${usdPart}`);

    renderAssayCard();
    updateCalculator();
  } catch (_err) {
    renderQueuesError("Could not reach relay.ingot.fi. Check your network connection and retry.");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function selectSnippet(name, moveFocus) {
  if (!Object.prototype.hasOwnProperty.call(SNIPPETS, name)) return;
  state.activeTab = name;
  const code = $("snip-code");
  if (code) code.textContent = SNIPPETS[name];
  document.querySelectorAll("#snip-tabs button[role='tab']").forEach((btn) => {
    const selected = btn.dataset.tab === name;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
    if (selected && moveFocus) btn.focus();
  });
  const copy = $("snip-copy");
  if (copy) {
    copy.removeAttribute("data-copied");
    copy.textContent = "Copy";
  }
}

function initThemeToggle() {
  const btn = $("theme-toggle");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    const next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      window.localStorage.setItem("ingot-theme", next);
    } catch (_e) {
      // Storage unavailable in restricted browser contexts.
    }
  });
}

function init() {
  initThemeToggle();

  bindRadioGroup("assay-mode", (ds) => {
    state.assayMode = ds.mode === "wait" ? "wait" : "sell";
    renderAssayCard();
  });

  document.querySelectorAll("#assay-sizes .assay-size-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = Number(btn.dataset.face);
      if (Number.isFinite(val) && val > 0) {
        state.assayFaceEth = val;
        renderAssayCard();
      }
    });
  });

  const refresh = $("q-refresh");
  if (refresh) {
    refresh.addEventListener("click", () => {
      loadQueues();
      loadBenchmark();
    });
  }

  ["calc-face", "calc-days", "calc-apr"].forEach((id) => {
    const node = $(id);
    if (node) node.addEventListener("input", updateCalculator);
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const face = $("calc-face");
      if (face && btn.dataset.eth) {
        face.value = btn.dataset.eth;
        updateCalculator();
      }
    });
  });

  const tabBar = $("snip-tabs");
  if (tabBar) {
    const tabKeys = ["curl", "maker", "sdk"];
    tabBar.addEventListener("click", (e) => {
      const btn = e.target.closest('button[role="tab"]');
      if (btn && btn.dataset.tab) selectSnippet(btn.dataset.tab, false);
    });
    tabBar.addEventListener("keydown", (e) => {
      const i = tabKeys.indexOf(state.activeTab);
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabKeys.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      selectSnippet(tabKeys[(next + tabKeys.length) % tabKeys.length], true);
    });
  }

  const copy = $("snip-copy");
  if (copy) {
    copy.addEventListener("click", async () => {
      const text = SNIPPETS[state.activeTab] || "";
      try {
        await navigator.clipboard.writeText(text);
        copy.setAttribute("data-copied", "true");
        copy.textContent = "Copied";
        window.setTimeout(() => {
          copy.removeAttribute("data-copied");
          copy.textContent = "Copy";
        }, 1600);
      } catch (_e) {
        copy.textContent = "Select text";
      }
    });
  }

  selectSnippet("curl", false);
  renderAssayCard();
  updateCalculator();
  loadQueues();
  loadBenchmark();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
