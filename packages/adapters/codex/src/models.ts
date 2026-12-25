import type { ModelCatalog } from "@agent-coordinator/core";
import type { JsonRpcConnection } from "./rpc";

/** Choosing a model is an extra: an answer that takes longer than this holds up the work. */
const TIMEOUT = 5_000;

interface CodexModel {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  defaultReasoningEffort: string | null;
}

/** The models Codex offers, and what its own settings say to use in `cwd`. Null when it cannot say. */
export async function readModels(rpc: JsonRpcConnection, cwd: string): Promise<ModelCatalog | null> {
  try {
    const [list, { config }] = await Promise.all([
      rpc.request<{ data: CodexModel[] }>("model/list", { limit: 100 }, TIMEOUT),
      rpc.request<{ config: { model?: string | null; model_reasoning_effort?: string | null } }>("config/read", { cwd, includeLayers: false }, TIMEOUT),
    ]);
    return {
      models: list.data.map((m) => ({
        id: m.model,
        name: m.displayName,
        description: m.description,
        efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
        defaultEffort: m.defaultReasoningEffort,
      })),
      default: {
        model: config.model ?? list.data.find((m) => m.isDefault)?.model ?? null,
        effort: config.model_reasoning_effort ?? null,
      },
    };
  } catch {
    return null;
  }
}
