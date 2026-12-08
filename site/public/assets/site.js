"use strict";

const RELAY_BASE = "https://relay.ingot.fi";
const CBP_DENOM = 1_000_000n;
const PROTOCOL_FEE_CBP = 200n;
const WEI_PER_ETH = 10n ** 18n;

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

let latestEthUsdCents = null;
let activeTab = "curl";

function $(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function formatInt(n) {
  return new Intl.NumberFormat("en-US").format(n);
}

function formatWeiToEth(wei, decimals) {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const scale = 10n ** BigInt(18 - decimals);
  const rounded = abs / scale;
  const divisor = 10n ** BigInt(decimals);
  const whole = rounded / divisor;
  const frac = (rounded % divisor).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}.${frac}`;
}

function parseEthToWei(raw) {
  const cleaned = String(raw || "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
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

function setMarketStatus(id, ok, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = "";
  el.className = ok ? "status-inline status-inline--ok" : "status-inline";
  const dot = document.createElement("span");
  dot.className = ok ? "dot dot--verified" : "dot";
  dot.setAttribute("aria-hidden", "true");
  el.appendChild(dot);
  el.appendChild(document.createTextNode(text));
}

function renderQueuesError(message) {
  const err = $("q-error");
  if (err) {
    err.textContent = message;
    err.hidden = false;
  }
  setText("q-head-sub", "Snapshot unavailable");
  setMarketStatus("q-lido-state", false, "Unavailable");
  setMarketStatus("q-ef-state", false, "Unavailable");
  setText("q-lido-eth", "--");
  setText("q-lido-count", "--");
  setText("q-lido-ids", "--");
  setText("q-ef-count", "--");
  setText("q-ef-ids", "--");
  setText("q-eth-usd", "--");
  setText("q-aave-rates", "--");
  setText("tk-lido", "--");
  setText("tk-lido-sub", "Relay quorum unavailable");
  setText("tk-ef", "--");
  setText("tk-ef-sub", "Relay quorum unavailable");
  setText("tk-aave", "--");
  setText("tk-aave-sub", "Relay quorum unavailable");
  setText("source-text", "Source: relay.ingot.fi/v1/queues (upstream RPC quorum unavailable).");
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
    latestEthUsdCents = ethUsdCents;

    const markets = Array.isArray(data.markets) ? data.markets : [];
    const lido = markets.find((m) => m.kind === "lido");
    const ef = markets.find((m) => m.kind === "etherfi");

    const blockText = typeof data.blockNumber === "number" ? formatInt(data.blockNumber) : "--";
    const staleTag = data.stale ? `stale cache, ${data.ageSec ?? 0}s old` : `live, ${data.ageSec ?? 0}s old`;
    setText("q-head-sub", `Ethereum block ${blockText} (${staleTag})`);

    if (lido) {
      const lidoOk = lido.paused === false && lido.bunker === false;
      const lidoLabel = lido.bunker ? "Bunker mode" : lido.paused ? "Paused" : "Active";
      setMarketStatus("q-lido-state", lidoOk, lidoLabel);

      if (typeof lido.pendingFaceWei === "string" && /^\d+$/.test(lido.pendingFaceWei)) {
        const wei = BigInt(lido.pendingFaceWei);
        const ethWhole = formatWeiToEth(wei, 2);
        const usdCompact = formatUsdCompactFromWei(wei, ethUsdCents);
        setText("q-lido-eth", `${ethWhole} ETH`);
        setText("tk-lido", `${formatWeiToEth(wei, 0)} ETH`);
        setText("tk-lido-sub", usdCompact ? `${usdCompact} across ${formatInt(lido.pendingCount)} requests` : `${formatInt(lido.pendingCount)} requests`);
      } else {
        setText("q-lido-eth", "--");
        setText("tk-lido", "--");
      }
      setText("q-lido-count", typeof lido.pendingCount === "number" ? formatInt(lido.pendingCount) : "--");
      setText("q-lido-ids", lido.lastFinalizedId && lido.lastRequestId ? `${lido.lastFinalizedId} -> ${lido.lastRequestId}` : "--");
    }

    if (ef) {
      const efOk = ef.paused === false;
      setMarketStatus("q-ef-state", efOk, efOk ? "Active" : "Paused");
      const cnt = typeof ef.pendingCount === "number" ? formatInt(ef.pendingCount) : "--";
      setText("q-ef-count", cnt);
      setText("q-ef-ids", ef.lastFinalizedId && ef.lastRequestId ? `${ef.lastFinalizedId} -> ${ef.lastRequestId}` : "--");
      setText("tk-ef", cnt);
      setText("tk-ef-sub", ef.lastFinalizedId && ef.lastRequestId ? `Finalized #${ef.lastFinalizedId}, head #${ef.lastRequestId}` : "WithdrawRequestNFT");
    }

    const wethApr = data.aave && typeof data.aave.wethSupplyAprBps === "number"
      ? `${(data.aave.wethSupplyAprBps / 100).toFixed(2)}%`
      : "--";
    const usdcApr = data.aave && typeof data.aave.usdcSupplyAprBps === "number"
      ? `${(data.aave.usdcSupplyAprBps / 100).toFixed(2)}%`
      : "--";
    setText("q-eth-usd", data.ethUsd ? `$${Number(data.ethUsd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "--");
    setText("q-aave-rates", `WETH ${wethApr} / USDC ${usdcApr}`);
    setText("tk-aave", wethApr);
    setText("tk-aave-sub", `USDC supply ${usdcApr}`);
    setText("source-text", `Source: relay.ingot.fi/v1/queues, 2-of-3 quorum at block ${blockText} (${staleTag}).`);
    updateCalculator();
  } catch (_err) {
    renderQueuesError("Could not reach relay.ingot.fi. Check your network connection and retry.");
  } finally {
    if (btn) btn.disabled = false;
  }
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

  const rawCbp = Math.round((apr / 100) * (days / 365) * 1_000_000);
  const discountCbp = BigInt(Math.max(0, Math.min(999_000, rawCbp)));
  const q = quotePayout(faceWei, discountCbp, PROTOCOL_FEE_CBP);
  if (!q) {
    setText("calc-receive", "--");
    setText("calc-receive-sub", "Discount and fee exceed face value.");
    return;
  }

  const discountWei = faceWei - q.gross;
  const discountBps = Number(discountCbp) / 100;
  const totalCostBps = discountBps + Number(PROTOCOL_FEE_CBP) / 100;
  const usdText = formatUsdExactFromWei(q.seller, latestEthUsdCents);

  setText("calc-receive", `${formatWeiToEth(q.seller, 6)} ETH`);
  setText("calc-receive-sub", usdText ? `${usdText} | ${q.seller.toString()} wei` : `${q.seller.toString()} wei`);
  setText("calc-face-out", `${formatWeiToEth(faceWei, 4)} ETH`);
  setText("calc-disc-bps", `${discountBps.toFixed(2)} bps (${discountCbp.toString()} cbp)`);
  setText("calc-disc-eth", `-${formatWeiToEth(discountWei, 6)} ETH`);
  setText("calc-fee-eth", `-${formatWeiToEth(q.fee, 6)} ETH (2.00 bps)`);
  setText("calc-allin", `${totalCostBps.toFixed(2)} bps`);
  setText("calc-gross-out", `${formatWeiToEth(q.gross, 6)} ETH`);

  const holds = q.seller + q.fee === q.gross && q.gross <= faceWei;
  setMarketStatus("calc-invariant", holds, holds ? "seller + fee == gross <= face" : "Check failed");

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", btn.dataset.eth === faceInput.value.trim() ? "true" : "false");
  });
}

function selectSnippet(name) {
  if (!Object.prototype.hasOwnProperty.call(SNIPPETS, name)) return;
  activeTab = name;
  const code = $("snip-code");
  if (code) code.textContent = SNIPPETS[name];
  document.querySelectorAll("#snip-tabs button[role='tab']").forEach((btn) => {
    const selected = btn.dataset.tab === name;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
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
      // Ignore storage errors in restricted browsers.
    }
  });
}

function init() {
  initThemeToggle();

  const refresh = $("q-refresh");
  if (refresh) refresh.addEventListener("click", loadQueues);

  ["calc-face", "calc-days", "calc-apr"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("input", updateCalculator);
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

  document.querySelectorAll("#snip-tabs button[role='tab']").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab) selectSnippet(btn.dataset.tab);
    });
  });

  const copy = $("snip-copy");
  if (copy) {
    copy.addEventListener("click", async () => {
      const text = SNIPPETS[activeTab] || "";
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

  selectSnippet("curl");
  updateCalculator();
  loadQueues();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
