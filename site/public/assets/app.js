"use strict";

const RELAY_BASE = "https://relay.ingot.fi";
const SEPOLIA_RELAY_BASE = "https://sepolia-relay.ingot.fi";
const SEPOLIA_CHAIN_ID = 11155111;
const SEPOLIA_CHAIN_HEX = "0xaa36a7";
const SEPOLIA_TX_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_DATA_RE = /^0x[0-9a-fA-F]{8,}$/;
const SVG_NS = "http://www.w3.org/2000/svg";
const CBP_DENOM = 1_000_000n;
const PROTOCOL_FEE_CBP = 200n;
const WEI_PER_ETH = 10n ** 18n;
const STETH_ROUNDING_SLACK_WEI = 4n;
const EIP170_LIMIT = 24_576;
const MODEL_APR_PCT = 10;
const DEFAULT_MODEL_DAYS = 9;
const VIEWS = ["exit", "markets", "makers", "security"];

const MANIFESTS = {
  mainnet: {
    label: "Ethereum Mainnet",
    chainId: 1,
    salt: "Ingot.v1.mainnet",
    queueRFQ: "0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd",
    lidoAdapter: "0x536def043e8f4C4D717e046EF9ca93E2d1330fF9",
    etherFiAdapter: "0xA6af3908778121414EF29d0d0eA66CD5cE859502",
    weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    feeRecipient: "0x000000000000000000000000000000000000FEE1",
    domainSeparator: "0x6fb1cfd4a5fd1a86f4468ece321c4935ff27213672c6dd354dd676ec4c79ca58",
    gasText: "6,599,475 gas (core only)",
  },
  sepolia: {
    label: "Ethereum Sepolia",
    chainId: 11155111,
    salt: "Ingot.v1.testnet",
    queueRFQ: "0x3601FF8Bc0A9F088B6F5268353182E3bE827630A",
    lidoAdapter: "0x8A4fe64B29cDD1B4BC50868D2F4f1d3CBbeBC280",
    etherFiAdapter: "0x7173aE29955809E232a3034aB8857Bd5d69EB0d0",
    aaveV3MakerVault: "0xbd978ccf5d7C1491757C2EC04b3B0fF58BC2EAd0",
    weth: "0xcA2263B6eE6474e9D80e7df2FAEF1DfA9955Fbd7",
    stETH: "0xfe632940e60356EBBc4A9c1B268FE93Ec056f0a6",
    lidoQueue: "0x1D974C211518EE80AE10ed3D8728D506C994E147",
    etherFiQueue: "0x5b23334A4e6D3cb0E2E0C31D10F1Ae6C31c83Bc3",
    aavePool: "0x8a02fe478c292E4Df6c5437F694BaEb7c3065B3d",
    aWeth: "0xF3F6e1e6322dBf2F53edB792BC59DFF62bdACBBe",
    relayBase: SEPOLIA_RELAY_BASE,
    feeRecipient: "0x76D499858F3e7c55888a6fdF3522FA58D5893A12",
    domainSeparator: "0x02e38fa669782ee8817d3b6f013131970adcd8fcb59c92c9fa13fcfa59bc36f0",
    isLive: true,
    gasText: "91,798,892 gas (0.00131 ETH, blocks 12297785 to 12297786)",
    genesisFillTx: "0xcef9658afd4c763892b5cfd10056093a30077a65bf877be46a38b103c051bef4",
    genesisFillMeta: "block 12297853, 1,415,125 gas",
  },
};

const V1_CORE_CONTRACTS = [
  { name: "QueueRFQ.sol", sloc: 363, runtime: 8782, creation: 9227, role: "Zero-TVL EIP-712 / 1271 settlement singleton" },
  { name: "LidoWithdrawalAdapter.sol", sloc: 198, runtime: 9186, creation: 9656, role: "unstETH queue + atomic stETH / wstETH exit" },
  { name: "EtherFiWithdrawalAdapter.sol", sloc: 90, runtime: 3131, creation: 3742, role: "WithdrawRequestNFT stateless adapter" },
  { name: "AaveV3MakerVault.sol", sloc: 201, runtime: 9485, creation: 9844, role: "JIT Aave v3 unwind vault with outflow caps" },
  { name: "interfaces/ (3 files)", sloc: 57, runtime: 0, creation: 0, role: "IERC20Minimal, IQueueAdapter, IQueueMakerCallback" },
];

const CHAIN_NAMES = {
  1: "Ethereum Mainnet",
  11155111: "Sepolia Testnet",
  31337: "Local Anvil",
};

