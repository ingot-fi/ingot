import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { Stage, Bar, Check, Count, Roll, Connector, Icon, Swap, type Act } from "../stageshow";
import "./HeroExitStage.css";

type SceneState = { step: number; sent: boolean };

const START: SceneState = { step: 0, sent: false };
const POSTER: SceneState = { step: 6, sent: true };

const FILLER_ROWS = [
  { w: 72, amount: "42.00 ETH" },
  { w: 54, amount: "18.50 ETH" },
  { w: 64, amount: "65.00 ETH" },
];

const formatEth = (v: number) => `${v.toFixed(2)} ETH`;

const script = async (a: Act<SceneState>) => {
  await a.wait(180);
  a.put({ step: 1 });
  await a.wait(480);
  a.put({ step: 2 });
  await a.wait(820);
  a.put({ step: 3 });
  await a.wait(760);
  a.put({ step: 4 });
  await a.wait(640);
  a.put({ step: 5 });
  await a.wait(780);
  a.put({ sent: true });
  await a.wait(280);
  a.put({ step: 6 });
};

export function HeroExitStage({ onReplayHaptic }: { onReplayHaptic?: () => void }) {
  const [runKey, setRunKey] = useState(0);

  return (
    <div className="hero-stage-wrap ingot-stage">
      <div className="hero-stage-inner">
        <Stage<SceneState>
          key={runKey}
          width={900}
          height={456}
          compact={{ below: 640, width: 358, height: 604 }}
          initial={START}
          poster={POSTER}
          play="once"
          theme="glass"
          script={script}
          className="hx"
          aria-label="Animated preview of exiting 100 staked ETH for 99.73 ETH instantly in one click."
        >
          {(s, rect, layout) => {
            const compact = layout === "compact";
            const row = rect("row-0");
            const card = rect("instant");
            return (
              <>
                <div className="hx-band" aria-hidden="true" />

                <section
                  className="hx-balance"
                  data-in={s.step >= 1 || undefined}
                  data-aside={s.step >= 3 || undefined}
                >
                  <div className="hx-top-meta">
                    <span className="hx-muted">{s.sent ? "Settled balance" : "Queued balance"}</span>
                    <div className="hx-lights" aria-hidden="true">
                      <span className="hx-dot" />
                      <span className="hx-dot" />
                      <span className="hx-dot" />
                    </div>
                  </div>

                  <Count
                    className="hx-total"
                    value={s.step >= 1 ? (s.sent ? 99.73 : 100) : 0}
                    duration={s.sent ? 550 : 850}
                    format={formatEth}
                  />
                  <div className="hx-sub-line">
                    {s.sent ? "Paid to your wallet · 12 sec" : "1 withdrawal waiting 9 days"}
                  </div>

                  <div className="hx-head">
                    <span className="hx-strong">Withdrawals</span>
                    <Bar w={46} h={5} tone={2} />
                  </div>

                  <div
                    className="hx-row hx-row--focus"
                    data-target="row-0"
                    data-in={s.step >= 2 || undefined}
                  >
                    <span className="hx-token hx-token--lido" aria-hidden="true">
                      st
                    </span>
                    <div className="hx-row-text">
                      <span className="hx-row-title">Lido stETH</span>
                      <span className="hx-row-sub">
                        {s.sent ? "Settled in 12 sec" : "9 days left"}
                      </span>
                    </div>
                    <span className="hx-amount">100.00 ETH</span>
                    <span className="hx-pill" data-pending={!s.sent || undefined}>
                      <Roll variant="fade">{s.sent ? "Paid" : "Waiting"}</Roll>
                    </span>
                  </div>

                  {FILLER_ROWS.map((r, i) => (
                    <div
                      key={i}
                      className="hx-row hx-row--filler"
                      data-in={s.step >= 2 || undefined}
                      style={{ transitionDelay: s.step >= 2 ? `${(i + 1) * 85}ms` : "0ms" }}
                    >
                      <span className="hx-token" aria-hidden="true" />
                      <Bar w={r.w} h={6} tone={3} />
                      <Bar w={48} h={5} tone={2} />
                      <span className="hx-pill">Paid</span>
                    </div>
                  ))}
                </section>

                <section
                  className="hx-instant"
                  data-target="instant"
                  data-in={s.step >= 3 || undefined}
                >
                  <div className="hx-instant__head" style={{ ["--i" as string]: 0 }}>
                    <div className="hx-instant__title">
                      <span className="hx-instant__mark" aria-hidden="true">
                        <Icon name="bolt" size={15} filled />
                      </span>
                      <span className="hx-strong">Instant exit</span>
                    </div>
                    <span className="hx-keep-badge">Keep 99.7%</span>
                  </div>

                  <div className="hx-instant__amount" style={{ ["--i" as string]: 1 }}>
                    99.73 ETH
                  </div>
                  <div className="hx-instant__sub" style={{ ["--i" as string]: 1 }}>
                    Locked price before you sign
                  </div>

                  <div className="hx-fields" style={{ ["--i" as string]: 2 }}>
                    <div className="hx-field">
                      <span className="hx-muted">Sent to</span>
                      <span className="hx-field-val">Your wallet</span>
                    </div>
                    <div className="hx-field">
                      <span className="hx-muted">Arrival</span>
                      <span className="hx-field-val">~12 seconds</span>
                    </div>
                    <div className="hx-field">
                      <span className="hx-muted">Ingot fee</span>
                      <span className="hx-field-val">0.02%</span>
                    </div>
                  </div>

                  <div
                    className="hx-button"
                    style={{ ["--i" as string]: 3 }}
                    data-sent={s.sent || undefined}
                  >
                    <span className="hx-state" data-on={s.step < 5 || undefined}>
                      Exit now
                    </span>
                    <span className="hx-state" data-on={s.step >= 5 || undefined}>
                      <Check on={s.sent} pending={!s.sent} size={15} />
                      <Swap id={s.sent ? "paid" : "settling"}>
                        {s.sent ? "Paid" : "Settling"}
                      </Swap>
                    </span>
                  </div>
                </section>

                {row.width > 0 && card.width > 0 && (
                  <Connector
                    show={s.step >= 4}
                    from={
                      compact
                        ? { x: row.x + row.width / 2, y: row.y + row.height + 4 }
                        : { x: row.x + row.width + 6, y: row.y + row.height / 2 }
                    }
                    to={
                      compact
                        ? { x: card.x + card.width / 2, y: card.y - 4 }
                        : { x: card.x - 6, y: card.y + 42 }
                    }
                  />
                )}

                <div className="hx-toast" data-in={s.step >= 6 || undefined}>
                  <span className="hx-toast-dot" aria-hidden="true" />
                  <span>99.73 ETH received · Zero custody</span>
                </div>
              </>
            );
          }}
        </Stage>

        <button
          type="button"
          className="hero-replay"
          onClick={() => {
            onReplayHaptic?.();
            setRunKey((k) => k + 1);
          }}
          aria-label="Replay exit animation"
        >
          <RotateCcw size={12} strokeWidth={2.2} aria-hidden="true" />
          <span className="trim">Replay</span>
        </button>
      </div>
    </div>
  );
}
