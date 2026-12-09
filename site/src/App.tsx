import { useCallback, useEffect, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  Code2,
  Lock,
  ShieldCheck,
} from "lucide-react";
import { useWebHaptics } from "web-haptics/react";
import { BrandMark } from "./components/BrandMark";
import { HeroExitStage } from "./components/HeroExitStage";
import { ExitCalculator } from "./components/ExitCalculator";
import { IngotBento } from "./components/IngotBento";
import {
  SEPOLIA_APP_URL,
  SEPOLIA_GENESIS_URL,
  computeExitQuote,
  computeIngotAllInBps,
  deriveEthMakerApr,
  deriveUsdMakerApr,
  fetchLiveRelayData,
  type LiveBenchmarkRow,
  type LiveRelayData,
} from "./lib/relay";

const PROTOCOLS = [
  { name: "Lido", dot: "proto-dot--lido" },
  { name: "ether.fi", dot: "proto-dot--etherfi" },
  { name: "Aave", dot: "proto-dot--aave" },
  { name: "Safe", dot: "proto-dot--safe" },
  { name: "CoW", dot: "proto-dot--cow" },
  { name: "Maple", dot: "proto-dot--maple" },
] as const;

const STEPS = [
  {
    num: "01",
    title: "Pick what is waiting",
    desc: "Choose an existing withdrawal ticket or enter an amount of staked ETH you want to exit today.",
    note: "Works with standard wallets and Safe multisigs.",
  },
  {
    num: "02",
    title: "See your exact payout",
    desc: "Liquidity providers return a signed quote upfront. You see the final amount you keep before touching a button.",
    note: "No price impact surprises after you confirm.",
  },
  {
    num: "03",
    title: "Approve once, settle atomically",
    desc: "After token approval, your withdrawal transfers out and WETH (or USDC on credit vaults) arrives directly in your wallet in the same Ethereum block.",
    note: "About 12 seconds once confirmed.",
  },
] as const;

const FAQS = [
  {
    q: "How fast do I get my money?",
    a: "Approve the token or withdrawal NFT once, then submit the fill transaction. WETH (or USDC on credit vaults) lands in your wallet as soon as that block confirms, usually around 12 seconds.",
  },
  {
    q: "Do you ever hold my funds?",
    a: "No. Your withdrawal ticket goes straight to the liquidity provider and WETH or USDC comes straight to your wallet in the same atomic transaction. Ingot finishes every trade holding zero.",
  },
  {
    q: "What does it cost?",
    a: "You pay two things, both shown upfront: a small early-exit discount based on how many days are left in line, plus a flat 0.02% Ingot fee ($2 on $10,000).",
  },
  {
    q: "When should I use a normal swap instead?",
    a: "During calm markets, small exits can sometimes be cheaper on a standard DEX swap. We show live CoW and KyberSwap rates right on this page so you can always pick the best payout. Ingot shines on larger exits, busy queues, and assets without deep pools.",
  },
  {
    q: "Is Ingot live on Ethereum mainnet right now?",
    a: "Not yet. The contracts are live and verified on the Sepolia testnet, where you can try real clickable exits with test tokens at zero cost. Mainnet launches only after an external third-party security review.",
  },
  {
    q: "I run a trading desk or build routers. Where are the technical docs?",
    a: "Everything is open source on GitHub, including the compact core contracts, internal audit reports, formal math checks, OpenAPI relay spec, and the published @ingot-fi/solver-sdk package on npm. Reach us anytime at desk@ingot.fi.",
  },
] as const;

const EMPTY_LIVE: LiveRelayData = {
  relayOnline: false,
  blockNumber: null,
  ethUsd: null,
  aaveWethAprPct: null,
  aaveUsdcAprPct: null,
  lidoPendingCount: null,
  lidoPendingEth: null,
  benchmarks: [],
  assetBenchmarks: {
    stETH: [],
    weETH: [],
    syrupUSDC: [],
    syrupUSDT: [],
  },
  benchmarkBlock: null,
};

