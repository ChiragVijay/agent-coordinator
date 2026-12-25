import { describe, expect, it } from "vitest";
import { layered, type ModelCatalog, NO_CHOICE, resolveModel } from "../src/index";

const info = (id: string, efforts: string[], defaultEffort: string) => ({ id, name: id, description: "", efforts, defaultEffort });
const catalog: ModelCatalog = {
  models: [info("large", ["low", "medium", "high"], "low"), info("small", ["low", "medium"], "medium")],
  default: { model: "large", effort: "high" },
};
const resolve = (model: string | null, effort: string | null, from = catalog) => Object.values(resolveModel(from, { model, effort }));

describe("resolveModel", () => {
  it("uses the agent's own settings until something is picked", () => {
    expect(resolve(null, null)).toEqual(["large", "high"]);
    expect(resolve(null, "medium")).toEqual(["large", "medium"]);
  });

  it("gives another model its own reasoning, and never one it does not offer", () => {
    expect(resolve("small", null)).toEqual(["small", "medium"]);
    expect(resolve("small", "low")).toEqual(["small", "low"]);
    expect(resolve("small", "high")).toEqual(["small", "medium"]);
  });

  it("leaves a model alone that is not in the list", () => {
    expect(resolve("mine", "max")).toEqual(["mine", "max"]);
    expect(resolve(null, null, { ...catalog, default: { model: "mine", effort: null } })).toEqual(["mine", null]);
  });
});

it("lays a thread's choice over the settings", () => {
  const settings = { model: "small", effort: "low" };
  expect(layered(settings, null)).toEqual(settings);
  expect(layered(settings, NO_CHOICE)).toEqual(settings);
  expect(layered(settings, { model: null, effort: "medium" })).toEqual({ model: "small", effort: "medium" });
  expect(layered(settings, { model: "large", effort: null })).toEqual({ model: "large", effort: null });
});
