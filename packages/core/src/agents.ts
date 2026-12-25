import type { AgentId } from "./schema";

/** Agents a thread can be created with. */
export const KNOWN_AGENTS: readonly { id: AgentId; label: string; detail: string }[] = [
  { id: "codex", label: "Codex", detail: "codex app-server" },
];

export function agentLabel(agent: AgentId): string {
  return KNOWN_AGENTS.find((a) => a.id === agent)?.label ?? agent.replace(/^acp:/, "");
}
