import { useMemo, useState } from "react";
import { ArrowUpRight, Clock, Zap } from "lucide-react";
import { Liveline } from "liveline";
import { Roll } from "../stageshow";
import { SEPOLIA_GENESIS_URL, computeExitQuote } from "../lib/relay";

interface IngotBentoProps {
  aprPct: number;
  onHaptic: () => void;
}

const DAY_SEC = 86_400;

export function IngotBento({ aprPct, onHaptic }: IngotBentoProps) {
  const [instantOn, setInstantOn] = useState(true);
  const [hovered, setHovered] = useState<{ day: number; keptPct: number } | null>(null);

  const { startTime, curveData } = useMemo(() => {
    const endSec = Math.floor(Date.now() / 1000);
    const startSec = endSec - 14 * DAY_SEC;
    const pts = [];
    for (let day = 1; day <= 14; day += 1) {
      const q = computeExitQuote(100, day, aprPct);
      pts.push({ time: startSec + day * DAY_SEC, value: Number(q.keptPct.toFixed(3)) });
    }
    return { startTime: startSec, curveData: pts };
  }, [aprPct]);

  const activeDay = hovered?.day ?? 14;
  const activeKept = hovered?.keptPct ?? curveData[13]?.value ?? 99.596;

  return (
    <section className="section wrap" aria-labelledby="bento-h">
      <div className="section-head">
        <h2 className="section-h2" id="bento-h">
          Simple to use. Built to grow.
        </h2>
        <p className="section-sub">
          Everything you need to skip a withdrawal queue in one clean motion, with room for every locked asset next.
        </p>
      </div>

      <div className="bento-grid ingot-stage">
        {/* Tile 1 (Hero wide, single window chrome in the entire grid): live animated Liveline Canvas chart */}
        <article className="tile tile--span2 tile--glass">
          <div className="tile-copy">
            <h3 className="tile-title">Shorter wait, smaller discount.</h3>
            <p className="tile-sub">
              Hover across the curve to see how much of your ETH you keep from 1 to 14 days out.
            </p>
          </div>

          <div className="bento-window">
            <div className="bento-win-bar">
              <div className="win-dots" aria-hidden="true">
                <span className="win-dot win-dot--r" />
                <span className="win-dot win-dot--y" />
                <span className="win-dot win-dot--g" />
              </div>
              <span className="chart-caption num">Exit rate curve ({aprPct.toFixed(2)}% APR) · Hover to scrub</span>
            </div>
            <div className="bento-win-body">
              <div className="chart-head-row">
                <span className="chart-big num">
                  <Roll>{`${activeKept.toFixed(2)}% kept`}</Roll>
                </span>
                <span className="chart-caption num">
                  {activeDay === 1 ? "1 day left in line" : `${activeDay} days left in line`}
                </span>
              </div>
              <div className="chart-frame">
                <Liveline
                  data={curveData}
                  value={activeKept}
                  theme="light"
                  color="#2563eb"
                  window={13 * DAY_SEC}
                  fill
                  grid
                  scrub
                  exaggerate
                  pulse={false}
                  badge={false}
                  momentum="flat"
                  formatValue={(v) => `${v.toFixed(2)}%`}
                  formatTime={(t) => {
                    const d = Math.max(1, Math.min(14, Math.round((t - startTime) / DAY_SEC)));
                    return `${d}d`;
                  }}
                  onHover={(pt) => {
                    if (!pt) {
                      setHovered(null);
                      return;
                    }
                    const d = Math.max(1, Math.min(14, Math.round((pt.time - startTime) / DAY_SEC)));
                    setHovered({ day: d, keptPct: pt.value });
                  }}
                />
              </div>
            </div>
          </div>
        </article>

        {/* Tile 2: Giant single stat (contrasts wide UI window) */}
        <article className="tile tile--warm">
          <div className="tile-copy">
            <h3 className="tile-title">One tiny flat fee.</h3>
            <p className="tile-sub">
              Two dollars on ten thousand. No surprise slippage once you sign.
            </p>
          </div>
          <div className="stat-hero num">0.02%</div>
        </article>

        {/* Tile 3: One oversized playful interactive control */}
        <article className="tile tile--iris">
          <div className="tile-copy">
            <h3 className="tile-title">Wait or walk out.</h3>
            <p className="tile-sub">
              Keep your full payout in the queue, or take instant WETH whenever you want it.
            </p>
          </div>
          <div className="big-toggle-stage">
            <button
              type="button"
              role="switch"
              className="big-switch"
              aria-checked={instantOn}
              aria-label="Toggle between waiting 9 days and getting paid now"
              onClick={() => {
                onHaptic();
                setInstantOn((v) => !v);
              }}
            >
              <span className="big-switch-thumb" aria-hidden="true">
                {instantOn ? <Zap size={24} strokeWidth={2.2} /> : <Clock size={24} strokeWidth={2.1} />}
              </span>
            </button>
            <div className="big-switch-readout num">
              <Roll variant="fade">
                {instantOn ? "Paid in ~12 seconds" : "Waiting 9 days"}
              </Roll>
            </div>
          </div>
        </article>

        {/* Tile 4: Tactile brushed-champagne physical Ingot receipt ticket linking to real Sepolia fill */}
        <article className="tile">
          <div className="tile-copy">
            <h3 className="tile-title">Real receipts on chain.</h3>
            <p className="tile-sub">
              Our first live Sepolia exit settled 100 test stETH in one block. Click to inspect.
            </p>
          </div>
          <a
            className="ingot-ticket-link"
            href={SEPOLIA_GENESIS_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Inspect verified Sepolia genesis fill transaction on Etherscan"
          >
            <div className="ingot-ticket">
              <div className="ticket-top">
                <span>Ingot receipt · Sepolia</span>
                <ArrowUpRight size={14} strokeWidth={2.4} aria-hidden="true" />
              </div>
              <div className="ticket-val num">99.7334 tWETH</div>
              <div className="ticket-meta mono">
                <span>Block 12297853</span>
                <span>0xcef9...bef4</span>
              </div>
            </div>
          </a>
        </article>

        {/* Tile 5: Quiet 1-stroke direct dot-flow diagram (zero custody) */}
        <article className="tile tile--mint">
          <div className="tile-copy">
            <h3 className="tile-title">We never hold your funds.</h3>
            <p className="tile-sub">
              WETH or USDC moves straight from liquidity providers to your wallet in the same transaction.
            </p>
          </div>
          <div className="flow-diagram">
            <svg
              className="flow-svg"
              viewBox="0 0 280 96"
              role="img"
              aria-label="Funds travel directly from liquidity to your wallet while Ingot stays at zero balance."
            >
              <rect x="6" y="22" width="84" height="52" rx="12" fill="#ffffff" stroke="#d4d4d8" strokeWidth="1.2" />
              <text x="48" y="45" textAnchor="middle" fontSize="11" fontWeight="650" fill="#17171a">
                Liquidity
              </text>
              <text x="48" y="60" textAnchor="middle" fontSize="10" fill="#6e6e76">
                Always ready
              </text>

              <rect x="190" y="22" width="84" height="52" rx="12" fill="#17171a" />
              <text x="232" y="45" textAnchor="middle" fontSize="11" fontWeight="650" fill="#ffffff">
                Your wallet
              </text>
              <text x="232" y="60" textAnchor="middle" fontSize="10" fill="#a1a1aa">
                Paid in 12s
              </text>

              <line x1="94" y1="48" x2="184" y2="48" stroke="#bbf7d0" strokeWidth="4" strokeLinecap="round" />
              <line
                x1="94"
                y1="48"
                x2="184"
                y2="48"
                stroke="#16a34a"
                strokeWidth="2.2"
                strokeLinecap="round"
                className="flow-pulse"
              />
              <path d="M180 43 L187 48 L180 53" fill="none" stroke="#16a34a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />

              <rect x="108" y="64" width="64" height="22" rx="11" fill="#f6f5f4" stroke="#d4d4d8" strokeWidth="1" />
              <text x="140" y="79" textAnchor="middle" fontSize="9.5" fontWeight="600" fill="#52525b">
                Ingot: $0
              </text>
            </svg>
          </div>
        </article>

        {/* Tile 6: Forward-looking 10x runway without clutter */}
        <article className="tile tile--span3">
          <div className="runway-row">
            <div className="tile-copy">
              <h3 className="tile-title">Every waiting period, eventually.</h3>
              <p className="tile-sub">
                Starting with staked ETH queues today, expanding across any locked balance that makes you wait.
              </p>
            </div>
            <div className="runway-chips">
              <span className="runway-chip">
                <span className="trim">Lido stETH</span>
                <span className="runway-tag trim">Testnet live</span>
              </span>
              <span className="runway-chip">
                <span className="trim">ether.fi eETH</span>
                <span className="runway-tag trim">Testnet live</span>
              </span>
              <span className="runway-chip runway-chip--soon">
                <span className="trim">Credit vaults</span>
                <span className="runway-tag runway-tag--soon trim">Next</span>
              </span>
              <span className="runway-chip runway-chip--soon">
                <span className="trim">Restaking</span>
                <span className="runway-tag runway-tag--soon trim">Next</span>
              </span>
              <span className="runway-chip runway-chip--soon">
                <span className="trim">Tokenized treasuries</span>
                <span className="runway-tag runway-tag--soon trim">Next</span>
              </span>
            </div>
          </div>
        </article>
      </div>
    </section>
  );
}
