import { PRODUCT_NAME } from "@agent-coordinator/core";

const PLANNED = [
  "Project memory that every agent can read",
  "Named threads, each running your own coding agent in its own git worktree",
  "A coordinator that summarizes threads and routes new asks",
  "Works with Codex and Copilot CLI, plus an MCP bridge for other agents",
];

export function App() {
  return (
    <main className="home">
      <h1>{PRODUCT_NAME}</h1>
      <p className="badge">Coming soon</p>
      <p>A project coordinator for the coding agents you already use. Nothing to set up yet: this early build only reserves the name.</p>
      <h2>What's planned</h2>
      <ul>
        {PLANNED.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </main>
  );
}