const app = {
  view: "exit",
  queues: null,
  ethUsdCents: null,
  wethAprPct: null,
  benchmark: [],
  benchmarkStatus: "loading",
  benchmarkMeta: "Source: relay.ingot.fi/v1/benchmark",
  exitNet: "mainnet",
  exitMode: "ticket",
  exitMinWei: 0n,
  sepoliaBusy: false,
  curveBasis: "allin",
  curveDay: 9,
  makerNet: "mainnet",
  makerQueue: "lido",
  makerJsonText: "",
  makerCliText: "",
  walletAccount: null,
  walletChainId: null,
  walletBound: false,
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

function isAddress(val) {
  return typeof val === "string" && /^0x[0-9a-fA-F]{40}$/.test(val.trim());
}

function shortHex(val, head = 6, tail = 4) {
  const s = String(val || "");
  return s.length > head + tail + 3 ? `${s.slice(0, head)}...${s.slice(-tail)}` : s;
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

function parseUintString(raw) {
  const cleaned = String(raw || "").trim().replace(/[,\s_]/g, "");
  return /^\d{1,78}$/.test(cleaned) ? cleaned : null;
}

function parseUsdToCents(raw) {
  const cleaned = String(raw || "").trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const parts = cleaned.split(".");
  const whole = BigInt(parts[0] || "0");
  const frac = (parts[1] || "").slice(0, 2).padEnd(2, "0");
  return whole * 100n + BigInt(frac);
}

function formatUsdExactFromWei(wei, ethUsdCents) {
  if (ethUsdCents === null) return "";
  const cents = (wei * ethUsdCents) / WEI_PER_ETH;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, "0");
  return `$${whole.toLocaleString("en-US")}.${frac}`;
}

function formatUsdCompactFromWei(wei, ethUsdCents) {
  if (ethUsdCents === null) return "--";
  const cents = (wei * ethUsdCents) / WEI_PER_ETH;
  const dollars = Number(cents) / 100;
  if (!Number.isFinite(dollars)) return "--";
  if (dollars >= 1_000_000_000) return `$${(dollars / 1_000_000_000).toFixed(2)}B`;
  if (dollars >= 1_000_000) return `$${(dollars / 1_000_000).toFixed(1)}M`;
  return `$${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(dollars)}`;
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

function setStatusBadge(id, ok, text) {
  const node = $(id);
  if (!node) return;
  node.className = ok ? "status-inline status-inline--ok" : "status-inline";
  const dot = el("span", ok ? "dot dot--verified" : "dot");
  dot.setAttribute("aria-hidden", "true");
  node.replaceChildren(dot, document.createTextNode(text));
}

async function copyWithFeedback(btn, getText) {
  const original = btn.dataset.label || btn.textContent || "Copy";
  btn.dataset.label = original;
  try {
    await navigator.clipboard.writeText(String(getText()));
    btn.setAttribute("data-copied", "true");
    btn.textContent = "Copied";
    window.setTimeout(() => {
      btn.removeAttribute("data-copied");
      btn.textContent = original;
    }, 1600);
  } catch (_e) {
    btn.textContent = "Copy failed";
    window.setTimeout(() => {
      btn.textContent = original;
    }, 1600);
  }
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

function showView(name, moveFocus) {
  const target = VIEWS.includes(name) ? name : "exit";
  app.view = target;
  VIEWS.forEach((v) => {
    const tab = $(`tab-${v}`);
    const panel = $(`view-${v}`);
    const active = v === target;
    if (tab) {
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
      if (active && moveFocus) tab.focus();
    }
    if (panel) panel.hidden = !active;
  });
  const desiredHash = `#${target}`;
  if (window.location.hash !== desiredHash) {
    window.history.replaceState(null, "", desiredHash);
  }
  const titleMap = { exit: "Exit", markets: "Markets", makers: "Makers", security: "Security" };
  document.title = `${titleMap[target]} | Ingot App`;
  if (target === "markets") renderTermCurve();
}

function initTabs() {
  const bar = $("app-tabs");
  if (!bar) return;
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest('button[role="tab"]');
    if (btn && btn.dataset.view) showView(btn.dataset.view, false);
  });
  bar.addEventListener("keydown", (e) => {
    const idx = VIEWS.indexOf(app.view);
    const next = { ArrowRight: idx + 1, ArrowLeft: idx - 1, Home: 0, End: VIEWS.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    showView(VIEWS[(next + VIEWS.length) % VIEWS.length], true);
  });
  window.addEventListener("hashchange", () => {
    showView(window.location.hash.replace(/^#/, "").toLowerCase(), false);
  });
}

function renderWalletUi(notice) {
  const btn = $("wallet-btn");
  const bar = $("wallet-bar");
  const text = $("wallet-meta-text");
  if (!btn || !bar || !text) return;

  if (app.walletAccount) {
    const dot = el("span", "dot dot--verified");
    dot.setAttribute("aria-hidden", "true");
    btn.replaceChildren(dot, el("span", "num", shortHex(app.walletAccount)));
    const chainLabel = CHAIN_NAMES[app.walletChainId] || `Chain ${app.walletChainId ?? "?"}`;
    const chainWarn = app.walletChainId === SEPOLIA_CHAIN_ID
      ? "Sepolia sandbox active (testnet tokens only, zero real funds)."
      : app.walletChainId === 1
        ? "Mainnet read-only session. No mainnet transactions are sent."
        : "Unsupported chain. Switch wallet to Ethereum Mainnet (1) or Sepolia (11155111).";
    text.textContent = `Connected ${app.walletAccount} · ${chainLabel} (ID ${app.walletChainId ?? "?"}) · ${chainWarn}`;
    bar.hidden = false;
  } else {
    btn.textContent = "Connect wallet";
    if (notice) {
      text.textContent = notice;
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  }
}

async function connectWallet() {
  if (app.walletAccount) {
    const bar = $("wallet-bar");
    if (bar) bar.hidden = !bar.hidden;
    return;
  }
  const eth = window.ethereum;
  if (!eth || typeof eth.request !== "function") {
    renderWalletUi("No EIP-1193 wallet provider detected in this browser. Read-only terminal features remain available.");
    return;
  }
  try {
    const accounts = await eth.request({ method: "eth_requestAccounts" });
    const first = Array.isArray(accounts) && isAddress(accounts[0]) ? accounts[0] : null;
    if (!first) {
      renderWalletUi("Wallet did not return an Ethereum address.");
      return;
    }
    const chainHex = await eth.request({ method: "eth_chainId" });
    app.walletAccount = first;
    app.walletChainId = Number.parseInt(String(chainHex), 16);
    if (!app.walletBound && typeof eth.on === "function") {
      app.walletBound = true;
      eth.on("accountsChanged", (next) => {
        app.walletAccount = Array.isArray(next) && isAddress(next[0]) ? next[0] : null;
        renderWalletUi();
      });
      eth.on("chainChanged", (nextHex) => {
        app.walletChainId = Number.parseInt(String(nextHex), 16);
        renderWalletUi();
      });
    }
    renderWalletUi();
  } catch (_err) {
    renderWalletUi("Wallet connection cancelled or rejected. Nothing was shared or signed.");
  }
}

function renderMiniSliver(faceWei, sellerWei, discountWei, feeWei, totalBps) {
  const host = $("exit-sliver-chart");
  if (!host) return;
  const W = 500;
  const fullY = 1;
  const fullH = 12;
  const loupeY = 26;
  const loupeH = 11;
  const H = 39;

  const sellerRatio = Number((sellerWei * 1_000_000n) / faceWei) / 1_000_000;
  const discRatio = Number((discountWei * 1_000_000n) / faceWei) / 1_000_000;
  const feeRatio = Number((feeWei * 1_000_000n) / faceWei) / 1_000_000;

  const zoomBps = Math.max(100, Math.min(10_000, Math.ceil(totalBps / 100) * 100));
  const zoomStartX = W * (1 - zoomBps / 10_000);

  const fullDiscW = Math.max(discountWei > 0n ? 1 : 0, W * discRatio);
  const fullFeeW = Math.max(feeWei > 0n ? 1 : 0, W * feeRatio);
  const fullSellerW = Math.max(0, W - fullDiscW - fullFeeW);

  const lDiscBps = discRatio * 10_000;
  const lFeeBps = feeRatio * 10_000;
  const lDiscW = (lDiscBps / zoomBps) * W;
  const lFeeW = Math.max(feeWei > 0n ? 2 : 0, (lFeeBps / zoomBps) * W);
  const lSellerW = Math.max(0, W - lDiscW - lFeeW);

  const svg = svgEl("svg", {
    class: "sliver-svg",
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": `Proceeds ${(sellerRatio * 100).toFixed(2)}%, discount ${lDiscBps.toFixed(2)} bps, fee ${lFeeBps.toFixed(2)} bps.`,
  });

  svg.appendChild(svgEl("rect", { x: 0, y: fullY, width: W, height: fullH, class: "sliver-track" }));
  svg.appendChild(svgEl("rect", { x: 0, y: fullY, width: fullSellerW.toFixed(2), height: fullH, class: "sliver-steel" }));
  if (discountWei > 0n) {
    svg.appendChild(svgEl("rect", { x: fullSellerW.toFixed(2), y: fullY, width: fullDiscW.toFixed(2), height: fullH, class: "sliver-brass" }));
  }
  if (feeWei > 0n) {
    svg.appendChild(svgEl("rect", { x: (W - fullFeeW).toFixed(2), y: fullY, width: fullFeeW.toFixed(2), height: fullH, class: "sliver-fee" }));
  }
  svg.appendChild(svgEl("line", { x1: zoomStartX.toFixed(2), y1: fullY + fullH, x2: 0.5, y2: loupeY, class: "sliver-link" }));
  svg.appendChild(svgEl("line", { x1: W - 0.5, y1: fullY + fullH, x2: W - 0.5, y2: loupeY, class: "sliver-link" }));

  svg.appendChild(svgEl("rect", { x: 0, y: loupeY, width: W, height: loupeH, class: "sliver-track" }));
  svg.appendChild(svgEl("rect", { x: 0, y: loupeY, width: lSellerW.toFixed(2), height: loupeH, class: "sliver-steel" }));
  if (discountWei > 0n) {
    svg.appendChild(svgEl("rect", { x: lSellerW.toFixed(2), y: loupeY, width: lDiscW.toFixed(2), height: loupeH, class: "sliver-brass" }));
  }
  if (feeWei > 0n) {
    svg.appendChild(svgEl("rect", { x: (W - lFeeW).toFixed(2), y: loupeY, width: lFeeW.toFixed(2), height: loupeH, class: "sliver-fee" }));
  }

  host.replaceChildren(svg);
  setText("exit-sliver-label", `Loupe: final ${(zoomBps / 100).toFixed(2)}% (${formatInt(zoomBps)} bps)`);
}

function encodeWordAddress(addr) {
  if (!isAddress(addr)) throw new Error("Invalid address");
  return "0".repeat(24) + addr.slice(2).toLowerCase();
}

function encodeWordUint(val) {
  const n = BigInt(val);
  if (n < 0n || n >= (1n << 256n)) throw new Error("uint256 out of range");
  return n.toString(16).padStart(64, "0");
}

function encodeMintErc20(to, amountWei) {
  return `0x40c10f19${encodeWordAddress(to)}${encodeWordUint(amountWei)}`;
}

function encodeApprove(spender, amountOrId) {
  return `0x095ea7b3${encodeWordAddress(spender)}${encodeWordUint(amountOrId)}`;
}

function encodeAaveSupply(asset, amountWei, onBehalfOf) {
  return `0x617ba037${encodeWordAddress(asset)}${encodeWordUint(amountWei)}${encodeWordAddress(onBehalfOf)}${encodeWordUint(0n)}`;
}

function setRadioVisual(groupId, dataKey, value) {
  const grp = $(groupId);
  if (!grp) return;
  grp.querySelectorAll('[role="radio"]').forEach((btn) => {
    const active = btn.dataset[dataKey] === value;
    btn.setAttribute("aria-checked", active ? "true" : "false");
    btn.tabIndex = active ? 0 : -1;
  });
}

function setSepoliaStatus(label, txHash, isError) {
  const node = $("sepolia-tx-status");
  if (!node) return;
  node.replaceChildren(document.createTextNode(label));
  if (txHash && SEPOLIA_TX_RE.test(txHash)) {
    node.appendChild(document.createTextNode(" "));
    const a = el("a", "link num", shortHex(txHash, 10, 8));
    a.href = `https://sepolia.etherscan.io/tx/${txHash}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    node.appendChild(a);
  }
  node.dataset.state = isError ? "error" : "ok";
}

async function ensureSepoliaWallet() {
  if (app.exitNet !== "sepolia") {
    throw new Error("Mainnet execution is disabled before launch.");
  }
  const eth = window.ethereum;
  if (!eth || typeof eth.request !== "function") {
    throw new Error("No EIP-1193 wallet detected (install MetaMask or open inside Safe).");
  }
  if (!app.walletAccount) {
    await connectWallet();
  }
  if (!app.walletAccount || !isAddress(app.walletAccount)) {
    throw new Error("Connect a wallet to send Sepolia sandbox transactions.");
  }
  let chainId = Number.parseInt(String(await eth.request({ method: "eth_chainId" })), 16);
  if (chainId !== SEPOLIA_CHAIN_ID) {
    await eth.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: SEPOLIA_CHAIN_HEX }],
    });
    chainId = Number.parseInt(String(await eth.request({ method: "eth_chainId" })), 16);
  }
  app.walletChainId = chainId;
  renderWalletUi();
  if (chainId !== SEPOLIA_CHAIN_ID) {
    throw new Error("Wallet must be switched to Ethereum Sepolia (chainId 11155111).");
  }
  return { eth, from: app.walletAccount };
}

async function sendSepoliaTx(to, data) {
  if (app.exitNet !== "sepolia") {
    throw new Error("Refusing transaction outside Sepolia sandbox mode.");
  }
  if (!isAddress(to) || !HEX_DATA_RE.test(data)) {
    throw new Error("Invalid transaction target or calldata.");
  }
  const { eth, from } = await ensureSepoliaWallet();
  const txHash = await eth.request({
    method: "eth_sendTransaction",
    params: [{ from, to, data }],
  });
  return String(txHash);
}

async function runSepoliaAction(label, fn) {
  if (app.sepoliaBusy) return;
  app.sepoliaBusy = true;
  setSepoliaStatus(`${label}...`, null, false);
  try {
    await fn();
  } catch (err) {
    const msg = err && typeof err.message === "string" ? err.message : "Transaction cancelled or failed.";
    setSepoliaStatus(msg, null, true);
  } finally {
    app.sepoliaBusy = false;
  }
}

async function handleSepoliaMintSteth() {
  const faceWei = parseEthToWei($("exit-face") ? $("exit-face").value : "");
  if (faceWei === null || faceWei <= 0n || faceWei > 1000n * WEI_PER_ETH) {
    setSepoliaStatus("Enter a valid tstETH amount (0 < amount <= 1,000).", null, true);
    return;
  }
  await runSepoliaAction("Minting tstETH on Sepolia", async () => {
    const { from } = await ensureSepoliaWallet();
    const hash = await sendSepoliaTx(MANIFESTS.sepolia.stETH, encodeMintErc20(from, faceWei));
    setSepoliaStatus("Minted tstETH:", hash, false);
  });
}

async function handleSepoliaApproveSteth() {
  const faceWei = parseEthToWei($("exit-face") ? $("exit-face").value : "");
  if (faceWei === null || faceWei <= 0n || faceWei > 1000n * WEI_PER_ETH) {
    setSepoliaStatus("Enter a valid tstETH amount before approving.", null, true);
    return;
  }
  await runSepoliaAction("Approving LidoWithdrawalAdapter", async () => {
    const hash = await sendSepoliaTx(
      MANIFESTS.sepolia.stETH,
      encodeApprove(MANIFESTS.sepolia.lidoAdapter, faceWei),
    );
    setSepoliaStatus("Approved LidoAdapter:", hash, false);
  });
}

async function handleSepoliaApproveTicket() {
  const tid = parseUintString($("exit-ticket-id") ? $("exit-ticket-id").value : "");
  if (!tid) {
    setSepoliaStatus("Enter a valid withdrawal request ID first.", null, true);
    return;
  }
  const mkt = $("exit-market") ? $("exit-market").value : "lido";
  const nft = mkt === "etherfi" ? MANIFESTS.sepolia.etherFiQueue : MANIFESTS.sepolia.lidoQueue;
  await runSepoliaAction(`Approving ticket #${tid} to QueueRFQ`, async () => {
    const hash = await sendSepoliaTx(nft, encodeApprove(MANIFESTS.sepolia.queueRFQ, BigInt(tid)));
    setSepoliaStatus(`Approved ticket #${tid}:`, hash, false);
  });
}

async function handleSepoliaTopUpVault() {
  const amountWei = 1000n * WEI_PER_ETH;
  await runSepoliaAction("Step 1/3 minting 1,000 tWETH", async () => {
    const { from } = await ensureSepoliaWallet();
    const h1 = await sendSepoliaTx(MANIFESTS.sepolia.weth, encodeMintErc20(from, amountWei));
    setSepoliaStatus("Step 2/3 approve TestnetAavePool (after mint tx):", h1, false);
    const h2 = await sendSepoliaTx(
      MANIFESTS.sepolia.weth,
      encodeApprove(MANIFESTS.sepolia.aavePool, amountWei),
    );
    setSepoliaStatus("Step 3/3 supply to AaveV3MakerVault (after approve tx):", h2, false);
    const h3 = await sendSepoliaTx(
      MANIFESTS.sepolia.aavePool,
      encodeAaveSupply(MANIFESTS.sepolia.weth, amountWei, MANIFESTS.sepolia.aaveV3MakerVault),
    );
    setSepoliaStatus("Supplied 1,000 atWETH to Sepolia vault:", h3, false);
  });
}

function syncExitNetworkUi() {
  const isSepolia = app.exitNet === "sepolia";
  const isSteth = app.exitMode === "steth";
  const m = isSepolia ? MANIFESTS.sepolia : MANIFESTS.mainnet;

  const sel = $("exit-market");
  if (sel && sel.options.length >= 2) {
    sel.options[0].textContent = `Lido ${isSepolia ? "mock unstETH" : "unstETH"} (${shortHex(m.lidoAdapter, 6, 4)})`;
    sel.options[1].textContent = `ether.fi ${isSepolia ? "mock NFT" : "WithdrawRequestNFT"} (${shortHex(m.etherFiAdapter, 6, 4)})`;
  }
  const fetchBtn = $("exit-fetch-quote");
  if (fetchBtn) {
    fetchBtn.textContent = isSepolia
      ? "Fetch live quote on sepolia-relay.ingot.fi"
      : "Check live quote on relay.ingot.fi";
  }
  const sandboxBar = $("sepolia-sandbox-bar");
  if (sandboxBar) sandboxBar.hidden = !isSepolia;
  const stethActions = $("sepolia-steth-actions");
  if (stethActions) stethActions.hidden = !isSteth;
  const ticketActions = $("sepolia-ticket-actions");
  if (ticketActions) ticketActions.hidden = isSteth;

  const hintBtn = $("exit-submit-hint");
  if (hintBtn) {
    hintBtn.textContent = isSepolia
      ? "Use live quote panel above to execute on Sepolia"
      : "Submit disabled before mainnet launch";
  }
}

function updateExitCalculator() {
  const isSteth = app.exitMode === "steth";
  const isSepolia = app.exitNet === "sepolia";
  const marketField = $("exit-market-field");
  const ticketField = $("exit-ticket-field");
  if (marketField) marketField.hidden = isSteth;
  if (ticketField) ticketField.hidden = isSteth;
  syncExitNetworkUi();

  setText(
    "exit-face-label",
    isSteth
      ? `Amount (${isSepolia ? "tstETH" : "stETH"}, max 1,000 per request)`
      : `Ticket face value (${isSepolia ? "tETH" : "ETH"})`,
  );
  setText(
    "exit-mode-note",
    isSteth
      ? "LidoWithdrawalAdapter requests the withdrawal and sells the resulting unstETH NFT atomically. minSellerPayout subtracts 4 wei for stETH share rounding."
      : "QueueRFQ transfers your existing withdrawal NFT directly to the maker Safe in exchange for WETH in one atomic transaction.",
  );

  const faceInput = $("exit-face");
  const daysInput = $("exit-days");
  const aprInput = $("exit-apr");
  if (!faceInput || !daysInput || !aprInput) return;

  const faceWei = parseEthToWei(faceInput.value);
  const days = Number(daysInput.value);
  const apr = Number(aprInput.value);

  const norm = faceInput.value.trim().replace(/,/g, "");
  document.querySelectorAll("#exit-presets .preset-btn").forEach((b) => {
    b.setAttribute("aria-pressed", b.dataset.eth === norm ? "true" : "false");
  });

  if (faceWei === null || faceWei <= 0n || !Number.isFinite(days) || days < 0 || !Number.isFinite(apr) || apr < 0) {
    setText("exit-receive", "--");
    setText("exit-receive-sub", "Enter a positive amount, wait days, and APR.");
    setText("exit-min-wei", "--");
    app.exitMinWei = 0n;
    return;
  }

  if (isSteth && faceWei > 1000n * WEI_PER_ETH) {
    setText("exit-receive", "--");
    setText("exit-receive-sub", "Single Lido withdrawal request cap is 1,000 stETH.");
    setText("exit-min-wei", "--");
    app.exitMinWei = 0n;
    return;
  }

  const discountCbp = discountCbpForApr(apr, days);
  const q = quotePayout(faceWei, discountCbp, PROTOCOL_FEE_CBP);
  if (!q) {
    setText("exit-receive", "--");
    setText("exit-receive-sub", "Discount and fee exceed face value.");
    app.exitMinWei = 0n;
    return;
  }

  const discountWei = faceWei - q.gross;
  const discBps = Number(discountCbp) / 100;
  const totalBps = discBps + Number(PROTOCOL_FEE_CBP) / 100;
  const minWei = isSteth && q.seller > STETH_ROUNDING_SLACK_WEI ? q.seller - STETH_ROUNDING_SLACK_WEI : q.seller;
  app.exitMinWei = minWei;

  const usd = formatUsdExactFromWei(q.seller, app.ethUsdCents);
  setText("exit-receive", `${formatWeiToEth(q.seller, 6)} WETH`);
  setText("exit-receive-sub", usd ? `${usd} | ${q.seller.toString()} wei` : `${q.seller.toString()} wei`);
  setText("exit-face-out", `${formatWeiToEth(faceWei, 6)} ETH`);
  setText("exit-disc-out", `-${discBps.toFixed(2)} bps (-${formatWeiToEth(discountWei, 6)} ETH)`);
  setText("exit-gross-out", `${formatWeiToEth(q.gross, 6)} WETH`);
  setText("exit-fee-out", `-2.00 bps (-${formatWeiToEth(q.fee, 6)} WETH)`);
  setText("exit-allin-out", `${totalBps.toFixed(2)} bps (${formatWeiToEth(faceWei - q.seller, 6)} ETH)`);
  setText("exit-min-label", isSteth ? "minSellerPayout (wei, less 4 wei stETH slack)" : "minSellerPayout (wei)");
  setText("exit-min-wei", minWei.toString());

  const holds = q.seller + q.fee === q.gross && q.gross <= faceWei;
  setStatusBadge("exit-invariant", holds, holds ? "seller + fee == gross <= face" : "Check failed");
  renderMiniSliver(faceWei, q.seller, discountWei, q.fee, totalBps);
}

function makeKvRow(label, valueText, isMono) {
  const row = el("div", "kv-row");
  row.appendChild(el("dt", "", label));
  row.appendChild(el("dd", isMono ? "num" : "", valueText));
  return row;
}

async function fetchLiveQuote() {
  const btn = $("exit-fetch-quote");
  const chip = $("exit-live-chip");
  const body = $("exit-live-body");
  if (!body || !chip) return;

  const isSteth = app.exitMode === "steth";
  const isSepolia = app.exitNet === "sepolia";
  const relayBase = isSepolia ? SEPOLIA_RELAY_BASE : RELAY_BASE;
  const relayHost = isSepolia ? "sepolia-relay.ingot.fi" : "relay.ingot.fi";
  const manifest = isSepolia ? MANIFESTS.sepolia : MANIFESTS.mainnet;
  const marketKey = isSteth ? "lido" : ($("exit-market") ? $("exit-market").value : "lido");
  const adapter = marketKey === "etherfi" ? manifest.etherFiAdapter : manifest.lidoAdapter;
  const payoutUnit = isSepolia ? "tWETH" : "WETH";

  const params = new URLSearchParams();
  params.set("adapter", adapter);

  if (isSteth) {
    const faceWei = parseEthToWei($("exit-face") ? $("exit-face").value : "");
    if (faceWei === null || faceWei <= 0n) {
      chip.textContent = "Invalid input";
      const note = el("div", "state-note");
      note.appendChild(el("span", "state-note-title", "Invalid stETH amount"));
      note.appendChild(document.createTextNode("Enter a positive decimal amount before querying /v1/quote."));
      body.replaceChildren(note);
      return;
    }
    params.set("stETH", faceWei.toString());
  } else {
    const tid = parseUintString($("exit-ticket-id") ? $("exit-ticket-id").value : "");
    if (!tid) {
      chip.textContent = "Invalid input";
      const note = el("div", "state-note");
      note.appendChild(el("span", "state-note-title", "Invalid ticket ID"));
      note.appendChild(document.createTextNode("Enter an unsigned integer withdrawal request ID."));
      body.replaceChildren(note);
      return;
    }
    params.set("ticketId", tid);
  }

  const withSeller = Boolean(app.walletAccount && isAddress(app.walletAccount));
  if (withSeller) {
    params.set("seller", app.walletAccount);
  }

  if (btn) btn.disabled = true;
  chip.textContent = "Querying";
  const loading = el("div", "state-note");
  loading.appendChild(el("span", "skeleton", `Requesting GET /v1/quote from ${relayHost}`));
  body.replaceChildren(loading);

  try {
    let fellBackUnsignedSeller = false;
    let res = await fetch(`${relayBase}/v1/quote?${params.toString()}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch (_e) {
      payload = null;
    }

    // On Sepolia liquid tstETH exits, a connected wallet without minted/approved tstETH fails
    // on-chain simulation with BALANCE/ALLOWANCE. Retry unsigned-seller so the user can inspect
    // the live signed bid and mint/approve right from the sandbox bar.
    if (!res.ok && isSepolia && isSteth && withSeller && res.status === 404) {
      const reasonStr = String((payload && payload.error && payload.error.reason) || "");
      if (reasonStr.includes("BALANCE") || reasonStr.includes("ALLOWANCE") || reasonStr === "simulation_failed") {
        params.delete("seller");
        res = await fetch(`${relayBase}/v1/quote?${params.toString()}`, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        try {
          payload = await res.json();
        } catch (_e) {
          payload = null;
        }
        if (res.ok) fellBackUnsignedSeller = true;
      }
    }

    if (!res.ok) {
      const errObj = payload && payload.error ? payload.error : {};
      const code = String(errObj.code || `http_${res.status}`);
      const reason = errObj.reason ? ` (${String(errObj.reason)})` : "";
      const isNoBid = res.status === 404 || code === "no_fillable_quote";
      chip.textContent = isNoBid ? "No live bids" : `HTTP ${res.status}`;
      const note = el("div", "state-note");
      note.appendChild(el("span", "state-note-title", isNoBid ? "No live bids" : `Relay returned HTTP ${res.status}`));
      const tail = isSepolia
        ? " Check that the Sepolia vault signer is active and has atWETH liquidity (top up below if drained)."
        : " Contracts are in pre-launch; no active mainnet makers are quoting yet. Switch Network to Sepolia (live) to test real bids.";
      const detail = errObj.message
        ? `${String(errObj.message)}${reason}.${tail}`
        : `No fillable quote was returned for this request (HTTP ${res.status}).`;
      note.appendChild(document.createTextNode(detail));
      body.replaceChildren(note);
      return;
    }

    const face = parseUintString(payload && payload.faceValue);
    const gross = parseUintString(payload && payload.grossPayout);
    const fee = parseUintString(payload && payload.fee);
    const seller = parseUintString(payload && payload.sellerPayout);
    const discCbp = payload && payload.bid && Number.isInteger(payload.bid.discountCbp) ? BigInt(payload.bid.discountCbp) : null;
    if (!face || !gross || !fee || !seller || discCbp === null) {
      chip.textContent = "Rejected";
      const note = el("div", "state-note");
      note.appendChild(el("span", "state-note-title", "Malformed quote payload"));
      note.appendChild(document.createTextNode("The relay response failed local schema checks and was discarded."));
      body.replaceChildren(note);
      return;
    }

    const local = quotePayout(BigInt(face), discCbp, PROTOCOL_FEE_CBP);
    const verified = Boolean(
      local &&
        local.gross === BigInt(gross) &&
        local.fee === BigInt(fee) &&
        local.seller === BigInt(seller),
    );

    if (!verified) {
      chip.textContent = "Mismatch";
      const note = el("div", "state-note");
      note.appendChild(el("span", "state-note-title", "Arithmetic verification failed"));
      note.appendChild(document.createTextNode("Relay payout did not match QueueRFQ.quotePayout recomputed in this browser."));
      body.replaceChildren(note);
      return;
    }

    chip.textContent = isSepolia ? "Sepolia live bid" : "Signed bid";
    const okNote = el("div", "state-note state-note--ok");
    okNote.appendChild(el("span", "state-note-title", "Live signed quote verified in browser"));
    okNote.appendChild(
      document.createTextNode(
        fellBackUnsignedSeller
          ? "Local BigInt math matched. Mint and approve tstETH on the left before executing fill."
          : "Local BigInt arithmetic matched relay figures.",
      ),
    );

    const validUntil = Number(payload.validUntil || payload.bid.deadline || 0);
    const ttlLeft = validUntil > 0 ? Math.max(0, validUntil - Math.floor(Date.now() / 1000)) : 0;

    const dl = el("dl", "kv sec-gap");
    dl.appendChild(makeKvRow("Network", isSepolia ? "Sepolia (chainId 11155111)" : "Mainnet (chainId 1)", true));
    dl.appendChild(makeKvRow("bidHash", shortHex(payload.bidHash, 10, 8), true));
    dl.appendChild(makeKvRow("Maker", shortHex(payload.bid.maker, 8, 6), true));
    dl.appendChild(makeKvRow("Discount", `${(Number(discCbp) / 100).toFixed(2)} bps (${discCbp.toString()} cbp)`, true));
    dl.appendChild(makeKvRow("Seller payout", `${formatWeiToEth(BigInt(seller), 6)} ${payoutUnit}`, true));
    dl.appendChild(makeKvRow("Protocol fee", `${formatWeiToEth(BigInt(fee), 6)} ${payoutUnit}`, true));
    dl.appendChild(makeKvRow("Valid until", validUntil > 0 ? `${validUntil} (~${ttlLeft}s)` : "--", true));
    dl.appendChild(makeKvRow("Simulated on-chain", payload.simulated ? "true" : "false", true));

    const wrap = el("div", "stack");
    wrap.appendChild(okNote);
    wrap.appendChild(dl);

    if (payload.call && typeof payload.call.data === "string" && HEX_DATA_RE.test(payload.call.data)) {
      const actions = el("div", "actions-row");
      const expectedTo = isSteth ? manifest.lidoAdapter : manifest.queueRFQ;
      const targetMatches =
        isAddress(payload.call.to) && payload.call.to.toLowerCase() === expectedTo.toLowerCase();

      if (isSepolia && targetMatches) {
        const execBtn = el(
          "button",
          "btn btn-primary btn-sm",
          isSteth ? "3. Execute atomic fill (Sepolia)" : "Execute fillBid (Sepolia)",
        );
        execBtn.type = "button";
        const execStatus = el("p", "subtle num");
        execBtn.addEventListener("click", async () => {
          if (validUntil > 0 && Math.floor(Date.now() / 1000) >= validUntil) {
            execStatus.textContent = "Quote expired. Click Fetch live quote for a fresh 290 s bid.";
            return;
          }
          execBtn.disabled = true;
          execStatus.textContent = "Awaiting Sepolia wallet confirmation...";
          try {
            const txHash = await sendSepoliaTx(expectedTo, payload.call.data);
            execStatus.replaceChildren(document.createTextNode("Fill broadcast: "));
            if (SEPOLIA_TX_RE.test(txHash)) {
              const link = el("a", "link num", shortHex(txHash, 10, 8));
              link.href = `https://sepolia.etherscan.io/tx/${txHash}`;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              execStatus.appendChild(link);
            } else {
              execStatus.appendChild(document.createTextNode(txHash));
            }
          } catch (err) {
            execStatus.textContent =
              err && typeof err.message === "string" ? err.message : "Transaction cancelled or reverted.";
          } finally {
            execBtn.disabled = false;
          }
        });
        actions.appendChild(execBtn);
        const copyCall = el("button", "btn btn-secondary btn-sm", "Copy calldata");
        copyCall.type = "button";
        copyCall.addEventListener("click", () => copyWithFeedback(copyCall, () => payload.call.data));
        actions.appendChild(copyCall);
        wrap.appendChild(actions);
        wrap.appendChild(execStatus);
      } else {
        const copyCall = el("button", "btn btn-secondary btn-sm", "Copy calldata");
        copyCall.type = "button";
        copyCall.addEventListener("click", () => copyWithFeedback(copyCall, () => payload.call.data));
        actions.appendChild(copyCall);
        wrap.appendChild(actions);
      }
    }

    body.replaceChildren(wrap);
  } catch (_err) {
    chip.textContent = "Unreachable";
    const note = el("div", "state-note");
    note.appendChild(el("span", "state-note-title", `Could not reach ${relayHost}`));
    note.appendChild(document.createTextNode("Check your network connection and try again."));
    body.replaceChildren(note);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function curveBps(aprPct, day) {
  const cbp = discountCbpForApr(aprPct, day);
  const total = app.curveBasis === "allin" ? cbp + PROTOCOL_FEE_CBP : cbp;
  return Number(total) / 100;
}

function updateCurveReadout(day) {
  app.curveDay = Math.max(1, Math.min(14, Math.round(day)));
  setText("cr-day", `${app.curveDay} ${app.curveDay === 1 ? "day" : "days"}`);
  setText("cr-5", `${curveBps(5, app.curveDay).toFixed(2)} bps`);
  setText("cr-10", `${curveBps(10, app.curveDay).toFixed(2)} bps`);
  setText("cr-15", `${curveBps(15, app.curveDay).toFixed(2)} bps`);
}

function renderTermCurve() {
  const host = $("curve-host");
  if (!host) return;

  const W = 960;
  const H = 290;
  const pad = { l: 46, r: 22, t: 24, b: 36 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;

  const obs = app.benchmark
    .filter((r) => r.quality === "live" && r.bestDexBps !== null && r.waitDays !== null && r.waitDays >= 1 && r.waitDays <= 14)
    .map((r) => ({ x: r.waitDays, y: r.bestDexBps, label: `${r.label}: ${r.bestDexBps.toFixed(2)} bps` }));

  const maxLine = curveBps(15, 14);
  const maxObs = obs.length ? Math.max(...obs.map((o) => o.y)) : 0;
  const rawMax = Math.max(maxLine, maxObs, 20);
  const stepY = rawMax > 80 ? 20 : rawMax > 40 ? 15 : 10;
  const yMax = Math.ceil(rawMax / stepY) * stepY;

  const X = (d) => pad.l + ((d - 1) / 13) * iw;
  const Y = (v) => pad.t + ih - (Math.max(0, Math.min(v, yMax)) / yMax) * ih;

  const svg = svgEl("svg", {
    class: "chart-svg",
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    tabindex: "0",
    "aria-label": "Term structure discount curve for 5%, 10%, and 15% APR across 1 to 14 days to maturity.",
  });

  for (let y = 0; y <= yMax; y += stepY) {
    const py = Y(y).toFixed(1);
    svg.appendChild(svgEl("line", { class: "chart-grid", x1: pad.l, x2: W - pad.r, y1: py, y2: py }));
    const lbl = svgEl("text", { class: "chart-axis", x: pad.l - 8, y: (Y(y) + 4).toFixed(1), "text-anchor": "end" });
    lbl.textContent = String(y);
    svg.appendChild(lbl);
  }

  const xTicks = [1, 2, 3, 4, 5, 7, 9, 11, 14];
  xTicks.forEach((d) => {
    const px = X(d).toFixed(1);
    svg.appendChild(svgEl("line", { class: "chart-grid", x1: px, x2: px, y1: pad.t + ih, y2: pad.t + ih + 5 }));
    const lbl = svgEl("text", { class: "chart-axis", x: px, y: pad.t + ih + 19, "text-anchor": "middle" });
    lbl.textContent = `${d}d`;
    svg.appendChild(lbl);
  });

  const yTitle = svgEl("text", { class: "chart-axis-title", x: pad.l, y: 13, "text-anchor": "start" });
  yTitle.textContent = app.curveBasis === "allin" ? "All-in seller cost (bps)" : "Maker discount (bps)";
  svg.appendChild(yTitle);

  const xTitle = svgEl("text", { class: "chart-axis-title", x: W - pad.r, y: H - 4, "text-anchor": "end" });
  xTitle.textContent = "Days to maturity";
  svg.appendChild(xTitle);

  function addSeriesPath(aprPct, cls, includeFee) {
    let dStr = "";
    for (let d = 1; d <= 14; d += 1) {
      const cbp = discountCbpForApr(aprPct, d);
      const val = Number(includeFee ? cbp + PROTOCOL_FEE_CBP : cbp) / 100;
      dStr += `${d === 1 ? "M" : "L"}${X(d).toFixed(1)} ${Y(val).toFixed(1)}`;
    }
    svg.appendChild(svgEl("path", { class: `chart-line ${cls}`, d: dStr }));
  }

  if (app.wethAprPct !== null && app.wethAprPct > 0) {
    addSeriesPath(app.wethAprPct, "chart-line--aave", false);
    const legAave = $("leg-aave");
    if (legAave) legAave.hidden = false;
    setText("leg-aave-text", `Aave v3 WETH base (${app.wethAprPct.toFixed(2)}%)`);
  }

  const withFee = app.curveBasis === "allin";
  addSeriesPath(5, "chart-line--5", withFee);
  addSeriesPath(10, "chart-line--10", withFee);
  addSeriesPath(15, "chart-line--15", withFee);

  const legObs = $("leg-obs");
  if (legObs) legObs.hidden = obs.length === 0;
  obs.forEach((o) => {
    const dot = svgEl("circle", {
      class: "chart-dot--obs",
      cx: X(o.x).toFixed(1),
      cy: Y(o.y).toFixed(1),
      r: 4,
    });
    const t = svgEl("title");
    t.textContent = o.label;
    dot.appendChild(t);
    svg.appendChild(dot);
  });

  const cross = svgEl("line", { class: "chart-cross", y1: pad.t, y2: pad.t + ih });
  const dot5 = svgEl("circle", { class: "chart-dot chart-dot--5", r: 3.5 });
  const dot10 = svgEl("circle", { class: "chart-dot chart-dot--10", r: 4 });
  const dot15 = svgEl("circle", { class: "chart-dot chart-dot--15", r: 3.5 });
  svg.appendChild(cross);
  svg.appendChild(dot5);
  svg.appendChild(dot10);
  svg.appendChild(dot15);

  function moveCursor(day) {
    const clamped = Math.max(1, Math.min(14, Math.round(day)));
    const px = X(clamped).toFixed(1);
    cross.setAttribute("x1", px);
    cross.setAttribute("x2", px);
    dot5.setAttribute("cx", px);
    dot5.setAttribute("cy", Y(curveBps(5, clamped)).toFixed(1));
    dot10.setAttribute("cx", px);
    dot10.setAttribute("cy", Y(curveBps(10, clamped)).toFixed(1));
    dot15.setAttribute("cx", px);
    dot15.setAttribute("cy", Y(curveBps(15, clamped)).toFixed(1));
    updateCurveReadout(clamped);
  }

  const hit = svgEl("rect", { class: "chart-hit", x: pad.l, y: pad.t, width: iw, height: ih });
  const dayFromPointer = (ev) => {
    const box = svg.getBoundingClientRect();
    if (!box.width) return app.curveDay;
    const svgX = ((ev.clientX - box.left) / box.width) * W;
    return 1 + ((svgX - pad.l) / iw) * 13;
  };
  hit.addEventListener("pointermove", (ev) => moveCursor(dayFromPointer(ev)));
  hit.addEventListener("pointerdown", (ev) => moveCursor(dayFromPointer(ev)));
  svg.appendChild(hit);

  svg.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowRight") { ev.preventDefault(); moveCursor(app.curveDay + 1); }
    else if (ev.key === "ArrowLeft") { ev.preventDefault(); moveCursor(app.curveDay - 1); }
    else if (ev.key === "Home") { ev.preventDefault(); moveCursor(1); }
    else if (ev.key === "End") { ev.preventDefault(); moveCursor(14); }
  });

  moveCursor(app.curveDay);
  host.replaceChildren(svg);
}