function formatBps(bps: number | null): string {
  if (bps === null || !Number.isFinite(bps)) return "--";
  if (bps >= 1000) return `${bps.toLocaleString("en-US", { maximumFractionDigits: 0 })} bps (${(bps / 100).toFixed(1)}%)`;
  return `${bps.toFixed(2)} bps`;
}

function formatSizeLabel(row: LiveBenchmarkRow): string {
  if (row.sizeUnit === "USD") {
    const m = row.sizeNominal / 1_000_000;
    return `$${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M ${row.asset}`;
  }
  return `${row.sizeNominal.toLocaleString("en-US")} ${row.asset}`;
}

function formatSavingsUsd(row: LiveBenchmarkRow, ingotBps: number, ethUsd: number | null): string {
  if (row.bestDexBps === null) return "--";
  const diffBps = row.bestDexBps - ingotBps;
  if (diffBps <= 0) return `DEX tighter by ${Math.abs(diffBps).toFixed(1)} bps`;
  const notionalUsd =
    row.sizeUnit === "USD"
      ? row.sizeNominal
      : ethUsd !== null && ethUsd > 0
        ? row.sizeNominal * ethUsd
        : null;
  if (notionalUsd === null) return `Save ${diffBps.toFixed(1)} bps`;
  const saved = (notionalUsd * diffBps) / 10_000;
  if (saved >= 1_000_000) return `Save $${(saved / 1_000_000).toFixed(2)}M`;
  if (saved >= 1_000) return `Save $${Math.round(saved).toLocaleString("en-US")}`;
  return `Save $${saved.toFixed(0)}`;
}

function bpsToPctText(bps: number | null): string {
  if (bps === null || !Number.isFinite(bps)) return "Loading";
  return `${(bps / 100).toFixed(2)}%`;
}

