import { z } from "zod";

/** What the user picked. Null leaves it to the default. */
export const ModelChoice = z.object({ model: z.string().min(1).nullable(), effort: z.string().min(1).nullable() });
export type ModelChoice = z.infer<typeof ModelChoice>;

export const NO_CHOICE: ModelChoice = { model: null, effort: null };

/** The models an agent offers here, and what it uses when nobody chooses. */
export const ModelCatalog = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      /** How hard it can think, from least to most. */
      efforts: z.array(z.string()),
      defaultEffort: z.string().nullable(),
    }),
  ),
  /** From the agent's own settings, else its own pick. The model may be one that is not listed. */
  default: ModelChoice,
});
export type ModelCatalog = z.infer<typeof ModelCatalog>;

/** `choice` on top of the default under it. Another model does not take over the default's reasoning. */
export function layered(under: ModelChoice, choice: ModelChoice | null): ModelChoice {
  return { model: choice?.model ?? under.model, effort: choice?.effort ?? (choice?.model ? null : under.effort) };
}

/** The model and reasoning a choice comes down to. Reasoning the model does not offer becomes the model's own default. */
export function resolveModel(catalog: ModelCatalog, choice: ModelChoice): ModelChoice {
  const { model, effort } = layered(catalog.default, choice);
  const info = catalog.models.find((m) => m.id === model);
  if (!info || (effort && info.efforts.includes(effort))) return { model, effort };
  return { model, effort: info.defaultEffort };
}

export function effortLabel(effort: string): string {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
