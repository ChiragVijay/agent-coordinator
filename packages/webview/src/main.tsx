import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { isVsCode, onHostMessage, receive, send } from "./host";
import { useStore } from "./store";
import "./styles.css";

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
  send({ type: "ready" });
  const { route } = useStore.getState();
  if (route.threadId) send({ type: "loadEvents", id: route.threadId });
}

void start();
