import {
  BRAND, h, $, $$, mount, stateBlock, skeletonRows, quotePayout, discountCbpForApr, aprPctForDiscount,
  toBig, parseUnits, fmtUnits, fmtWei, fmtNum, fmtUsd, fmtUsdCompact, fmtBps, fmtPct, fmtSigned, fmtInt, fmtDays,
  isAddress, isHex, shortHex, ago, apiGet, apiPost, describeError, createSnapshotStore, bindThemeToggle,
  copyButton, codeBlock, applyBrand, discoverWallets, word, addrWord, words, lineChart, CBP_DENOM, PROTOCOL_FEE_CBP,
} from "/queue/core.js";

const MODEL_APR = 10;                         // % — stated wherever a modelled bid is shown
const SEL = {                                 // 4-byte selectors, computed from the Solidity signatures
  getWithdrawalRequests: "0x7d031b65", getWithdrawalStatus: "0xb8c4b85a",
  requestAndFillStETH: "0x06367507", requestAndFillWstETH: "0xae71e419", fillBid: "0xa2ecaf78",
};
const REVERTS = {
  "0x8199f5f3": ["SlippageExceeded", "Proceeds would be below your minSellerPayout. Nothing moved."],
  "0xcc6d1b44": ["BidExpired", "The maker's quote passed its deadline. Request a fresh one."],
  "0x8baa579f": ["InvalidSignature", "The bid signature does not match the maker."],
  "0x886dcacf": ["NonceInvalidated", "The maker cancelled this bid."],
  "0xe18d39ad": ["NotTicketOwner", "The connected address does not own this ticket."],
  "0x09e87655": ["UnsafeQueueState", "The queue is in a state the maker excluded, such as bunker mode or a protocol pause."],
  "0x66582388": ["AlreadyClaimable", "The request is already finalised. Claim it directly; no sale is needed."],
  "0xb3a5399f": ["QueuePositionTooFar", "The ticket is further back in the queue than the bid accepts."],
  "0x80f018f1": ["FaceValueOutOfBounds", "The ticket's face value is outside the bid's size limits."],
  "0x50b2c4e1": ["BudgetExceeded", "The bid's remaining budget is smaller than this ticket."],
  "0x653aa18c": ["InsufficientDelivery", "The maker did not deliver the full payout."],
  "0x574a9f0f": ["PayoutTokenMismatch", "The bid pays a different token than this queue settles in."],
  "0x646cf558": ["AlreadyClaimed", "The request has already been claimed."],
  "0x6b699501": ["SelfPayoutForbidden", "The payout recipient cannot be the maker."],
  "0xab143c06": ["Reentrancy", "Re-entrant call rejected."],
  "0x4382fdca": ["InvalidPayoutRecipient", "The payout cannot be sent to the settlement contract itself."],
  "0x2d44e4b9": ["InvalidTicketRecipient", "This bid would deliver the ticket to the settlement contract itself. Nothing moved."],
  "0x91cc9c10": ["MakerCallbackFailed", "The maker asked for a funding callback but is not a contract."],
  "0x9c1efe98": ["AdapterNotAllowed", "The maker's vault does not accept tickets from this queue adapter."],
  "0x52a56294": ["TicketNotReceived", "The maker's vault pays only when the ticket is delivered to its own recipient."],
  "0x1470c25c": ["PeriodCapExceeded", "The maker's vault has reached its outflow limit for now. Try a smaller size, wait, or use another maker."],
  "0xf6caef65": ["PerFillCapExceeded", "The ticket is larger than the maker's vault pays in one fill."],
  "0xda9f8b34": ["VaultPaused", "The maker's vault is paused."],
};
const VIEWS = ["exit", "markets", "makers", "security"];
const store = createSnapshotStore(30000);
let audit = null, auditError = null;

const num = (text, cls = "") => h("span", { class: ("num " + cls).trim() }, text);
const sub = (text) => h("span", { class: "cell-sub" }, text);
const kv = (k, v) => h("div", { class: "kv-row" }, h("dt", null, k), h("dd", null, v));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toUnits = (raw, dec) => Number(raw) / 10 ** dec;          // display only
const plain = (raw, dec) => fmtUnits(raw, dec, dec).replace(/,/g, "").replace(/\.?0+$/, "");
const retryBtn = () => h("button", { type: "button", class: "btn btn-secondary btn-sm", on: { click: () => store.refresh() } }, "Retry");