export function App() {
  const { trigger } = useWebHaptics();
  const [live, setLive] = useState<LiveRelayData>(EMPTY_LIVE);
  const [activeStep, setActiveStep] = useState(0);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  const softHaptic = useCallback(() => {
    try {
      void trigger("selection");
    } catch {
      // Haptics are progressive enhancement on mobile devices.
    }
  }, [trigger]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchLiveRelayData(controller.signal).then((data) => {
      if (!controller.signal.aborted) setLive(data);
    });
    return () => controller.abort();
  }, []);

  const ethMakerApr = deriveEthMakerApr(live.aaveWethAprPct);
  const usdMakerApr = deriveUsdMakerApr(live.aaveUsdcAprPct);
  const sample4dKept = computeExitQuote(100, 4, ethMakerApr).keptPct;

  const row100 = live.benchmarks.find((r) => r.sizeNominal === 100) ?? null;
  const row1000 = live.benchmarks.find((r) => r.sizeNominal === 1000) ?? null;
  const pct100 = row100 ? bpsToPctText(row100.bestDexBps) : null;
  const pct1000 = row1000 ? bpsToPctText(row1000.bestDexBps) : null;
  const dexCostLabel =
    row100 && row100.bestDexBps !== null && pct100
      ? row1000 && row1000.bestDexBps !== null && pct1000 && pct1000 !== pct100
        ? `${pct100} to ${pct1000} live`
        : `${row100.bestDexBps.toFixed(2)} bps live`
      : "Varies with pool depth";
  const stEth4dIngotBps = computeIngotAllInBps(ethMakerApr, row100?.waitDays ?? 4);
  const ingotBenchLabel = `${stEth4dIngotBps.toFixed(2)} bps (Aave + 2%, ${row100?.waitDays ?? 4}d)`;

  const featuredBenchRows: LiveBenchmarkRow[] = [
    live.assetBenchmarks.stETH.find((r) => r.sizeNominal === 100),
    live.assetBenchmarks.stETH.find((r) => r.sizeNominal === 25000),
    live.assetBenchmarks.weETH.find((r) => r.sizeNominal === 100),
    live.assetBenchmarks.weETH.find((r) => r.sizeNominal === 5000),
    live.assetBenchmarks.weETH.find((r) => r.sizeNominal === 10000),
    live.assetBenchmarks.syrupUSDC.find((r) => r.sizeNominal === 1_000_000),
    live.assetBenchmarks.syrupUSDC.find((r) => r.sizeNominal === 5_000_000),
    live.assetBenchmarks.syrupUSDC.find((r) => r.sizeNominal === 10_000_000),
    live.assetBenchmarks.syrupUSDT.find((r) => r.sizeNominal === 5_000_000),
  ].filter((r): r is LiveBenchmarkRow => r !== undefined);

  const lidoTrappedUsd =
    live.lidoPendingEth !== null && live.ethUsd !== null
      ? live.lidoPendingEth * live.ethUsd
      : null;

  return (
    <div id="top">
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <div className="nav-shell">
        <header className="nav-bar">
          <a className="brand" href="#top" aria-label="Ingot home">
            <BrandMark />
            <span className="trim">Ingot</span>
          </a>

          <nav className="nav-links" aria-label="Primary">
            <a href="#calculator">Calculator</a>
            <a href="#how">How it works</a>
            <a href="#compare">Compare</a>
            <a href="#safety">Safety</a>
            <a href="#faq">FAQ</a>
          </nav>

          <div className="nav-actions">
            <a
              className="btn btn--quiet"
              href="https://github.com/ingot-fi/ingot"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="trim">Docs</span>
            </a>
            <a className="btn btn--primary btn--sm" href="/app/" onClick={softHaptic}>
              <span className="trim">Launch app</span>
            </a>
          </div>
        </header>
      </div>

      <main id="main">
        {/* Hero */}
        <section className="hero-band">
          <div className="wrap">
            <div className="hero-copy">
              <a className="announce-pill" href={SEPOLIA_APP_URL} onClick={softHaptic}>
                <span className="live-dot" aria-hidden="true" />
                <span className="trim">Live on Sepolia testnet · Mainnet coming soon</span>
                <ArrowRight size={13} strokeWidth={2.2} aria-hidden="true" />
              </a>

              <h1 className="hero-h1">Never wait for your money.</h1>

              <p className="hero-lede">
                Exit staked assets and locked withdrawals in seconds instead of days. Locked quote upfront, zero custody, and WETH or USDC routed straight to your wallet.
              </p>

              <div className="hero-ctas">
                <a className="btn btn--primary" href={SEPOLIA_APP_URL} onClick={softHaptic}>
                  <span className="trim">Try live sandbox</span>
                  <ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />
                </a>
                <a className="btn btn--glass" href="#calculator" onClick={softHaptic}>
                  <span className="trim">Estimate my payout</span>
                </a>
              </div>
            </div>

            <HeroExitStage onReplayHaptic={softHaptic} />
          </div>
        </section>

        {/* Simple 3-number strip + honest protocol strip */}
        <section className="metrics-section wrap" aria-label="Key facts">
          <div className="metrics-grid">
            <div className="metric-card">
              <div className="metric-val num">~12 sec</div>
              <div className="metric-label">To receive WETH or USDC after approval, not days</div>
            </div>
            <div className="metric-card">
              <div className="metric-val num">{sample4dKept.toFixed(2)}%</div>
              <div className="metric-label">Kept on a 4-day exit at Aave + 2% ({ethMakerApr.toFixed(2)}% APR)</div>
            </div>
            <div className="metric-card">
              <div className="metric-val num">$0</div>
              <div className="metric-label">Held by Ingot before, during, or after a trade</div>
            </div>
          </div>

          <div className="protocols-bar" aria-label="Compatible Ethereum protocols">
            <span className="protocols-caption">Built for</span>
            {PROTOCOLS.map((p) => (
              <span key={p.name} className="proto-pill">
                <span className={`proto-dot ${p.dot}`} aria-hidden="true" />
                <span className="trim">{p.name}</span>
              </span>
            ))}
          </div>
        </section>

        {/* Interactive frosted glass calculator */}
        <ExitCalculator
          ethUsd={live.ethUsd}
          aaveWethAprPct={live.aaveWethAprPct}
          onHaptic={softHaptic}
        />

        {/* Mixed checkerboard bento grid */}
        <IngotBento aprPct={ethMakerApr} onHaptic={softHaptic} />

        {/* How it works */}
        <section className="section wrap" id="how" aria-labelledby="how-h">
          <div className="section-head">
            <h2 className="section-h2" id="how-h">
              Three steps. One transaction.
            </h2>
            <p className="section-sub">
              No bridging, no locking funds in a new pool, and nothing to come back and claim next week.
            </p>
          </div>

          <div className="steps-grid">
            {STEPS.map((s, idx) => (
              <button
                key={s.num}
                type="button"
                className="step-card"
                aria-pressed={activeStep === idx}
                onClick={() => {
                  softHaptic();
                  setActiveStep(idx);
                }}
              >
                <span className="step-num num">
                  <span className="trim">{s.num}</span>
                </span>
                <h3 className="step-title">{s.title}</h3>
                <p className="step-desc">{s.desc}</p>
                <span className="step-note">{s.note}</span>
              </button>
            ))}
          </div>
        </section>

        {/* Honest plain-English comparison */}
        <section className="section wrap" id="compare" aria-labelledby="cmp-h">
          <div className="section-head">
            <h2 className="section-h2" id="cmp-h">
              Three ways out. Pick the best one.
            </h2>
            <p className="section-sub">
              Idle maker liquidity stays inside Aave v3 earning baseline supply yield until the exact block a fill settles. That prices exits off carry cost (live Aave + spread), beating DEX depth on queued tickets, large LST exits, and credit vaults.
            </p>
          </div>

          <div className="compare-panel">
            <div className="compare-scroll">
              <table className="compare-table">
                <caption className="sr-only">
                  Comparison between waiting in the queue, swapping on a DEX, and exiting with Ingot
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Option</th>
                    <th scope="col">Time to payout</th>
                    <th scope="col">100 stETH cost</th>
                    <th scope="col">Best for</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">Wait in line</th>
                    <td>Days to weeks</td>
                    <td className="num">0.00%</td>
                    <td>When you are in no rush</td>
                  </tr>
                  <tr>
                    <th scope="row">Swap on a DEX</th>
                    <td>Instant</td>
                    <td className="num">{dexCostLabel}</td>
                    <td>Small liquid swaps (no route once queued)</td>
                  </tr>
                  <tr className="compare-row--highlight">
                    <th scope="row">Exit with Ingot</th>
                    <td>~12 seconds</td>
                    <td className="num">{ingotBenchLabel}</td>
                    <td>Queued NFTs, whale LSTs, and credit vaults</td>
                  </tr>
                </tbody>
              </table>
            </div>
            {featuredBenchRows.length > 1 && (
              <div className="compare-scroll">
                <table className="compare-table">
                  <caption className="sr-only">
                    Live mainnet DEX exit discounts versus Aave-linked Ingot estimates across stETH, weETH, syrupUSDC, and syrupUSDT
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Live market route</th>
                      <th scope="col">Best DEX (CoW / Kyber)</th>
                      <th scope="col">Ingot (Aave + spread)</th>
                      <th scope="col">vs DEX</th>
                    </tr>
                  </thead>
                  <tbody>
                    {featuredBenchRows.map((row) => {
                      const apr = row.sizeUnit === "USD" ? usdMakerApr : ethMakerApr;
                      const ingotBps = computeIngotAllInBps(apr, row.waitDays);
                      const wins = row.bestDexBps !== null && row.bestDexBps > ingotBps;
                      return (
                        <tr
                          key={`${row.asset}-${row.sizeNominal}`}
                          className={wins ? "compare-row--highlight" : undefined}
                        >
                          <th scope="row">{formatSizeLabel(row)}</th>
                          <td className="num">{formatBps(row.bestDexBps)}</td>
                          <td className="num">
                            {ingotBps.toFixed(2)} bps ({row.waitDays}d)
                          </td>
                          <td className="num">{formatSavingsUsd(row, ingotBps, live.ethUsd)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="compare-foot">
              <span className="num">
                {live.benchmarkBlock
                  ? `Live DEX rates at block ${live.benchmarkBlock.toLocaleString("en-US")}.`
                  : "Live DEX rates checked hourly from CoW and KyberSwap."}
                {live.aaveWethAprPct !== null
                  ? ` Aave v3 base ${live.aaveWethAprPct.toFixed(2)}% WETH${live.aaveUsdcAprPct !== null ? ` / ${live.aaveUsdcAprPct.toFixed(2)}% USDC` : ""}.`
                  : ""}
                {live.lidoPendingCount !== null && live.lidoPendingEth !== null
                  ? ` ${Math.round(live.lidoPendingEth).toLocaleString("en-US")} stETH${lidoTrappedUsd !== null ? ` ($${(lidoTrappedUsd / 1_000_000).toFixed(1)}M)` : ""} across ${live.lidoPendingCount.toLocaleString("en-US")} queued Lido NFTs.`
                  : ""}
              </span>
              <a className="text-link" href="/app/#markets">
                <span>See full market data</span>
                <ArrowUpRight size={14} strokeWidth={2.2} aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>

        {/* Quiet Safety band */}
        <section className="section wrap" id="safety" aria-labelledby="safety-h">
          <div className="safety-panel">
            <div className="section-head">
              <h2 className="section-h2" id="safety-h">
                Built to be trusted, not guessed at.
              </h2>
              <p className="section-sub">
                Mainnet stays paused until an external third-party review is finished. You can read every line and inspect our live Sepolia test fills today.
              </p>
            </div>

            <div className="safety-cols">
              <div className="safety-item">
                <span className="safety-icon" aria-hidden="true">
                  <Lock size={18} strokeWidth={2} />
                </span>
                <h3>Non-custodial by design</h3>
                <p>
                  No pooled deposits sitting around waiting to be drained. Trades swap straight between wallets in one step.
                </p>
              </div>
              <div className="safety-item">
                <span className="safety-icon" aria-hidden="true">
                  <Code2 size={18} strokeWidth={2} />
                </span>
                <h3>Tiny, open-source code</h3>
                <p>
                  Under 1,000 lines of dependency-free Solidity so an engineer can read the entire core in a single afternoon.
                </p>
              </div>
              <div className="safety-item">
                <span className="safety-icon" aria-hidden="true">
                  <ShieldCheck size={18} strokeWidth={2} />
                </span>
                <h3>Checked and verified live</h3>
                <p>
                  Backed by automated tests, formal math proofs, internal security reviews, and live verified Sepolia transactions.
                </p>
              </div>
            </div>

            <div className="safety-links">
              <span className="status-pill status-pill--blue">
                <span className="trim">Pre-launch · External review pending</span>
              </span>
              <div className="link-group">
                <a
                  className="text-link"
                  href={SEPOLIA_GENESIS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>Live Sepolia receipt</span>
                  <ArrowUpRight size={14} strokeWidth={2.2} aria-hidden="true" />
                </a>
                <a className="text-link" href="/app/#security">
                  <span>Proofs and contracts</span>
                  <ArrowUpRight size={14} strokeWidth={2.2} aria-hidden="true" />
                </a>
                <a
                  className="text-link"
                  href="https://github.com/ingot-fi/ingot/blob/main/contracts/SECURITY_AUDIT_V2.md"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>Security report</span>
                  <ArrowUpRight size={14} strokeWidth={2.2} aria-hidden="true" />
                </a>
                <a
                  className="text-link"
                  href="https://github.com/ingot-fi/ingot"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>GitHub</span>
                  <ArrowUpRight size={14} strokeWidth={2.2} aria-hidden="true" />
                </a>
              </div>
            </div>
          </div>
        </section>

        {/* Plain-English FAQ */}
        <section className="section wrap" id="faq" aria-labelledby="faq-h">
          <div className="section-head section-head--center">
            <h2 className="section-h2" id="faq-h">
              Questions, answered simply.
            </h2>
          </div>

          <div className="faq-list">
            {FAQS.map((item, idx) => {
              const isOpen = openFaq === idx;
              const panelId = `faq-panel-${idx}`;
              return (
                <div key={item.q} className="faq-item" data-open={isOpen || undefined}>
                  <button
                    type="button"
                    className="faq-q"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => {
                      softHaptic();
                      setOpenFaq(isOpen ? null : idx);
                    }}
                  >
                    <span>{item.q}</span>
                    <ChevronDown
                      className="faq-chev"
                      size={18}
                      strokeWidth={2.1}
                      aria-hidden="true"
                    />
                  </button>
                  <div id={panelId} className="faq-a-wrap" role="region">
                    <div className="faq-a-inner">
                      <p className="faq-a">{item.a}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Closing luminous CTA */}
        <section className="section wrap" aria-labelledby="cta-h">
          <div className="cta-card">
            <h2 id="cta-h">Ready when you are.</h2>
            <p>
              Try a live test exit on Sepolia in under a minute, or write our team to partner on liquidity.
            </p>
            <div className="hero-ctas">
              <a className="btn btn--primary" href="/app/" onClick={softHaptic}>
                <span className="trim">Open app</span>
                <ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />
              </a>
              <a
                className="btn btn--glass"
                href="mailto:desk@ingot.fi?subject=Ingot%20partnership"
                onClick={softHaptic}
              >
                <span className="trim">Email desk@ingot.fi</span>
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="wrap">
          <div className="footer-grid">
            <div>
              <a className="brand" href="#top">
                <BrandMark />
                <span className="trim">Ingot</span>
              </a>
              <p className="footer-tagline">
                Instant exits for staked assets and locked withdrawals on Ethereum.
              </p>
              <a
                className="status-badge"
                href="https://relay.ingot.fi/v1/health"
                target="_blank"
                rel="noopener noreferrer"
              >
                <span className="live-dot" aria-hidden="true" />
                <span className="trim num">
                  {live.relayOnline && live.blockNumber
                    ? `Live feed · Block ${live.blockNumber.toLocaleString("en-US")}`
                    : live.relayOnline
                      ? "Live feed operational"
                      : "Checking live feed"}
                </span>
              </a>
            </div>

            <div className="footer-col">
              <h3>Product</h3>
              <ul>
                <li><a href="/app/">Open app</a></li>
                <li><a href="/app/#markets">Live markets</a></li>
                <li><a href="#calculator">Calculator</a></li>
                <li><a href="#compare">Compare routes</a></li>
              </ul>
            </div>

            <div className="footer-col">
              <h3>Developers</h3>
              <ul>
                <li><a href="https://github.com/ingot-fi/ingot" target="_blank" rel="noopener noreferrer">GitHub</a></li>
                <li><a href="https://www.npmjs.com/package/@ingot-fi/solver-sdk" target="_blank" rel="noopener noreferrer">Solver SDK (npm)</a></li>
                <li><a href="/app/#makers">Bid builder</a></li>
                <li><a href="https://github.com/ingot-fi/ingot/blob/main/rfq-relay/openapi.json" target="_blank" rel="noopener noreferrer">API spec</a></li>
              </ul>
            </div>

            <div className="footer-col">
              <h3>Safety</h3>
              <ul>
                <li><a href="/app/#security">Contracts and proofs</a></li>
                <li><a href={SEPOLIA_GENESIS_URL} target="_blank" rel="noopener noreferrer">Sepolia receipt</a></li>
                <li><a href="/.well-known/security.txt">security.txt</a></li>
                <li><a href="mailto:desk@ingot.fi">desk@ingot.fi</a></li>
              </ul>
            </div>
          </div>

          <div className="footer-bottom">
            <span>Ingot (ingot.fi) · Pre-launch testnet software. Do not send mainnet funds yet.</span>
            <span>MIT License · 2026</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
