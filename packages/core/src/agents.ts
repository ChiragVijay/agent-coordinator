import type { AgentId } from "./schema";

/** Agents a thread can be created with. Codex runs from M2; Copilot CLI arrives in M4. */
export const KNOWN_AGENTS: readonly { id: AgentId; label: string; detail: string }[] = [
  { id: "codex", label: "Codex", detail: "codex app-server" },
  { id: "acp:copilot", label: "Copilot CLI", detail: "copilot --acp" },
];

export function agentLabel(agent: AgentId): string {
  return KNOWN_AGENTS.find((a) => a.id === agent)?.label ?? agent.replace(/^acp:/, "");
}