/** WAI-ARIA radio group over buttons[role=radio]; calls onSelect(button.dataset). */
function radioGroup(root, onSelect) {
  const all = () => $$('[role="radio"]', root);
  function select(btn, focus, silent) {
    all().forEach((b) => { const on = b === btn; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; });
    if (focus) btn.focus();
    if (!silent) onSelect(btn.dataset);
  }
  root.addEventListener("click", (e) => { const b = e.target.closest('[role="radio"]'); if (b && root.contains(b)) select(b); });
  root.addEventListener("keydown", (e) => {
    const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const list = all(), i = list.findIndex((b) => b.getAttribute("aria-checked") === "true");
    select(list[(i + dir + list.length) % list.length], true);
  });
  return { set(match) { const b = all().find(match); if (b) select(b, false, true); } };
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
function showView(name, focusTab) {
  if (!VIEWS.includes(name)) name = "exit";
  for (const v of VIEWS) {
    const tab = $("#tab-" + v), on = v === name;
    tab.setAttribute("aria-selected", String(on)); tab.tabIndex = on ? 0 : -1;
    $("#view-" + v).hidden = !on;
    if (on && focusTab) tab.focus();
  }
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  document.title = name[0].toUpperCase() + name.slice(1) + " · " + BRAND.name;
  if (name === "markets") renderMarkets(); if (name === "security") renderSecurity();
  if (name === "makers" && !maker.quote && maker.status === "idle") submitBid();
}
function initTabs() {
  const bar = $("#tabs");
  bar.addEventListener("click", (e) => { const t = e.target.closest('[role="tab"]'); if (t) showView(t.id.slice(4)); });
  bar.addEventListener("keydown", (e) => {
    const i = VIEWS.findIndex((v) => $("#tab-" + v).getAttribute("aria-selected") === "true");
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: VIEWS.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    showView(VIEWS[(next + VIEWS.length) % VIEWS.length], true);
  });
  window.addEventListener("hashchange", () => showView(location.hash.slice(1)));
}

// ── Feed status, banner ──────────────────────────────────────────────────────
function renderStatus(st) {
  const feed = $("#feed"), banner = $("#banner"), d = st.data;
  feed.dataset.state = st.status;
  $("#feed-text").textContent = d ? "Block " + fmtInt(d.blockNumber) + " · " + ago((Date.now() - st.receivedAt) / 1000)
    : st.status === "loading" ? "Connecting" : "No data";
  $("#foot-block").textContent = d ? "ETH " + fmtUsd(d.ethUsd) : "";
  if (st.status === "error" || (st.status === "stale" && st.error)) {
    const [title, detail] = describeError(st.error);
    mount(banner, h("strong", null, title + "."), h("span", { class: "muted" },
      d ? "Showing figures received " + ago((Date.now() - st.receivedAt) / 1000) + ". Quotes are paused until the feed recovers." : detail), retryBtn());
    banner.hidden = false;
  } else if (st.status === "stale") {
    mount(banner, h("strong", null, "Upstream data is stale."), h("span", { class: "muted" }, "The data service is serving its last good snapshot."), retryBtn());
    banner.hidden = false;
  } else banner.hidden = true;
}

// ── Wallet (EIP-6963, read-only) ─────────────────────────────────────────────
const wallet = { list: [], active: null, account: null, chainId: null, tickets: [], note: "" };
function renderWalletButton() {
  const btn = $("#wallet-btn");
  mount(btn, wallet.account ? [h("span", { class: "dot dot--verified" }), num(shortHex(wallet.account))] : "Connect wallet");
}
function renderWalletDialog(error) {
  const body = $("#wd-body");
  if (wallet.account) {
    return mount(body, h("dl", { class: "kv" }, kv("Address", num(shortHex(wallet.account, 10, 8))), kv("Wallet", wallet.active.name),
      kv("Chain ID", num(String(wallet.chainId)))),
      wallet.chainId !== 1 ? stateBlock("empty", "Not on Ethereum mainnet", "Your queue tickets are read from the chain the wallet is on.") : null,
      h("button", { type: "button", class: "btn btn-secondary", on: { click: () => {
        wallet.active = null; wallet.account = null; wallet.chainId = null; wallet.tickets = []; wallet.note = "";
        renderWalletButton(); renderWalletDialog(); renderExit();
      } } }, "Disconnect"));
  }
  const opts = wallet.list.map((p) => h("button", { type: "button", class: "wallet-opt", on: { click: () => connect(p) } },
    p.icon ? h("img", { src: p.icon, alt: "", width: "22", height: "22" }) : null, h("span", null, p.name), p.rdns ? sub(p.rdns) : null));
  mount(body,
    error ? stateBlock("error", "Connection not completed", error) : null,
    opts.length ? opts : stateBlock("empty", "No wallet extension found",
      "MetaMask, Rabby and other EIP-6963 wallets appear here when installed. You can continue in preview mode without one."),
    h("button", { type: "button", class: "wallet-opt", disabled: true }, h("span", null, "Safe"), sub("open as a custom Safe App; preview")));
}
async function connect(p) {
  try {
    const accounts = await p.provider.request({ method: "eth_requestAccounts" });
    const account = Array.isArray(accounts) && isAddress(accounts[0]) ? accounts[0] : null;
    if (!account) throw new Error("no account");
    const cid = await p.provider.request({ method: "eth_chainId" });
    wallet.active = p; wallet.account = account; wallet.chainId = Number.parseInt(String(cid), 16);
    if (typeof p.provider.on === "function") {
      p.provider.on("accountsChanged", (a) => { wallet.account = Array.isArray(a) && isAddress(a[0]) ? a[0] : null; if (!wallet.account) wallet.active = null; afterWalletChange(); });
      p.provider.on("chainChanged", (c) => { wallet.chainId = Number.parseInt(String(c), 16); afterWalletChange(); });
    }
    $("#wallet-dialog").close();
    afterWalletChange();
  } catch (e) { renderWalletDialog("The wallet declined or did not answer. Nothing was shared."); }
}
function afterWalletChange() { exit.sim = null; renderWalletButton(); loadWalletTickets().then(renderExit); renderExit(); }
/** Lists the account's Lido withdrawal requests through the wallet's own RPC. */
async function loadWalletTickets() {
  wallet.tickets = []; wallet.note = "";
  const d = store.state.data, q = d && d.queues && d.queues.lido;
  if (!wallet.account || !q || !isAddress(q.contract)) return;
  if (wallet.chainId !== 1 && wallet.chainId !== 31337) { wallet.note = "The wallet is on chain " + wallet.chainId + ". Switch to Ethereum mainnet to list your requests."; return; }
  try {
    const call = (data) => wallet.active.provider.request({ method: "eth_call", params: [{ to: q.contract, data }, "latest"] });
    const idsHex = await call(SEL.getWithdrawalRequests + addrWord(wallet.account));
    if (!isHex(idsHex)) throw new Error("bad response");
    const w = words(idsHex), n = Number(w[1] || 0n), ids = w.slice(2, 2 + Math.min(n, 50));
    if (!ids.length) { wallet.note = "No Lido withdrawal requests are held by " + shortHex(wallet.account) + "."; return; }
    const stHex = await call(SEL.getWithdrawalStatus + word(32) + word(ids.length) + ids.map(word).join(""));
    const sw = words(stHex).slice(2);
    wallet.tickets = ids.map((id, i) => ({
      own: true, protocol: "Lido unstETH", adapterKey: "lido", tokenId: Number(id), payoutSymbol: "WETH",
      safeFaceWei: sw[i * 6].toString(), isFinalized: sw[i * 6 + 4] === 1n, isClaimed: sw[i * 6 + 5] === 1n,
      estRemainingDays: Number.isFinite(q.estWaitDays) ? q.estWaitDays : 3.5,
    })).filter((t) => !t.isClaimed && Number.isSafeInteger(t.tokenId));
    if (!wallet.tickets.length) wallet.note = "All Lido requests held by this address are already claimed.";
  } catch (e) { wallet.note = "The wallet's RPC did not return your Lido requests."; }
}
function initWallet() {
  const dlg = $("#wallet-dialog");
  $("#wallet-btn").addEventListener("click", () => { renderWalletDialog(); dlg.showModal(); });
  $("#wd-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  discoverWallets((list) => { wallet.list = list; if (dlg.open) renderWalletDialog(); });
  renderWalletButton();
}

// ── Exit ─────────────────────────────────────────────────────────────────────
const exit = { mode: "ticket", key: "", asset: "stETH", amount: "100", quote: null, status: "idle", error: null, reqKey: "", sim: null, timer: 0 };
const ticketKey = (t) => (t.own ? "own:" : "pub:") + t.adapterKey + ":" + t.tokenId;
function allTickets() {
  const d = store.state.data;
  const pub = d ? (d.pendingNfts || []).filter((n) => toBig(n.safeFaceWei) && Number.isFinite(n.estRemainingDays) && Number.isSafeInteger(n.tokenId)) : [];
  return [...wallet.tickets, ...pub];
}
/** What is being sold, normalised. Returns {error} when the inputs are not yet valid. */
function exitSubject() {
  const d = store.state.data;
  if (!d) return { error: "No live data." };
  if (exit.mode === "ticket") {
    const list = allTickets(), t = list.find((x) => ticketKey(x) === exit.key) || list[0];
    if (!t) return { error: "No pending request is available to price." };
    exit.key = ticketKey(t);
    if (t.isFinalized) return { error: "This request is already finalised. Claim it directly from the protocol; selling it would cost you the discount for nothing.", ticket: t };
    return { ticket: t, adapterKey: t.adapterKey, face: toBig(t.safeFaceWei), days: clamp(t.estRemainingDays, 0.1, 60), ticketId: t.tokenId,
      label: String(t.protocol).slice(0, 24) + " #" + t.tokenId, sym: "WETH", dec: 18 };
  }
  const amount = parseUnits(exit.amount, 18);
  if (amount === null || amount === 0n) return { error: "Enter an amount such as 100 or 12.5." };
  const nav = toBig(d.navRaw && d.navRaw.wstETH), lido = d.queues.lido || {};
  if (exit.asset === "wstETH" && !nav) return { error: "The wstETH rate is unavailable." };
  const face = exit.asset === "wstETH" ? (amount * nav) / 10n ** 18n : amount;
  if (face > 1000n * 10n ** 18n) return { error: "One request holds at most 1,000 stETH. Larger sizes use the batch entry point, which this preview does not expose." };
  if (face < 100n) return { error: "Lido's minimum request is 100 wei of stETH." };
  return { liquid: { asset: exit.asset, amount }, adapterKey: "lido", face, days: clamp(Number(lido.estWaitDays) || 3.5, 0.1, 60),
    ticketId: (Number(lido.lastRequestId) || 0) + 1, label: fmtUnits(amount, 18, 6) + " " + exit.asset, sym: "WETH", dec: 18 };
}
function renderExitSource() {
  const root = $("#exit-source"), d = store.state.data;
  if (!d) {
    if (store.state.status === "loading") return mount(root, h("div", { class: "skeleton skeleton--block" }, "0"));
    const [title, detail] = describeError(store.state.error);
    return mount(root, stateBlock("error", title, detail, [retryBtn()]));
  }
  if (exit.mode === "ticket") {
    const list = allTickets();
    const opt = (t) => h("option", { value: ticketKey(t), selected: ticketKey(t) === exit.key },
      String(t.protocol).slice(0, 24) + " #" + t.tokenId + "  ·  " + fmtUnits(toBig(t.safeFaceWei), 18, 4) + " ETH  ·  " + (t.isFinalized ? "finalised" : "matures in about " + fmtDays(t.estRemainingDays)));
    const own = list.filter((t) => t.own), pub = list.filter((t) => !t.own);
    const select = h("select", { class: "select", id: "exit-ticket", on: { change: (e) => { exit.key = e.target.value; exit.sim = null; renderExit(); } } },
      own.length ? h("optgroup", { label: "Your wallet" }, own.map(opt)) : null,
      pub.length ? h("optgroup", { label: "Live queue, preview" }, pub.map(opt)) : null);
    const note = wallet.account
      ? (own.length ? "Face shown is the nominal request amount. The adapter caps it at current share value when the fill executes."
          : (wallet.note || "Reading your requests.") + " ether.fi requests cannot be enumerated from a wallet; the live queue is shown for preview.")
      : "Preview: requests read from the live queue, owned by other addresses. Connect a wallet to list your own Lido requests.";
    return mount(root, h("div", { class: "field" }, h("label", { for: "exit-ticket" }, "Ticket"), list.length ? select : stateBlock("empty", "No pending requests", "The queue sample is empty at this block.")),
      h("p", { class: "source-note" }, note));
  }
  const amountInput = h("input", { class: "input num", id: "exit-amount", inputmode: "decimal", maxlength: "32", value: exit.amount, autocomplete: "off",
    on: { input: (e) => { exit.amount = e.target.value; exit.sim = null; e.target.setAttribute("aria-invalid", String(parseUnits(exit.amount, 18) === null)); scheduleExitQuote(); } } });
  const assetSel = h("select", { class: "select", id: "exit-asset", on: { change: (e) => { exit.asset = e.target.value; exit.sim = null; renderExit(); } } },
    ["stETH", "wstETH"].map((a) => h("option", { value: a, selected: a === exit.asset }, a)));
  mount(root, h("div", { class: "liquid-grid" },
      h("div", { class: "field" }, h("label", { for: "exit-amount" }, "Amount"), amountInput),
      h("div", { class: "field" }, h("label", { for: "exit-asset" }, "Token"), assetSel)),
    h("p", { class: "source-note" }, "The adapter requests the withdrawal and sells the resulting ticket in the same transaction. You never hold a queue position."));
}
function scheduleExitQuote() { clearTimeout(exit.timer); exit.timer = setTimeout(renderExitQuoteOnly, 250); }
function renderExitQuoteOnly() { requestExitQuote(); renderExitPanels(); }

async function requestExitQuote() {
  const subj = exitSubject(), d = store.state.data;
  if (subj.error || !d) { exit.quote = null; exit.status = "idle"; exit.reqKey = ""; return; }
  const cbp = discountCbpForApr(MODEL_APR, subj.days);
  const key = [subj.adapterKey, subj.face, subj.days, subj.ticketId, cbp, subj.liquid ? subj.liquid.asset : ""].join("|");
  if (key === exit.reqKey) return;
  exit.reqKey = key; exit.status = "loading"; exit.error = null; exit.quote = null;
  renderExitPanels();
  try {
    const q = await apiPost("/api/quote", {
      adapter: subj.adapterKey, faceWei: subj.face.toString(), waitDays: subj.days, targetApy: MODEL_APR,
      manualDiscountCbp: Number(cbp), ticketId: subj.ticketId, useCallback: true, ethUsd: d.ethUsd,
    });
    if (exit.reqKey !== key) return;                           // a newer request superseded this one
    const p = q.payout || {}, e = q.eip712 || {};
    const got = { face: toBig(p.faceWei), gross: toBig(p.grossWei), fee: toBig(p.feeWei), seller: toBig(p.sellerWei) };
    const msg = e.typedData && e.typedData.message;
    if (Object.values(got).some((v) => v === null) || !isHex(q.calldata) || !isHex(e.signature) || !msg || !isAddress(e.verifyingContract)) throw new Error("shape");
    const local = quotePayout(subj.face, cbp);                 // re-derive with the contract's arithmetic
    const consistent = got.face === subj.face && got.gross === local.gross && got.fee === local.fee && got.seller === local.seller
      && toBig(msg.discountCbp) === cbp;
    exit.quote = { subj, cbp, ...got, consistent, calldata: q.calldata, signature: e.signature, msg, rfq: e.verifyingContract,
      deadline: Number(msg.deadline), maker: String(msg.maker), raw: q };
    exit.status = "ok";
  } catch (err) {
    if (exit.reqKey !== key) return;
    exit.quote = null; exit.status = "error"; exit.error = err;
  }
  renderExitPanels();
}
/** Calldata for LidoWithdrawalAdapter.requestAndFill{StETH,WstETH}(amount, bid, sig, minSellerPayout, makerData=""). */
function encodeRequestAndFill(q, minSeller) {
  const m = q.msg, sig = q.signature.slice(2);
  const bid = [addrWord(m.maker), addrWord(m.recipient), addrWord(m.adapter), addrWord(m.payoutToken), word(m.discountCbp), word(m.maxQueuePos),
    word(m.minFaceValue), word(m.maxFaceValue), word(m.maxTotalFace), word(m.deadline), word(m.nonce),
    word(m.requireSafe ? 1 : 0), word(m.allowClaimable ? 1 : 0), word(m.useCallback ? 1 : 0)].join("");
  const sigPadded = sig.padEnd(Math.ceil(sig.length / 64) * 64, "0"), headBytes = 18 * 32;
  return (q.subj.liquid.asset === "wstETH" ? SEL.requestAndFillWstETH : SEL.requestAndFillStETH) + word(q.subj.liquid.amount) + bid +
    word(headBytes) + word(minSeller) + word(headBytes + 32 + sigPadded.length / 2) + word(sig.length / 2) + sigPadded + word(0);
}
function exitCall(q) {
  if (q.subj.liquid) {
    const min = quotePayout(q.face - 2n, q.cbp).seller;        // stETH transfers can lose up to 2 wei to share rounding
    return { to: String(q.msg.adapter), data: encodeRequestAndFill(q, min), min, fn: "LidoWithdrawalAdapter.requestAndFill" + (q.subj.liquid.asset === "wstETH" ? "WstETH" : "StETH"), dust: true };
  }
  return { to: q.rfq, data: q.calldata, min: q.seller, fn: BRAND.name + ".fillBid", dust: false };
}
function decodeRevert(err) {
  const seen = new Set(); let hex = "";
  (function walk(o, depth) {
    if (!o || depth > 4 || seen.has(o)) return;
    if (typeof o === "string") { if (!hex && /^0x[0-9a-fA-F]{8,}$/.test(o)) hex = o; return; }
    if (typeof o !== "object") return;
    seen.add(o); walk(o.data, depth + 1); walk(o.error, depth + 1); walk(o.originalError, depth + 1); walk(o.cause, depth + 1);
  })(err, 0);
  const selector = hex.slice(0, 10).toLowerCase();
  if (REVERTS[selector]) return REVERTS[selector];
  if (selector === "0x08c379a0") {
    try {
      const w = words("0x" + hex.slice(10)), len = Number(w[1]), body = hex.slice(10 + 128, 10 + 128 + len * 2);
      const bytes = new Uint8Array((body.match(/../g) || []).map((b) => parseInt(b, 16)));
      return ["Error", new TextDecoder().decode(bytes).replace(/[^\x20-\x7E]/g, "?").slice(0, 160)];
    } catch (e) { /* fall through */ }
  }
  return [selector ? "revert " + selector : "revert", "The node rejected the call without a recognised reason."];
}
async function runPreflight() {
  const q = exit.quote;
  if (!q || !wallet.active || !wallet.account) return;
  const call = exitCall(q), p = wallet.active.provider;
  exit.sim = { status: "running" }; renderExitPanels();
  try {
    const code = await p.request({ method: "eth_getCode", params: [call.to, "latest"] });
    if (!isHex(code) || code.length <= 2) exit.sim = { status: "nocode", chainId: wallet.chainId, to: call.to };
    else {
      try {
        const res = await p.request({ method: "eth_call", params: [{ from: wallet.account, to: call.to, data: call.data }, "latest"] });
        const w = words(String(res)), off = q.subj.liquid ? 1 : 0;
        exit.sim = { status: "ok", seller: w[off], fee: w[off + 1] };
      } catch (e) { exit.sim = { status: "reverted", reason: decodeRevert(e) }; }
    }
  } catch (e) { exit.sim = { status: "error" }; }
  renderExitPanels();
}
function compareBlock(q, d) {
  const price = d.ethUsd;
  const rows = d.spreads.filter((r) => r.adapterKey === q.subj.adapterKey && r.quality === "live" && Number.isFinite(r.bestSpotBps) && toBig(r.navOutRaw));
  if (!rows.length) return stateBlock("empty", "No DEX comparison", "No tradable DEX quote was read for this asset in this session, so no saving is claimed.");
  const faceUnits = toUnits(q.face, 18);
  const ref = rows.reduce((a, b) => (Math.abs(Math.log(toUnits(toBig(b.navOutRaw), 18) / faceUnits)) < Math.abs(Math.log(toUnits(toBig(a.navOutRaw), 18) / faceUnits)) ? b : a));
  const dexOut = (q.face * (CBP_DENOM - BigInt(Math.round(ref.bestSpotBps * 100)))) / CBP_DENOM;
  const diff = q.seller - dexOut, usd = toUnits(diff, 18) * price;
  const ratio = toUnits(toBig(ref.navOutRaw), 18) / faceUnits;
  const basis = "Best DEX route: " + String(ref.bestSpotVenue).slice(0, 16) + " at " + fmtBps(ref.bestSpotBps) + ", quoted for " + String(ref.label).slice(0, 40) +
    (ratio > 3 || ratio < 1 / 3 ? ". Your size differs, so treat this as indicative." : ".");
  return diff > 0n
    ? stateBlock("ok", "You keep " + fmtUnits(diff, 18, 6) + " WETH more than on the best DEX route", [num(fmtSigned(usd, 2).replace(/^([+−])/, "$1$")), ". ", basis])
    : stateBlock("empty", "The DEX route pays more", ["Selling the liquid token on a DEX would return ", num(fmtUnits(-diff, 18, 6) + " WETH"), " (", num(fmtUsd(Math.abs(usd))), ") more. ", basis]);
}
function preflightBlock(q, d) {
  const sim = exit.sim, call = exitCall(q), probe = d.onchainProbe || {};
  const run = wallet.account ? [h("button", { type: "button", class: "btn btn-secondary btn-sm", on: { click: runPreflight } }, sim ? "Run again" : "Run pre-flight")] : [];
  if (sim && sim.status === "running") return stateBlock("empty", "Simulating", h("span", { class: "skeleton skeleton--w16" }, "0"));
  if (sim && sim.status === "ok") return stateBlock("ok", "Simulation passed",
    ["eth_call from ", num(shortHex(wallet.account)), " returns ", num(fmtUnits(sim.seller, 18, 6) + " WETH"), " to you and ", num(fmtUnits(sim.fee, 18, 6) + " WETH"), " in fees."], run);
  if (sim && sim.status === "reverted") return stateBlock("sim-failed", "Simulation failed: " + sim.reason[0], sim.reason[1] + " No transaction was sent.", run);
  if (sim && sim.status === "error") return stateBlock("error", "Simulation could not run", "The wallet's RPC did not answer. No transaction was sent.", run);
  if (sim && sim.status === "nocode") return stateBlock("empty", "Pre-flight not run: no contract on chain " + sim.chainId,
    ["There is no code at ", num(shortHex(sim.to, 8, 6)), ". The contracts are not deployed before launch."], run);
  if (probe.probed && probe.codeSizeBytes === 0) return stateBlock("empty", "Pre-flight not run: singleton not deployed",
    ["No contract code exists at ", num(shortHex(String(probe.address), 8, 6)), " at block ", num(fmtInt(d.blockNumber)),
     ". After deployment this step calls ", num("eth_call"), " from your address and shows the exact result or the revert reason."], run);
  return stateBlock("empty", "Pre-flight", wallet.account ? "Simulate the exact call from your address before anything is signed." : "Connect a wallet to simulate the exact call from your address.", run);
}
function renderExitPanels() {
  const quoteEl = $("#exit-quote"), cmpEl = $("#exit-compare"), preEl = $("#exit-preflight"), actEl = $("#exit-action");
  const d = store.state.data, subj = exitSubject();
  if (!d) return mount(quoteEl), mount(cmpEl), mount(preEl), mount(actEl);
  if (subj.error) { mount(quoteEl, stateBlock("empty", "Nothing to price", subj.error)); return mount(cmpEl), mount(preEl), mount(actEl); }
  if (exit.status === "loading" || (exit.status === "idle" && !exit.quote)) {
    mount(quoteEl, h("div", { class: "exit-figure" }, h("span", { class: "label" }, "You receive now"), h("span", { class: "exit-amount" }, h("span", { class: "skeleton skeleton--w16" }, "0")),
      h("span", { class: "exit-wei" }, h("span", { class: "skeleton skeleton--w12" }, "0"))));
    return mount(cmpEl), mount(preEl), mount(actEl);
  }
  if (exit.status === "error" || !exit.quote) {
    const [title, detail] = describeError(exit.error);
    mount(quoteEl, stateBlock("error", exit.error && exit.error.message === "shape" ? "Quote rejected" : title,
      exit.error && exit.error.message === "shape" ? "The quote service returned a response that failed validation. Nothing is shown." : detail,
      [h("button", { type: "button", class: "btn btn-secondary btn-sm", on: { click: () => { exit.reqKey = ""; requestExitQuote(); } } }, "Retry")]));
    return mount(cmpEl), mount(preEl), mount(actEl);
  }
  const q = exit.quote, call = exitCall(q);
  if (!q.consistent) {
    mount(quoteEl, stateBlock("sim-failed", "Quote rejected: arithmetic mismatch",
      "The service's figures do not equal the contract's own integer arithmetic, recomputed in this browser. Nothing is shown."));
    return mount(cmpEl), mount(preEl), mount(actEl);
  }
  const ttl = Math.max(0, q.deadline - Math.floor(Date.now() / 1000));
  mount(quoteEl,
    h("div", { class: "stack" },
      h("div", { class: "exit-figure" }, h("span", { class: "label" }, "You receive now"),
        h("span", { class: "exit-amount num" }, fmtUnits(q.seller, 18, 6), h("small", null, "WETH")),
        h("span", { class: "exit-wei num" }, fmtWei(q.seller) + " wei  ·  " + fmtUsd(toUnits(q.seller, 18) * d.ethUsd))),
      h("dl", { class: "kv" },
        kv("Face value" + (q.subj.liquid ? ", " + q.subj.label : ""), num(fmtUnits(q.face, 18, 6) + " ETH")),
        kv("Maker discount (" + MODEL_APR + "% APR, " + fmtDays(q.subj.days) + ")", num("−" + fmtNum(Number(q.cbp) / 100, 2) + " bps")),
        kv("Protocol fee", num("−" + fmtNum(Number(PROTOCOL_FEE_CBP) / 100, 2) + " bps  ·  " + fmtUnits(q.fee, 18, 6) + " WETH")),
        kv("Cost of selling now", num(fmtUnits(q.face - q.seller, 18, 6) + " ETH")),
        kv("Maker", num(shortHex(q.maker))), kv("Quote valid for", num(ttl + " s"))),
      h("div", { class: "row" }, h("span", { class: "chip chip--verified" }, h("span", { class: "dot dot--verified" }), "Arithmetic re-checked in this browser"),
        h("span", { class: "subtle num" }, "seller + fee == gross <= face")),
      h("div", { class: "min-row" }, h("div", null, h("div", { class: "label" }, "minSellerPayout"), num(fmtWei(call.min) + " wei")), copyButton(() => call.min.toString())),
      call.dust ? h("p", { class: "source-note" }, "Set 2 wei of face below the quote: stETH transfers can round down by up to 2 wei of shares.") : null));
  mount(cmpEl, compareBlock(q, d));
  mount(preEl, preflightBlock(q, d));
  mount(actEl, h("div", { class: "stack" },
    h("button", { type: "button", class: "btn btn-primary btn-lg btn-block", disabled: true }, "Submit is disabled before mainnet launch"),
    h("div", { class: "row" }, copyButton(() => call.data, "Copy calldata"), h("span", { class: "subtle num" }, call.fn + " → " + shortHex(call.to, 8, 6)))));
}
function renderExit() { renderExitSource(); requestExitQuote(); renderExitPanels(); }

// ── Markets ──────────────────────────────────────────────────────────────────
const markets = { apr: MODEL_APR, proto: "all", min: "" };
function renderCurve(d) {
  const base = d.aave.WETH.supplyAprPct, apr = markets.apr;
  const bpsAt = (rate) => (x) => (rate * x) / 365 * 100;
  const obs = d.spreads.filter((r) => r.quality === "live" && Number.isFinite(r.bestSpotBps) && Number.isFinite(r.waitDays))
    .map((r) => ({ x: r.waitDays, y: r.bestSpotBps, label: String(r.label).slice(0, 40) + ": " + fmtBps(r.bestSpotBps) + " on " + String(r.bestSpotVenue).slice(0, 16) }));
  const top = Math.max(bpsAt(apr)(18) + 2, ...obs.map((o) => o.y)), stepY = top > 60 ? 20 : top > 30 ? 10 : 5, yMax = Math.ceil(top / stepY) * stepY;
  const series = [
    { name: "All-in to seller (maker + 2 bps fee)", cls: "chart-line--ink", fn: (x) => bpsAt(apr)(x) + 2 },
    { name: "Maker discount at " + apr + "% APR", cls: "chart-line--soft", fn: bpsAt(apr) },
    { name: "Aave v3 WETH base carry, " + fmtPct(base, 2), cls: "chart-line--dash", fn: bpsAt(base) },
  ];
  lineChart($("#curve"), {
    ariaLabel: "Term structure: discount to face in basis points against days to maturity, from half a day to 18 days.",
    width: 640, height: 300,
    x: { min: 0.5, max: 18, ticks: [0.5, 2, 3.5, 5, 7, 10, 14, 18], fmt: (v) => v + "d", title: "days to maturity" },
    y: { min: 0, max: yMax, ticks: Array.from({ length: yMax / stepY + 1 }, (_, i) => i * stepY), fmt: (v) => String(v), title: "discount to face, bps" },
    series, observations: obs, samples: [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 10, 14, 18],
    tip: (x) => ({ title: fmtDays(x) + " to maturity", rows: [
      ["All-in to seller", fmtBps(bpsAt(apr)(x) + 2)], ["Maker discount", fmtBps(bpsAt(apr)(x))], ["Aave base carry", fmtBps(bpsAt(base)(x))],
      ["Maker spread over Aave", fmtBps(bpsAt(apr - base)(x))],
      ...obs.filter((o) => Math.abs(o.x - x) < 0.26).map((o) => ["DEX: " + o.label.split(":")[0], fmtBps(o.y)]) ] }),
  });
  mount($("#curve-legend"),
    [["", series[0].name], ["legend-swatch--soft", series[1].name], ["legend-swatch--dash", series[2].name], ["legend-swatch--dot", "Best DEX quote, this session"]]
      .map(([cls, text]) => h("span", { class: "legend-item" }, h("span", { class: "legend-swatch " + cls }), text)));
}
function renderDepth(d) {
  const firstBest = new Map(), bps = (v) => (Number.isFinite(v) ? fmtNum(v, 2) : "—");
  mount($("#depth-body"), d.spreads.map((r) => {
    const asset = String(r.asset);
    const base = firstBest.get(asset);
    if (base === undefined && Number.isFinite(r.bestSpotBps)) firstBest.set(asset, r.bestSpotBps);
    const mult = base > 0 && Number.isFinite(r.bestSpotBps) ? fmtNum(r.bestSpotBps / base, 1) + "×" : "—";
    const chip = r.quality === "live" ? h("span", { class: "chip" }, "Live") : r.quality === "outlier" ? h("span", { class: "chip chip--caution" }, "No route") : h("span", { class: "chip" }, "Unavailable");
    return h("tr", { class: r.quality === "outlier" ? "is-flagged" : "" }, h("th", { scope: "row" }, String(r.label).slice(0, 40)),
      h("td", { class: "r" }, num(bps(r.cowDiscountBps))), h("td", { class: "r" }, num(bps(r.kyberDiscountBps))),
      h("td", { class: "r" }, num(bps(r.bestSpotBps))), h("td", { class: "r" }, num(mult, "mult")), h("td", null, chip));
  }));
  const s = d.sources || {};
  $("#depth-src").textContent = "CoW " + String(s.cow || "—").slice(0, 8) + ", Kyber " + String(s.kyber || "—").slice(0, 8);
}
function renderTape(d) {
  const min = markets.min.trim() === "" ? 0n : parseUnits(markets.min, 18);
  const input = $("#tape-min"); input.setAttribute("aria-invalid", String(min === null));
  const rows = (d.pendingNfts || []).filter((n) => toBig(n.safeFaceWei) && (markets.proto === "all" || n.adapterKey === markets.proto) && (min === null || toBig(n.safeFaceWei) >= min));
  $("#tape-foot").textContent = rows.length + " of " + (d.pendingNfts || []).length + " sampled requests shown. Lido: " + fmtInt(d.queues.lido.pendingCount) +
    " pending in total; ether.fi: " + fmtInt(d.queues.etherfi.pendingCount) + ".";
  if (!rows.length) return mount($("#tape-body"), h("tr", null, h("td", { colspan: "7", class: "wrap-cell" },
    stateBlock("empty", "No requests match", "Clear the size filter or choose another protocol."))));
  mount($("#tape-body"), rows.map((n) => h("tr", null,
    h("th", { scope: "row" }, String(n.protocol).slice(0, 24) + " ", num("#" + n.tokenId), sub("owner " + shortHex(String(n.owner)))),
    h("td", { class: "r" }, num(fmtUnits(toBig(n.safeFaceWei), 18, 4) + " ETH")),
    h("td", { class: "r" }, num(fmtUsdCompact(n.usdValue))),
    h("td", { class: "r" }, num(n.timestamp ? fmtDays(n.ageHours / 24) : "—")),
    h("td", { class: "r" }, num(fmtDays(n.estRemainingDays))),
    h("td", null, h("span", { class: "row" }, h("span", { class: "chip" }, n.isFinalized ? "Finalised" : "Unfinalised"),
      n.slashCapped ? h("span", { class: "chip chip--caution" }, "Face capped") : null, n.isSafe === false ? h("span", { class: "chip chip--caution" }, "Unsafe") : null)),
    h("td", null, h("div", { class: "row-actions" },
      h("button", { type: "button", class: "btn btn-secondary btn-sm", "aria-label": "Price an exit for request " + n.tokenId,
        on: { click: () => { exit.mode = "ticket"; exit.key = "pub:" + n.adapterKey + ":" + n.tokenId; exit.sim = null; exitMode.set((b) => b.dataset.mode === "ticket"); showView("exit"); renderExit(); } } }, "Exit"),
      h("button", { type: "button", class: "btn btn-ghost btn-sm", "aria-label": "Build a bid for request " + n.tokenId,
        on: { click: () => { setBidForm(n.adapterKey, plain(toBig(n.safeFaceWei), 18), clamp(n.estRemainingDays, 0.1, 60)); showView("makers"); submitBid(); } } }, "Bid"))))));
}
function renderMarkets() {
  const d = store.state.data;
  if (!d) {
    const st = store.state, [title, detail] = st.error ? describeError(st.error) : ["Loading", ""];
    mount($("#curve"), st.status === "loading" ? h("div", { class: "skeleton skeleton--block" }, "0") : stateBlock("error", title, detail, [retryBtn()]));
    mount($("#depth-body"), skeletonRows(st.status === "loading" ? 6 : 0, 6)); mount($("#tape-body"), skeletonRows(st.status === "loading" ? 8 : 0, 7));
    return;
  }
  renderCurve(d); renderDepth(d); renderTape(d);
}

// ── Makers ───────────────────────────────────────────────────────────────────
const maker = { adapter: "lido", quote: null, status: "idle", error: null, seq: 0 };
let bidAdapter;
function setBidForm(adapter, face, days) {
  if (!["lido", "etherfi", "erc7540"].includes(adapter)) adapter = "lido";
  maker.adapter = adapter; bidAdapter.set((b) => b.dataset.adapter === adapter);
  $("#bf-face-unit").textContent = adapter === "erc7540" ? "USDC" : "ETH";
  if (face !== undefined) $("#bf-face").value = face;
  if (days !== undefined) $("#bf-days").value = String(Math.round(days * 100) / 100);
}
async function submitBid() {
  const d = store.state.data, dec = maker.adapter === "erc7540" ? 6 : 18;
  const face = parseUnits($("#bf-face").value, dec), manual = $("#bf-manual").value.trim();
  const fields = { waitDays: ["bf-days", 0.1, 60], targetApy: ["bf-apr", 0.5, 200], spotBps: ["bf-spot", -500, 9500], ttl: ["bf-ttl", 30, 86400], nonce: ["bf-nonce", 1, Number.MAX_SAFE_INTEGER] };
  const body = { adapter: maker.adapter, useCallback: $("#bf-jit").checked };
  let bad = null;
  const faceOk = face !== null && face > 0n;
  $("#bf-face").setAttribute("aria-invalid", String(!faceOk)); $("#bf-face-err").hidden = faceOk;
  if (!faceOk) bad = $("#bf-face"); else body.faceWei = face.toString();
  for (const [key, [id, lo, hi]] of Object.entries(fields)) {
    const el = $("#" + id), v = Number(el.value), ok = el.value !== "" && Number.isFinite(v) && v >= lo && v <= hi && (key !== "ttl" && key !== "nonce" || Number.isInteger(v));
    el.setAttribute("aria-invalid", String(!ok));
    if (!ok) bad = bad || el; else body[key] = v;
  }
  const manualOk = manual === "" || (/^\d{1,6}$/.test(manual) && Number(manual) >= 1 && Number(manual) <= 950000);
  $("#bf-manual").setAttribute("aria-invalid", String(!manualOk));
  if (!manualOk) bad = bad || $("#bf-manual"); else if (manual !== "") body.manualDiscountCbp = Number(manual);
  if (bad) { $("#bf-status").textContent = "Correct the marked field."; if (!$("#view-makers").hidden) bad.focus(); return; }
  if (d) { body.ethUsd = d.ethUsd; body.aaveBaseAprPct = maker.adapter === "erc7540" ? d.aave.USDC.supplyAprPct : d.aave.WETH.supplyAprPct; }
  const seq = ++maker.seq;
  maker.status = "loading"; $("#bf-status").textContent = "Pricing"; $("#bf-submit").disabled = true; renderMaker();
  try {
    const q = await apiPost("/api/quote", body);
    if (seq !== maker.seq) return;
    const p = q.payout || {}, e = q.eip712 || {};
    const v = { face: toBig(p.faceWei), gross: toBig(p.grossWei), fee: toBig(p.feeWei), seller: toBig(p.sellerWei), profit: toBig(p.makerProfitWei), cbp: toBig(q.pricing && q.pricing.discountCbp) };
    if (Object.values(v).some((x) => x === null) || !isHex(q.calldata) || !isHex(e.signature) || !e.typedData) throw new Error("shape");
    const local = quotePayout(v.face, v.cbp);
    maker.quote = { ...v, q, dec: Number(q.decimals) === 6 ? 6 : 18, sym: String(q.symbol).slice(0, 8), days: body.waitDays,
      consistent: local.gross === v.gross && local.fee === v.fee && local.seller === v.seller && v.seller + v.fee === v.gross && v.gross <= v.face };
    maker.status = "ok"; $("#bf-status").textContent = "Signed at " + new Date().toLocaleTimeString("en-GB");
  } catch (err) {
    if (seq !== maker.seq) return;
    maker.quote = null; maker.status = "error"; maker.error = err; $("#bf-status").textContent = "";
    const el = err && err.field && { faceWei: "bf-face", faceAmount: "bf-face", waitDays: "bf-days", targetApy: "bf-apr", spotBps: "bf-spot", ttl: "bf-ttl", nonce: "bf-nonce", manualDiscountCbp: "bf-manual" }[err.field];
    if (el) $("#" + el).setAttribute("aria-invalid", "true");
  }
  $("#bf-submit").disabled = false;
  renderMaker();
}
function renderMaker() {
  const out = $("#maker-out");
  if (maker.status === "loading" && !maker.quote) return mount(out, h("div", { class: "panel" }, h("div", { class: "panel-body" }, h("div", { class: "skeleton skeleton--block" }, "0"), h("div", { class: "skeleton skeleton--block" }, "0"), h("div", { class: "skeleton skeleton--block" }, "0"))));
  if (maker.status === "error") {
    const shape = maker.error && maker.error.message === "shape", [title, detail] = describeError(maker.error);
    return mount(out, stateBlock("error", shape ? "Quote rejected" : title, shape ? "The response failed validation and is not shown." : detail));
  }
  const m = maker.quote;
  if (!m) return mount(out, stateBlock("empty", "No bid yet", "Set the terms and choose Price and sign."));
  const q = m.q, pr = q.pricing || {}, e = q.eip712, u = (raw) => fmtUnits(raw, m.dec, 6) + " " + m.sym;
  const stat = (label, value) => h("div", { class: "stat" }, h("span", { class: "label" }, label), num(value));
  const hash = (label, value) => h("div", { class: "hash-row" }, h("span", { class: "label" }, label), num(String(value)));
  const apr = (x) => aprPctForDiscount(m.cbp, x), base = Number(pr.impliedMakerAprPct) - Number(pr.spreadOverAavePct);
  const yTop = Math.min(200, apr(1)), stepY = yTop > 80 ? 40 : yTop > 40 ? 20 : yTop > 16 ? 10 : 5, yMax = Math.ceil(yTop / stepY) * stepY;
  const chartEl = h("div");
  const calldataBytes = (q.calldata.length - 2) / 2;
  const typed = JSON.stringify(e.typedData, null, 2);
  const docker = "docker run --rm \\\n  -e RPC_URL=https://your-node.example \\\n  -e RELAY_URL=https://relay.invalid/v1 \\\n  -e MAKER_VAULT=" + String(e.typedData.message.maker) +
    " \\\n  -e SIGNER_URL=http://signer:8550 \\\n  -e TARGET_APR=" + $("#bf-apr").value + " -e MAX_FACE=" + plain(m.face, m.dec) + " \\\n  queue-rfq/maker-bot:preview";
  mount(out,
    h("div", { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Bid"),
        m.consistent ? h("span", { class: "chip chip--verified" }, h("span", { class: "dot dot--verified" }), "seller + fee == gross <= face") : h("span", { class: "chip chip--caution" }, "Arithmetic mismatch")),
      h("div", { class: "stat-row" }, stat("Discount", fmtBps(Number(m.cbp) / 100)), stat("Seller all-in", fmtBps(Number(pr.sellerAllInBps))),
        stat("Maker APR", fmtPct(apr(m.days), 2)), stat("Over Aave", fmtSigned(Number(pr.spreadOverAavePct), 2) + " pts")),
      h("div", { class: "panel-body" }, h("dl", { class: "kv" },
        kv("Face value", num(u(m.face))), kv("Gross paid by maker", num(u(m.gross))), kv("Protocol fee", num(u(m.fee))),
        kv("Seller receives", num(u(m.seller))), kv("Maker earns at maturity", num(u(m.profit) + "  ·  " + fmtUsd(Number(q.payout.makerProfitUsd)))),
        kv("Pricing", String(pr.pricingMode || "manual").replace(/_/g, " ").slice(0, 40)),
        kv("Funding", $("#bf-jit").checked ? "Just in time from Aave v3" : "From the maker's wallet balance")))),
    h("div", { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Realised APR if the queue clears early or late"), h("span", { class: "chip" }, "Fixed discount")),
      h("div", { class: "panel-body" }, chartEl,
        h("div", { class: "legend" }, h("span", { class: "legend-item" }, h("span", { class: "legend-swatch" }), "Maker APR at " + fmtBps(Number(m.cbp) / 100) + " discount"),
          h("span", { class: "legend-item" }, h("span", { class: "legend-swatch legend-swatch--dash" }), "Aave v3 base, " + fmtPct(base, 2)))),
      h("div", { class: "panel-foot" }, "A fixed discount earns less per year the longer the queue takes. Below the dashed line the capital would have earned more left in Aave.")),
    h("details", { class: "drawer" },
      h("summary", null, "Hashes and signature"),
      h("div", { class: "drawer-body" },
        hash("Domain separator", e.domainSeparator), hash("Bid struct hash", e.bidHash), hash("EIP-712 digest", e.digest),
        hash("Signer", e.signer), hash("Signature mode", String(e.signatureMode).slice(0, 60)), hash("Signature", e.signature),
        stateBlock("empty", "Test key", "Signed with the public Anvil key #0. This signature is worthless on mainnet by design."),
        codeBlock("EIP-712 typed data", typed))),
    codeBlock("fillBid calldata, " + fmtInt(calldataBytes) + " bytes, to " + shortHex(String(e.verifyingContract), 8, 6), q.calldata, { wrap: true }),
    h("div", { class: "stack" }, codeBlock("Maker bot, one command (preview: image not published)", docker),
      h("p", { class: "source-note" }, "The bot never receives a private key. It asks a signer you run (", num("SIGNER_URL"), ") to sign each bid, and posts bids to the relay.")));
  lineChart(chartEl, {
    ariaLabel: "Realised maker APR against days to maturity for the fixed discount of this bid.",
    width: 640, height: 260,
    x: { min: 1, max: 18, ticks: [1, 2, 3.5, 5, 7, 10, 14, 18], fmt: (v) => v + "d", title: "days until the queue pays" },
    y: { min: 0, max: yMax, ticks: Array.from({ length: yMax / stepY + 1 }, (_, i) => i * stepY), fmt: (v) => v + "%", title: "simple APR" },
    series: [{ name: "Maker APR", cls: "chart-line--ink", fn: apr }, { name: "Aave base", cls: "chart-line--dash", fn: () => base }],
    samples: [1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 10, 14, 18],
    tip: (x) => ({ title: "Queue pays in " + fmtDays(x), rows: [["Maker APR", fmtPct(apr(x), 2)], ["Aave base", fmtPct(base, 2)], ["Spread", fmtSigned(apr(x) - base, 2) + " pts"]] }),
  });
}

// ── Security ─────────────────────────────────────────────────────────────────
const ledger = { sev: "all", status: "all" };
function renderTvl(d) {
  const body = $("#tvl-body"), chip = $("#tvl-chip");
  if (!d) { mount(chip); return mount(body, store.state.status === "loading" ? h("div", { class: "skeleton skeleton--block" }, "0") : stateBlock("error", "Balance not read", "The chain could not be reached, so no figure is shown.", [retryBtn()])); }
  const p = d.onchainProbe || {};
  if (!p.probed) { mount(chip, h("span", { class: "chip chip--caution" }, "Unverified")); return mount(body, stateBlock("error", "Balance probe unavailable", "The node did not return balances at this block.")); }
  const zero = p.tvlUsd === 0 && toBig(p.ethWei) === 0n && toBig(p.wethWei) === 0n && toBig(p.usdcRaw) === 0n;
  mount(chip, zero ? h("span", { class: "chip chip--verified" }, h("span", { class: "dot dot--verified" }), "Read on-chain") : h("span", { class: "chip chip--open" }, "Balance present"));
  mount(body,
    h("div", { class: "tvl-figure num" }, zero ? h("span", { class: "dot dot--verified" }) : null, fmtUsd(p.tvlUsd)),
    h("dl", { class: "kv" }, kv("ETH", num(fmtWei(toBig(p.ethWei)) + " wei")), kv("WETH", num(fmtWei(toBig(p.wethWei)) + " wei")), kv("USDC", num(fmtWei(toBig(p.usdcRaw)) + " units")),
      kv("Contract code", num(p.codeSizeBytes === 0 ? "none: not deployed" : fmtInt(p.codeSizeBytes) + " bytes")), kv("Block", num(fmtInt(d.blockNumber)))),
    h("div", { class: "row" }, num(shortHex(String(p.address), 10, 8)), copyButton(() => String(p.address))),
    zero ? null : stateBlock("empty", "A balance sits at this address", "The singleton has no withdraw function. Tokens sent to it, by mistake or as a donation, stay there; no party controls them."));
  $("#tvl-foot").textContent = "Read at block " + fmtInt(d.blockNumber) + ". The fill path never leaves a balance behind, and a payout or a ticket addressed to the singleton itself reverts. The contract has no withdraw function.";
}
function renderInventory(d) {
  const inv = audit && audit.auditV2 && Array.isArray(audit.auditV2.inventory) ? audit.auditV2.inventory : null;
  const c = (d && d.contracts) || {}, probe = (d && d.onchainProbe) || {};
  if (!inv) return mount($("#inv-body"), audit === null && !auditError ? skeletonRows(6, 5) : h("tr", null, h("td", { colspan: "5", class: "wrap-cell" }, stateBlock("empty", "Inventory unavailable", auditError ? "The audit record could not be loaded from the data service." : "contracts/audit/findings_v2.json was not found by the data service."))));
  mount($("#inv-body"), inv.map((row) => {
    const addr = row.addressKey && isAddress(c[row.addressKey]) ? c[row.addressKey] : null;
    const live = row.addressKey === "rfq" && probe.probed && probe.codeSizeBytes > 0;
    return h("tr", null, h("th", { scope: "row" }, String(row.contract).slice(0, 40), sub(String(row.role).slice(0, 80))),
      h("td", { class: "r" }, num(Number.isFinite(row.sloc) ? fmtInt(row.sloc) : "—")), h("td", { class: "r" }, num(Number.isFinite(row.runtimeBytes) ? fmtInt(row.runtimeBytes) : "—")),
      h("td", null, addr ? num(shortHex(addr, 8, 6)) : h("span", { class: "subtle" }, String(row.addressNote || "per deployment").slice(0, 40))),
      h("td", null, live ? h("span", { class: "chip chip--verified" }, "Deployed") : h("span", { class: "chip" }, "Not deployed")));
  }));
}
function allFindings() {
  if (!audit) return [];
  const v1 = (audit.findings || []).map((f) => ({ id: String(f.id), sev: String(f.sev), status: String(f.status), audit: "v1", where: String(f.contract || ""), title: String(f.title || ""), attack: "", patch: String(f.fix || ""), poc: "" }));
  const v2 = ((audit.auditV2 && audit.auditV2.findings) || []).map((f) => ({ id: String(f.id), sev: String(f.sev), status: String(f.status), audit: "v2", where: String(f.file || ""), title: String(f.title || ""), attack: String(f.attack || ""), patch: String(f.patch || ""), poc: String(f.poc || ""), layer: String(f.layer || "") }));
  return [...v2, ...v1];
}
function renderLedger() {
  const body = $("#led-body"), sum = $("#led-summary");
  if (!audit) { mount(sum); return mount(body, auditError ? stateBlock("error", ...describeError(auditError)) : h("div", { class: "skeleton skeleton--block" }, "0")); }
  const all = allFindings(), isOpen = (f) => f.status === "OPEN";
  const open = all.filter(isOpen), count = (sev) => open.filter((f) => f.sev === sev).length;
  mount(sum, h("span", null, h("strong", null, String(all.length)), " findings across two audits"),
    h("span", null, h("strong", null, String(open.length)), " open: ", num(count("HIGH") + " High, " + count("MEDIUM") + " Medium, " + count("LOW") + " Low, " + count("INFO") + " Info")),
    h("span", null, h("strong", null, String(all.length - open.length)), " closed"));
  const rows = all.filter((f) => (ledger.sev === "all" || f.sev === ledger.sev) && (ledger.status === "all" || (ledger.status === "OPEN") === isOpen(f)));
  if (!rows.length) return mount(body, h("div", { class: "panel-body" }, stateBlock("empty", "No findings match", "Change the severity or status filter.")));
  const statusChip = (f) => isOpen(f) ? h("span", { class: "chip chip--open" }, h("span", { class: "dot dot--open" }), "Open")
    : f.status === "REFUTED" ? h("span", { class: "chip" }, "Refuted") : h("span", { class: "chip chip--verified" }, f.status === "PATCHED" ? "Patched" : "Fixed");
  const part = (title, text) => (text ? h("div", null, h("h3", null, title), h("p", null, text)) : null);
  mount(body, rows.map((f) => h("details", { class: "finding" },
    h("summary", null, num(f.id.slice(0, 8)), h("span", { class: "chip chip--sev-" + f.sev.toLowerCase().replace(/[^a-z]/g, "") }, f.sev[0] + f.sev.slice(1).toLowerCase()),
      h("span", { class: "finding-title" }, f.title.slice(0, 200), sub("Audit " + f.audit + (f.layer ? " · " + f.layer.slice(0, 20) : "") + " · " + f.where.slice(0, 80))), statusChip(f)),
    h("div", { class: "finding-body" }, part("Attack", f.attack.slice(0, 1200)), part(f.audit === "v1" || f.status === "PATCHED" ? "Fix applied" : f.status === "OPEN" ? "Recommendation" : "Result", f.patch.slice(0, 1200)), part("Proof", f.poc.slice(0, 400))))));
}
function renderAuditTables() {
  if (!audit) {
    const none = (cols) => [h("tr", null, h("td", { colspan: String(cols), class: "wrap-cell" }, h("span", { class: "muted" }, "Not loaded.")))];
    mount($("#z3-body"), auditError ? none(3) : skeletonRows(4, 3)); mount($("#gas-body"), auditError ? none(3) : skeletonRows(4, 3));
    return mount($("#tools-body"), auditError ? none(2) : skeletonRows(4, 2));
  }
  const z = audit.z3;
  if (z && Array.isArray(z.results)) {
    const all = z.proved === z.total;
    mount($("#z3-chip"), h("span", { class: "chip " + (all ? "chip--verified" : "chip--open") }, all ? h("span", { class: "dot dot--verified" }) : null, z.proved + "/" + z.total + " proved"));
    mount($("#z3-body"), z.results.map((r) => h("tr", null, h("th", { scope: "row" }, String(r.theorem).replace(/_/g, " ").slice(0, 70)),
      h("td", null, String(r.status).slice(0, 24)), h("td", { class: "r" }, num(fmtNum(Number(r.ms), 0) + " ms")))));
  } else mount($("#z3-body"), h("tr", null, h("td", { colspan: "3", class: "wrap-cell" }, stateBlock("empty", "No proof receipts", "Run scripts/verify_math_z3.py with --json to record them."))));
  mount($("#gas-body"), (audit.forkReceipts || []).map((r) => h("tr", null, h("th", { scope: "row" }, String(r.scenario).slice(0, 80)),
    h("td", { class: "r" }, num(String(r.sellerOut).slice(0, 24)), sub(String(r.fee).slice(0, 32))), h("td", { class: "r" }, num(fmtInt(Number(r.gas)))))));
  mount($("#tools-body"), (audit.tools || []).map((t) => h("tr", null, h("th", { scope: "row" }, String(t.name).slice(0, 60)), h("td", { class: "wrap-cell" }, String(t.result).slice(0, 160)))));
  const att = audit.attestation;
  if (att && att.note) $("#gas-foot").textContent = String(att.note).slice(0, 240);
}
function renderSecurity() { const d = store.state.data; renderTvl(d); renderInventory(d); renderLedger(); renderAuditTables(); }
async function loadAudit() {
  try { audit = await apiGet("/api/audit"); auditError = null; } catch (e) { auditError = e; }
  renderSecurity();
}

// ── Boot ─────────────────────────────────────────────────────────────────────
applyBrand();
bindThemeToggle($("#theme-toggle"));
initTabs(); initWallet();
const exitMode = radioGroup($("#exit-mode"), (ds) => { exit.mode = ds.mode; exit.sim = null; exit.reqKey = ""; exit.quote = null; exit.status = "idle"; renderExit(); });
radioGroup($("#curve-apr"), (ds) => { markets.apr = Number(ds.apr); if (store.state.data) renderCurve(store.state.data); });
radioGroup($("#tape-proto"), (ds) => { markets.proto = ds.proto; if (store.state.data) renderTape(store.state.data); });
$("#tape-min").addEventListener("input", (e) => { markets.min = e.target.value; if (store.state.data) renderTape(store.state.data); });
bidAdapter = radioGroup($("#bf-adapter"), (ds) => setBidForm(ds.adapter, ds.adapter === "erc7540" ? "1000000" : "1000"));
$("#bid-form").addEventListener("submit", (e) => { e.preventDefault(); submitBid(); });
radioGroup($("#led-sev"), (ds) => { ledger.sev = ds.sev; renderLedger(); });
radioGroup($("#led-status"), (ds) => { ledger.status = ds.status; renderLedger(); });

let firstData = true;
store.subscribe((st) => {
  renderStatus(st);
  if (st.status === "loading") { renderExitSource(); return; }
  if (st.data && firstData) { firstData = false; const lido = st.data.spreads.find((r) => r.adapterKey === "lido" && r.quality === "live"); if (lido) $("#bf-spot").value = String(lido.bestSpotBps); }
  renderExit();
  if (!$("#view-markets").hidden) renderMarkets();
  if (!$("#view-security").hidden) renderSecurity();
});
setInterval(() => { renderStatus(store.state); if (exit.quote && !$("#view-exit").hidden) { if (exit.quote.deadline <= Date.now() / 1000) { exit.reqKey = ""; requestExitQuote(); } } }, 5000);
showView(location.hash.slice(1) || "exit");
store.start();
loadAudit();