function pickNum(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

function normalizeBenchmark(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw.latest || raw.rows || raw.spreads || raw.benchmarks || raw.entries || raw.quotes || [])
      : [];
  if (!Array.isArray(list)) return [];
  return list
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
        ingotAllInBps = Number(discountCbpForApr(MODEL_APR_PCT, refDays) + PROTOCOL_FEE_CBP) / 100;
      }
      const explicitSav = pickNum(item, ["sellerSavingsBps", "savingsBps", "savings_bps"]);
      const savingsBps = explicitSav !== null ? explicitSav : bestDexBps !== null ? bestDexBps - ingotAllInBps : null;
      const flagged = item.dexFlagged === true || item.dex_flagged === 1;
      const qRaw = String(item.quality || item.status || (bestDexBps !== null ? "live" : "unavailable")).toLowerCase();
      const quality = flagged || qRaw === "outlier" || qRaw === "no_route"
        ? "outlier"
        : bestDexBps !== null && (qRaw === "live" || qRaw === "ok")
          ? "live"
          : "unavailable";
      return { label, waitDays, cowBps, kyberBps, bestDexBps, bestVenue, ingotAllInBps, savingsBps, quality };
    });
}

function renderMarketsBenchmark() {
  const body = $("mkt-bench-body");
  if (!body) return;
  setText("mkt-bench-meta", app.benchmarkMeta);

  if (!app.benchmark.length) {
    const note = el("div", "state-note");
    note.appendChild(el("span", "state-note-title", app.benchmarkStatus === "error" ? "Benchmark feed unavailable" : "No benchmark rows recorded yet"));
    note.appendChild(document.createTextNode(
      app.benchmarkStatus === "error"
        ? "Could not load relay.ingot.fi/v1/benchmark. DEX prices are withheld rather than simulated."
        : "No DEX depth rows are recorded yet on relay.ingot.fi/v1/benchmark. Values are withheld rather than simulated.",
    ));
    const td = el("td", "wrap-cell");
    td.colSpan = 7;
    td.appendChild(note);
    const tr = el("tr");
    tr.appendChild(td);
    body.replaceChildren(tr);
    return;
  }

  const rows = app.benchmark.map((r) => {
    const tr = el("tr");
    const th = el("th", "", r.label);
    th.scope = "row";
    tr.appendChild(th);
    tr.appendChild(el("td", "r num", r.cowBps !== null ? `${r.cowBps.toFixed(2)} bps` : "--"));
    tr.appendChild(el("td", "r num", r.kyberBps !== null ? `${r.kyberBps.toFixed(2)} bps` : "--"));
    const best = el("td", "r num", r.bestDexBps !== null ? `${r.bestDexBps.toFixed(2)} bps` : "--");
    if (r.bestVenue) best.appendChild(el("span", "cell-sub", r.bestVenue));
    tr.appendChild(best);
    tr.appendChild(el("td", "r num", `${r.ingotAllInBps.toFixed(2)} bps`));
    const diff = el("td", "r num");
    if (r.quality === "live" && r.savingsBps !== null) {
      const pos = r.savingsBps > 0;
      const sign = pos ? "+" : r.savingsBps < 0 ? "-" : "";
      diff.appendChild(el("span", pos ? "diff-pos" : "diff-neg", `${sign}${Math.abs(r.savingsBps).toFixed(2)} bps`));
    } else {
      diff.appendChild(el("span", "muted", "--"));
    }
    tr.appendChild(diff);
    const st = el("td");
    const chipLabel = r.quality === "live" ? "Live" : r.quality === "outlier" ? "No route" : "Unavailable";
    st.appendChild(el("span", r.quality === "live" ? "chip chip--verified" : "chip", chipLabel));
    tr.appendChild(st);
    return tr;
  });
  body.replaceChildren(...rows);
}

