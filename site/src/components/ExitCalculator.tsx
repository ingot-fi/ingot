import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Roll } from "../stageshow";
import { SEPOLIA_APP_URL, computeExitQuote, deriveEthMakerApr } from "../lib/relay";

const PRESETS = [10, 100, 500, 1000] as const;

interface ExitCalculatorProps {
  ethUsd: number | null;
  aaveWethAprPct: number | null;
  onHaptic: () => void;
}

function formatEth(val: number): string {
  if (val >= 1000) return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
}

function formatUsd(eth: number, ethUsd: number | null): string | null {
  if (ethUsd === null || !Number.isFinite(ethUsd) || ethUsd <= 0) return null;
  const total = eth * ethUsd;
  return `$${total.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

export function ExitCalculator({ ethUsd, aaveWethAprPct, onHaptic }: ExitCalculatorProps) {
  const [amountText, setAmountText] = useState("100");
  const [waitDays, setWaitDays] = useState(4);
  const [ratePreset, setRatePreset] = useState<"aave" | "5" | "10">("aave");
  const [mode, setMode] = useState<"instant" | "wait">("instant");

  const aaveLinkedApr = useMemo(() => deriveEthMakerApr(aaveWethAprPct), [aaveWethAprPct]);
  const activeAprPct = ratePreset === "aave" ? aaveLinkedApr : Number(ratePreset);

  const faceEth = useMemo(() => {
    const cleaned = amountText.replace(/,/g, "").trim();
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 20_000) : 0;
  }, [amountText]);

  const quote = useMemo(
    () => computeExitQuote(faceEth, waitDays, activeAprPct),
    [faceEth, waitDays, activeAprPct],
  );
  const isInstant = mode === "instant";
  const displayEth = isInstant ? quote.sellerEth : quote.faceEth;
  const usdText = formatUsd(displayEth, ethUsd);
  const savedDaysText = waitDays === 1 ? "1 day" : `${waitDays} days`;

  // Magnify tiny cost sliver slightly so <1% fee remains visibly readable while staying grounded.
  const visualCostWidth = isInstant && faceEth > 0 ? Math.min(18, Math.max(2.2, quote.totalCostPct * 14)) : 0;
  const visualKeepWidth = 100 - visualCostWidth;

  return (
    <section className="section wrap" id="calculator" aria-labelledby="calc-h">
      <div className="section-head section-head--center">
        <h2 className="section-h2" id="calc-h">
          See what you keep.
        </h2>
        <p className="section-sub">
          Pick an amount and how long you would otherwise wait. Every quote is locked before you click sign.
        </p>
      </div>

      <div className="calc-field ingot-stage">
        <div className="calc-grid">
          <div className="glass-card">
            <div className="field-group">
              <span className="field-top">
                <label htmlFor="calc-amount">Withdrawal amount</label>
                <span className="field-val num">
                  {ethUsd !== null && faceEth > 0 ? formatUsd(faceEth, ethUsd) : "Up to 1,000 per request"}
                </span>
              </span>
              <div className="amount-box">
                <input
                  id="calc-amount"
                  className="amount-input num"
                  type="text"
                  inputMode="decimal"
                  value={amountText}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (/^[0-9.,]*$/.test(next)) setAmountText(next);
                  }}
                  aria-describedby="calc-presets-label"
                  autoComplete="off"
                />
                <span className="token-chip">
                  <span className="proto-dot proto-dot--lido" aria-hidden="true" />
                  <span className="trim">stETH</span>
                </span>
              </div>
              <span id="calc-presets-label" className="sr-only">
                Quick ETH amounts
              </span>
              <div className="preset-row" role="group" aria-labelledby="calc-presets-label">
                {PRESETS.map((p) => {
                  const active = faceEth === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      className="preset-pill num"
                      aria-pressed={active}
                      onClick={() => {
                        onHaptic();
                        setAmountText(String(p));
                      }}
                    >
                      <span className="trim">{p.toLocaleString("en-US")} ETH</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="field-group">
              <div className="field-top">
                <label htmlFor="calc-days">Time left in line</label>
                <span className="field-val num">{savedDaysText}</span>
              </div>
              <input
                id="calc-days"
                className="slider"
                type="range"
                min={1}
                max={14}
                step={1}
                value={waitDays}
                onChange={(e) => setWaitDays(Number(e.target.value))}
              />
              <div className="slider-ticks num" aria-hidden="true">
                <span>1 day</span>
                <span>5 days</span>
                <span>9 days</span>
                <span>14 days</span>
              </div>
            </div>

            <div className="field-group">
              <div className="field-top">
                <span id="calc-rate-label">Maker financing rate (annualized)</span>
                <span className="field-val num">{activeAprPct.toFixed(2)}% APR</span>
              </div>
              <div className="preset-row" role="group" aria-labelledby="calc-rate-label">
                <button
                  type="button"
                  className="preset-pill num"
                  aria-pressed={ratePreset === "aave"}
                  onClick={() => {
                    onHaptic();
                    setRatePreset("aave");
                  }}
                >
                  <span className="trim">
                    {aaveWethAprPct !== null
                      ? `Aave + 2% (${aaveLinkedApr.toFixed(2)}%)`
                      : `Aave + 2% (${aaveLinkedApr.toFixed(1)}%)`}
                  </span>
                </button>
                <button
                  type="button"
                  className="preset-pill num"
                  aria-pressed={ratePreset === "5"}
                  onClick={() => {
                    onHaptic();
                    setRatePreset("5");
                  }}
                >
                  <span className="trim">5.0% APR</span>
                </button>
                <button
                  type="button"
                  className="preset-pill num"
                  aria-pressed={ratePreset === "10"}
                  onClick={() => {
                    onHaptic();
                    setRatePreset("10");
                  }}
                >
                  <span className="trim">10.0% APR</span>
                </button>
              </div>
            </div>

            <div className="field-group">
              <span className="field-top" id="calc-speed-label">
                How you want to exit
              </span>
              <div className="seg" role="radiogroup" aria-labelledby="calc-speed-label">
                <button
                  type="button"
                  role="radio"
                  className="seg-btn"
                  aria-checked={isInstant}
                  onClick={() => {
                    onHaptic();
                    setMode("instant");
                  }}
                >
                  <span className="trim">Get paid now</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  className="seg-btn"
                  aria-checked={!isInstant}
                  onClick={() => {
                    onHaptic();
                    setMode("wait");
                  }}
                >
                  <span className="trim">Wait {savedDaysText}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="glass-card glass-card--raised" aria-live="polite">
            <div>
              <div className="payout-kicker">
                <span>{isInstant ? "You receive right now" : `You receive in ${savedDaysText}`}</span>
                <span className={`status-pill ${isInstant ? "status-pill--green" : "status-pill--amber"}`}>
                  <span className="trim">{isInstant ? "~12 seconds" : `${savedDaysText} wait`}</span>
                </span>
              </div>

              <div className="payout-big num">
                <Roll>{`${formatEth(displayEth)} ${isInstant ? "WETH" : "ETH"}`}</Roll>
              </div>
              <div className="payout-sub num">
                {usdText
                  ? `About ${usdText} today · ${isInstant ? `Keep ${quote.keptPct.toFixed(2)}%` : "100% after waiting"}`
                  : isInstant
                    ? `Keep ${quote.keptPct.toFixed(2)}% of your withdrawal`
                    : "100% once the queue clears"}
              </div>
            </div>

            <div className="sliver">
              <div className="sliver-track" aria-hidden="true">
                <div className="sliver-keep" style={{ width: `${visualKeepWidth}%` }} />
                {visualCostWidth > 0 && (
                  <div className="sliver-cost" style={{ width: `${visualCostWidth}%` }} />
                )}
              </div>
              <div className="sliver-labels num">
                <span>{isInstant ? `You keep ${quote.keptPct.toFixed(2)}%` : "You keep 100.00%"}</span>
                <span>{isInstant ? `Total cost ${quote.totalCostPct.toFixed(2)}%` : "0.00% fee"}</span>
              </div>
            </div>

            <dl className="breakdown num">
              <div className="breakdown-row">
                <dt>Starting amount</dt>
                <dd>{formatEth(quote.faceEth)} stETH</dd>
              </div>
              <div className="breakdown-row">
                <dt>Early-exit discount ({activeAprPct.toFixed(2)}% APR)</dt>
                <dd>{isInstant ? `-${formatEth(quote.discountEth)} WETH (${quote.discountPct.toFixed(2)}%)` : "0.00 ETH"}</dd>
              </div>
              <div className="breakdown-row">
                <dt>Ingot fee</dt>
                <dd>{isInstant ? `-${formatEth(quote.feeEth)} WETH (0.02%)` : "0.00 ETH"}</dd>
              </div>
            </dl>

            <a
              className="btn btn--primary"
              href={SEPOLIA_APP_URL}
              onClick={onHaptic}
            >
              <span className="trim">Try live quote on Sepolia</span>
              <ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
