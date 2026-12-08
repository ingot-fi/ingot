import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./stageshow/stage.css";
import "./styles/tokens.css";
import "./styles/home.css";
import { App } from "./App";

const DevAgentation = import.meta.env.DEV
  ? lazy(() =>
      import("agentation").then((m) => ({
        default: m.Agentation,
      })),
    )
  : null;

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
      {DevAgentation && (
        <Suspense fallback={null}>
          <DevAgentation />
        </Suspense>
      )}
    </StrictMode>,
  );
}
