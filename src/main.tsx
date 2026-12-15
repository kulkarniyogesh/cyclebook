import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./globals.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode><App /></StrictMode>,
);

// The worker is what makes Cyclebook openable at a meeting point with no signal.
// It is registered after first paint so it never competes with the first render,
// and it is skipped on a dev server where a cached shell would hide live edits.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* Install still works without the worker; the app just needs a connection. */
    });
  });
}