function renderMarketsQueues(errorText) {
  const body = $("mkt-q-body");
  if (!body) return;
  const d = app.queues;
  if (!d) {
    const note = el("div", "state-note");
    note.appendChild(el("span", "state-note-title", "Queue snapshot unavailable"));
    note.appendChild(document.createTextNode(errorText || "Waiting for relay.ingot.fi/v1/queues."));
    const td = el("td", "wrap-cell");
    td.colSpan = 7;
    td.appendChild(note);
    const tr = el("tr");
    tr.appendChild(td);
    body.replaceChildren(tr);
    return;
  }

  const markets = Array.isArray(d.markets) ? d.markets : [];
  if (!markets.length) {
    renderMarketsQueues("Relay returned an empty markets array.");
    return;
  }

  const rows = markets.map((m) => {
    const tr = el("tr");
    const name = m.kind === "lido" ? "Lido unstETH" : m.kind === "etherfi" ? "ether.fi WithdrawRequestNFT" : String(m.label || m.kind);
    const th = el("th", "", name);
    th.scope = "row";
    tr.appendChild(th);

    const ok = m.paused === false && m.bunker !== true;
    const statusLabel = m.bunker ? "Bunker mode" : m.paused ? "Paused" : "Active";
    const stCell = el("td");
    const badge = el("span", ok ? "status-inline status-inline--ok" : "status-inline");
    const dot = el("span", ok ? "dot dot--verified" : "dot");
    dot.setAttribute("aria-hidden", "true");
    badge.appendChild(dot);
    badge.appendChild(document.createTextNode(statusLabel));
    stCell.appendChild(badge);
    tr.appendChild(stCell);

    const hasWei = typeof m.pendingFaceWei === "string" && /^\d+$/.test(m.pendingFaceWei);
    const wei = hasWei ? BigInt(m.pendingFaceWei) : null;
    tr.appendChild(el("td", "r num", wei !== null ? `${formatWeiToEth(wei, 2)} ETH` : "Not on-chain"));
    tr.appendChild(el("td", "r num", wei !== null ? formatUsdCompactFromWei(wei, app.ethUsdCents) : "--"));
    tr.appendChild(el("td", "r num", typeof m.pendingCount === "number" ? formatInt(m.pendingCount) : "--"));
    tr.appendChild(el("td", "r num", m.lastFinalizedId && m.lastRequestId ? `#${m.lastFinalizedId} -> #${m.lastRequestId}` : "--"));
    tr.appendChild(el("td", "num", shortHex(m.adapter, 8, 6)));
    return tr;
  });
  body.replaceChildren(...rows);
}

