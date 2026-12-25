import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { isVsCode, onHostMessage, receive, send } from "./host";
import { useStore } from "./store";
import "./styles.css";
import "./themes.css";

onHostMessage((msg) => useStore.getState().onHost(msg));
window.addEventListener("message", (e: MessageEvent) => receive(e.data));

async function start() {
  if (!isVsCode && import.meta.env.DEV) {
    const { installDevHost } = await import("./devHost");
    installDevHost();
  }
  const root = document.getElementById("root");
  if (root) {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  }
  // Each screen asks for its own data once the state that answers this has arrived.
  send({ type: "ready" });
}

void start();
