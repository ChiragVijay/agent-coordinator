/**
 * Shared, editor-agnostic code for Agent Coordinator. This entry point is browser-safe and is
 * imported by the webview; Node-only code (files, git) lives in `@agent-coordinator/core/node`.
 */
export const PRODUCT_NAME = "Agent Coordinator";

export * from "./schema";
export * from "./models";
export * from "./chat";
export * from "./reduce";
export * from "./queue";
export * from "./limits";
export * from "./usage";
export * from "./needs";
export * from "./memory";
export * from "./protocol";
export * from "./agents";
export * from "./ids";
export * from "./diff";