function updateMakerBuilder() {
  const manifest = MANIFESTS[app.makerNet] || MANIFESTS.mainnet;
  const adapter = app.makerQueue === "etherfi" ? manifest.etherFiAdapter : manifest.lidoAdapter;
  const payoutToken = manifest.weth;

  const makerRaw = ($("mk-maker") ? $("mk-maker").value : "").trim();
  const recipientRaw = ($("mk-recipient") ? $("mk-recipient").value : "").trim();
  const makerAddr = isAddress(makerRaw) ? makerRaw : "0x1111111111111111111111111111111111111111";
  const recipientAddr = isAddress(recipientRaw) ? recipientRaw : "0x2222222222222222222222222222222222222222";

  const minFaceWei = parseEthToWei($("mk-min-face") ? $("mk-min-face").value : "") ?? (10n * WEI_PER_ETH);
  const maxFaceWei = parseEthToWei($("mk-max-face") ? $("mk-max-face").value : "") ?? (1000n * WEI_PER_ETH);
  const maxTotalWei = parseEthToWei($("mk-max-total") ? $("mk-max-total").value : "") ?? (5000n * WEI_PER_ETH);
  const maxQueuePos = parseUintString($("mk-pos") ? $("mk-pos").value : "") ?? "2500";
  const nonce = parseUintString($("mk-nonce") ? $("mk-nonce").value : "") ?? "1";

  const days = Number($("mk-days") ? $("mk-days").value : DEFAULT_MODEL_DAYS);
  const apr = Number($("mk-apr") ? $("mk-apr").value : MODEL_APR_PCT);
  const manualRaw = ($("mk-manual-cbp") ? $("mk-manual-cbp").value : "").trim();
  const ttlRaw = Number($("mk-ttl") ? $("mk-ttl").value : 300);
  const ttlSec = Number.isFinite(ttlRaw) ? Math.max(30, Math.min(86400, Math.round(ttlRaw))) : 300;

  let discountCbp;
  if (/^\d{1,6}$/.test(manualRaw) && Number(manualRaw) >= 1 && Number(manualRaw) <= 999_000) {
    discountCbp = BigInt(manualRaw);
  } else {
    discountCbp = discountCbpForApr(Number.isFinite(apr) ? apr : MODEL_APR_PCT, Number.isFinite(days) ? days : DEFAULT_MODEL_DAYS);
    if (discountCbp < 1n) discountCbp = 1n;
  }

  const requireSafe = Boolean($("mk-safe") && $("mk-safe").checked);
  const allowClaimable = Boolean($("mk-claimable") && $("mk-claimable").checked);
  const useCallback = Boolean($("mk-callback") && $("mk-callback").checked);
  const deadline = Math.floor(Date.now() / 1000) + ttlSec;

  const q = quotePayout(maxFaceWei, discountCbp, PROTOCOL_FEE_CBP);
  const discBps = Number(discountCbp) / 100;
  const impliedApr = Number.isFinite(days) && days > 0 ? (Number(discountCbp) / 1_000_000) * (365 / days) * 100 : null;
  const spread = impliedApr !== null && app.wethAprPct !== null ? impliedApr - app.wethAprPct : null;

  setText("mk-cbp-chip", `${discountCbp.toString()} cbp`);
  setText("mk-sum-disc", `${discountCbp.toString()} cbp (${discBps.toFixed(2)} bps)`);
  setText(
    "mk-sum-spread",
    spread !== null
      ? `${spread >= 0 ? "+" : "-"}${Math.abs(spread).toFixed(2)}% over ${app.wethAprPct.toFixed(2)}% Aave base`
      : impliedApr !== null
        ? `${impliedApr.toFixed(2)}% implied APR`
        : "--",
  );
  setText("mk-sum-gross", q ? `${formatWeiToEth(q.gross, 6)} WETH` : "--");
  setText("mk-sum-seller", q ? `${formatWeiToEth(q.seller, 6)} WETH` : "--");
  setText("mk-sum-rfq", manifest.queueRFQ);
  setText("mk-sum-domain", shortHex(manifest.domainSeparator, 12, 10));

  const wirePayload = {
    chainId: manifest.chainId,
    bid: {
      maker: makerAddr,
      recipient: recipientAddr,
      adapter,
      payoutToken,
      discountCbp: Number(discountCbp),
      maxQueuePos,
      minFaceValue: minFaceWei.toString(),
      maxFaceValue: maxFaceWei.toString(),
      maxTotalFace: maxTotalWei.toString(),
      deadline,
      nonce,
      requireSafe,
      allowClaimable,
      useCallback,
    },
    signature: "0x<SIGNATURE_FROM_REMOTE_SIGNER_URL>",
  };

  app.makerJsonText = JSON.stringify(wirePayload, null, 2);
  setText("mk-json", app.makerJsonText);

  const cliLines = [
    `# Sign via remote Web3Signer or AWS KMS proxy`,
    `# (plaintext private keys blocked on chainId 1)`,
    `SIGNER_URL=https://signer.internal/sign \\`,
    `RELAY_URL=https://relay.ingot.fi \\`,
    `CHAIN_ID=${manifest.chainId} \\`,
    `  python scripts/maker_bot.py --live \\`,
    `    --vault ${makerAddr} \\`,
    `    --recipient ${recipientAddr} \\`,
    `    --adapter ${adapter} \\`,
    `    --target-apr ${(Number.isFinite(apr) ? apr : MODEL_APR_PCT).toFixed(1)} \\`,
    `    --max-total-wei ${maxTotalWei.toString()}`,
    ``,
    `# Direct wire submission once signed by SIGNER_URL`,
    `curl -sS -X POST https://relay.ingot.fi/v1/bids \\`,
    `  -H "Content-Type: application/json" \\`,
    `  --data-binary @signed-bid.json`,
  ];
  app.makerCliText = cliLines.join("\n");
  setText("mk-cli", app.makerCliText);
}

function renderSecurityStatic() {
  const tbody = $("sec-contracts-body");
  if (tbody) {
    const trs = V1_CORE_CONTRACTS.map((c) => {
      const tr = el("tr");
      const th = el("th", "num", c.name);
      th.scope = "row";
      tr.appendChild(th);
      tr.appendChild(el("td", "r num", formatInt(c.sloc)));
      tr.appendChild(el("td", "r num", c.runtime > 0 ? formatInt(c.runtime) : "0 (interface)"));
      tr.appendChild(el("td", "r num", c.creation > 0 ? formatInt(c.creation) : "0"));
      const pct = c.runtime > 0 ? `${((c.runtime / EIP170_LIMIT) * 100).toFixed(1)}%` : "--";
      tr.appendChild(el("td", "r num", pct));
      tr.appendChild(el("td", "muted", c.role));
      return tr;
    });
    const totalRow = el("tr");
    const totalTh = el("th", "", "Total v1-core");
    totalTh.scope = "row";
    totalRow.appendChild(totalTh);
    totalRow.appendChild(el("td", "r num", "909"));
    totalRow.appendChild(el("td", "r num", "30,584"));
    totalRow.appendChild(el("td", "r num", "32,469"));
    totalRow.appendChild(el("td", "r num", "max 38.6%"));
    totalRow.appendChild(el("td", "muted", "Zero external dependencies"));
    trs.push(totalRow);
    tbody.replaceChildren(...trs);
  }

  function fillManifest(id, m) {
    const dl = $(id);
    if (!dl) return;
    const rows = [
      makeKvRow("QueueRFQ", m.queueRFQ, true),
      makeKvRow("LidoWithdrawalAdapter", m.lidoAdapter, true),
      makeKvRow("EtherFiWithdrawalAdapter", m.etherFiAdapter, true),
    ];
    if (m.aaveV3MakerVault) rows.push(makeKvRow("AaveV3MakerVault", m.aaveV3MakerVault, true));
    rows.push(
      makeKvRow("Payout token (WETH)", m.weth, true),
      makeKvRow(m.isLive ? "feeRecipient" : "Placeholder feeRecipient", m.feeRecipient, true),
      makeKvRow("EIP-712 domainSeparator", shortHex(m.domainSeparator, 14, 10), true),
      makeKvRow(m.isLive ? "Deploy gas paid" : "Dry-run deploy gas", m.gasText, true),
    );
    if (m.genesisFillTx) {
      rows.push(makeKvRow("Genesis BidFilled tx", `${shortHex(m.genesisFillTx, 14, 10)} (${m.genesisFillMeta})`, true));
    }
    dl.replaceChildren(...rows);
  }
  fillManifest("sec-manifest-mainnet", MANIFESTS.mainnet);
  fillManifest("sec-manifest-sepolia", MANIFESTS.sepolia);
}

async function loadQueues() {
  const dot = $("feed-dot");
  try {
    const res = await fetch(`${RELAY_BASE}/v1/queues`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      if (dot) dot.className = "dot";
      setText("feed-text", `HTTP ${res.status}`);
      renderMarketsQueues(`Relay returned HTTP ${res.status}.`);
      return;
    }
    const data = await res.json();
    app.queues = data;
    app.ethUsdCents = parseUsdToCents(data.ethUsd);
    app.wethAprPct = data.aave && typeof data.aave.wethSupplyAprBps === "number"
      ? data.aave.wethSupplyAprBps / 100
      : null;

    const blockText = typeof data.blockNumber === "number" ? formatInt(data.blockNumber) : "--";
    if (dot) dot.className = data.stale ? "dot" : "dot dot--verified";
    setText("feed-text", `Block ${blockText}`);
    setText("mkt-q-block", `Block #${blockText}`);

    if (data.ethUsd) {
      const usdFmt = Number(data.ethUsd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      setText("foot-eth", `ETH $${usdFmt}`);
    }

    const wethText = app.wethAprPct !== null ? `${app.wethAprPct.toFixed(2)}%` : "--";
    const usdcText = data.aave && typeof data.aave.usdcSupplyAprBps === "number"
      ? `${(data.aave.usdcSupplyAprBps / 100).toFixed(2)}%`
      : "--";
    setText("curve-aave-note", `Aave v3 base supply APR: WETH ${wethText} · USDC ${usdcText}`);
    setText("mkt-q-meta", `2-of-3 quorum at block ${blockText} (${data.stale ? "stale" : "live"}, ${data.ageSec ?? 0}s old) · Aave WETH ${wethText} / USDC ${usdcText}`);

    const markets = Array.isArray(data.markets) ? data.markets : [];
    const lido = markets.find((m) => m.kind === "lido");
    if (lido && lido.lastRequestId) {
      setText("exit-head-hint", `Head #${lido.lastRequestId}`);
      const tidInput = $("exit-ticket-id");
      if (tidInput && !tidInput.dataset.edited) tidInput.value = String(lido.lastRequestId);
    }

    renderMarketsQueues();
    renderTermCurve();
    updateExitCalculator();
    updateMakerBuilder();
  } catch (_err) {
    if (dot) dot.className = "dot";
    setText("feed-text", "Offline");
    renderMarketsQueues("Could not reach relay.ingot.fi/v1/queues.");
  }
}

async function loadBenchmark() {
  try {
    const res = await fetch(`${RELAY_BASE}/v1/benchmark`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      app.benchmark = [];
      app.benchmarkStatus = res.status === 404 ? "empty" : "error";
      app.benchmarkMeta = `Source: relay.ingot.fi/v1/benchmark (HTTP ${res.status})`;
      setText("mkt-bench-chip", res.status === 404 ? "No rows yet" : `HTTP ${res.status}`);
      renderMarketsBenchmark();
      renderTermCurve();
      return;
    }
    const raw = await res.json();
    app.benchmark = normalizeBenchmark(raw);
    app.benchmarkStatus = app.benchmark.length ? "ok" : "empty";
    app.benchmarkMeta = `Source: relay.ingot.fi/v1/benchmark · ${app.benchmark.length} routes`;
    setText("mkt-bench-chip", `${app.benchmark.length} live`);
    renderMarketsBenchmark();
    renderTermCurve();
  } catch (_err) {
    app.benchmark = [];
    app.benchmarkStatus = "error";
    app.benchmarkMeta = "Source: relay.ingot.fi/v1/benchmark (unreachable)";
    setText("mkt-bench-chip", "Unreachable");
    renderMarketsBenchmark();
    renderTermCurve();
  }
}

function initThemeToggle() {
  const btn = $("theme-toggle");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    const next = cur === "dark" ? "light" : "dark";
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
  initTabs();

  const wBtn = $("wallet-btn");
  if (wBtn) wBtn.addEventListener("click", connectWallet);
  const wDisc = $("wallet-disconnect");
  if (wDisc) {
    wDisc.addEventListener("click", () => {
      app.walletAccount = null;
      app.walletChainId = null;
      renderWalletUi();
    });
  }

  const refreshBtn = $("app-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      loadQueues();
      loadBenchmark();
    });
  }

  bindRadioGroup("exit-net", (ds) => {
    app.exitNet = ds.net === "sepolia" ? "sepolia" : "mainnet";
    if (app.exitNet === "sepolia" && app.exitMode !== "steth") {
      app.exitMode = "steth";
      setRadioVisual("exit-mode", "mode", "steth");
    }
    setSepoliaStatus("", null, false);
    updateExitCalculator();
  });

  bindRadioGroup("exit-mode", (ds) => {
    app.exitMode = ds.mode === "steth" ? "steth" : "ticket";
    updateExitCalculator();
  });

  const sepMintBtn = $("sep-mint-steth");
  if (sepMintBtn) sepMintBtn.addEventListener("click", handleSepoliaMintSteth);
  const sepApproveBtn = $("sep-approve-steth");
  if (sepApproveBtn) sepApproveBtn.addEventListener("click", handleSepoliaApproveSteth);
  const sepApproveTicketBtn = $("sep-approve-ticket");
  if (sepApproveTicketBtn) sepApproveTicketBtn.addEventListener("click", handleSepoliaApproveTicket);
  const sepTopupBtn = $("sep-topup-vault");
  if (sepTopupBtn) sepTopupBtn.addEventListener("click", handleSepoliaTopUpVault);
  const sepTopupTicketBtn = $("sep-topup-vault-t");
  if (sepTopupTicketBtn) sepTopupTicketBtn.addEventListener("click", handleSepoliaTopUpVault);

  const tidInput = $("exit-ticket-id");
  if (tidInput) {
    tidInput.addEventListener("input", () => {
      tidInput.dataset.edited = "1";
    });
  }

  const mktSel = $("exit-market");
  if (mktSel) {
    mktSel.addEventListener("change", () => {
      if (!app.queues || !Array.isArray(app.queues.markets)) return;
      const m = app.queues.markets.find((x) => x.kind === mktSel.value);
      if (m && m.lastRequestId) {
        setText("exit-head-hint", `Head #${m.lastRequestId}`);
        if (tidInput && !tidInput.dataset.edited) tidInput.value = String(m.lastRequestId);
      }
    });
  }

  ["exit-face", "exit-days", "exit-apr"].forEach((id) => {
    const node = $(id);
    if (node) node.addEventListener("input", updateExitCalculator);
  });

  document.querySelectorAll("#exit-presets .preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = $("exit-face");
      if (inp && btn.dataset.eth) {
        inp.value = btn.dataset.eth;
        updateExitCalculator();
      }
    });
  });

  const fetchBtn = $("exit-fetch-quote");
  if (fetchBtn) fetchBtn.addEventListener("click", fetchLiveQuote);

  const copyMin = $("exit-copy-min");
  if (copyMin) copyMin.addEventListener("click", () => copyWithFeedback(copyMin, () => app.exitMinWei.toString()));

  bindRadioGroup("curve-basis", (ds) => {
    app.curveBasis = ds.basis === "maker" ? "maker" : "allin";
    renderTermCurve();
  });

  bindRadioGroup("mk-net", (ds) => {
    app.makerNet = ds.net === "sepolia" ? "sepolia" : "mainnet";
    updateMakerBuilder();
  });

  bindRadioGroup("mk-queue", (ds) => {
    app.makerQueue = ds.queue === "etherfi" ? "etherfi" : "lido";
    updateMakerBuilder();
  });

  [
    "mk-maker", "mk-recipient", "mk-min-face", "mk-max-face", "mk-max-total",
    "mk-days", "mk-apr", "mk-manual-cbp", "mk-pos", "mk-ttl", "mk-nonce",
    "mk-safe", "mk-claimable", "mk-callback",
  ].forEach((id) => {
    const node = $(id);
    if (!node) return;
    node.addEventListener(node.type === "checkbox" ? "change" : "input", updateMakerBuilder);
  });

  const copyJson = $("mk-copy-json");
  if (copyJson) copyJson.addEventListener("click", () => copyWithFeedback(copyJson, () => app.makerJsonText));
  const copyCli = $("mk-copy-cli");
  if (copyCli) copyCli.addEventListener("click", () => copyWithFeedback(copyCli, () => app.makerCliText));

  const queryNet = new URLSearchParams(window.location.search).get("net");
  if (queryNet === "sepolia") {
    app.exitNet = "sepolia";
    app.exitMode = "steth";
    setRadioVisual("exit-net", "net", "sepolia");
    setRadioVisual("exit-mode", "mode", "steth");
  }

  renderSecurityStatic();
  updateExitCalculator();
  updateMakerBuilder();
  renderTermCurve();

  const initialHash = window.location.hash.replace(/^#/, "").toLowerCase();
  showView(VIEWS.includes(initialHash) ? initialHash : "exit", false);

  loadQueues();
  loadBenchmark();
  if (app.exitNet === "sepolia") {
    fetchLiveQuote();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
