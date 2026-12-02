import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { parseViewState, viewSchema } from "./subagents-contract.js";

it("validates bounded versioned persisted view state", () => {
  const state = {
    availability: "available",
    kind: "pi-subagents-view",
    omitted: 0,
    reason: "",
    rows: [],
    updatedAt: 1,
    version: 1,
  };
  expect(parseViewState(state)).toEqual(state);
  expect(parseViewState({ ...state, version: 2 })).toBeUndefined();
  expect(parseViewState({ ...state, unknown: "x".repeat(256 * 1024) })).toBeUndefined();
  expect(viewSchema.safeParse({ ...state, omitted: -1 }).success).toBe(false);
});

it("qualifies public state with the owning plugin rather than the provider ID", async () => {
  const { VIEW_KIND, VIEW_EXTENSION_KIND } = await import("./subagents-contract.js");
  const { piProviderDeclaration } = await import("./declaration.js");
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
  const pluginId = manifest.name.replace(/^bb-plugin-/u, "");
  expect(piProviderDeclaration().id).toBe("pi-subagents");
  expect(pluginId).toBe("pi-subagents-provider");
  expect(VIEW_EXTENSION_KIND).toBe(`${pluginId}/${VIEW_KIND}`);
  expect(
    (piProviderDeclaration().extensionKinds ?? missingValue("Expected a non-null value"))[
      VIEW_KIND
    ],
  ).toBeDefined();
});

it("accepts optional capture enrichment and legacy version-1 captures", () => {
  const capture = {
    capturedAt: 10,
    messages: [{ kind: "toolResult", role: "toolResult", text: "failed" }],
    status: "captured",
  };
  const state = {
    availability: "available",
    kind: "pi-subagents-view",
    omitted: 0,
    reason: "",
    rows: [
      {
        capture,
        generation: 1,
        id: "child",
        incomplete: false,
        kind: "subagent",
        label: "worker",
        observedAt: 10,
        runId: "run",
        sessionId: "session",
        source: "foreground",
        state: "complete",
      },
    ],
    updatedAt: 10,
    version: 1,
  };
  expect(parseViewState(state)).toEqual(state);
  const enriched = {
    ...capture,
    messages: [{ ...capture.messages[0], isError: true, name: "bash" }],
    resolvedModel: { capturedAt: 9, model: "child-model", provider: "child-provider" },
  };
  const withCapture = (value: unknown) => ({
    ...state,
    rows: [{ ...state.rows[0], capture: value }],
  });
  expect(parseViewState(withCapture(enriched))?.rows[0].capture).toEqual(enriched);
  for (const resolvedModel of [
    { capturedAt: 9, model: "m", provider: "p".repeat(161) },
    { capturedAt: 9, model: "m".repeat(257), provider: "p" },
    { capturedAt: 9, model: "m", provider: "" },
    { capturedAt: -1, model: "m", provider: "p" },
    { capturedAt: "9", model: "m", provider: "p" },
    { capturedAt: 9, provider: "p" },
  ]) {
    expect(parseViewState(withCapture({ ...enriched, resolvedModel }))).toBeUndefined();
  }
  for (const metadata of [{ name: "n".repeat(161) }, { name: "" }, { isError: "true" }]) {
    expect(
      parseViewState(
        withCapture({ ...capture, messages: [{ ...capture.messages[0], ...metadata }] }),
      ),
    ).toBeUndefined();
  }
  expect(parseViewState({ ...withCapture(enriched), version: 2 })).toBeUndefined();
  expect(
    parseViewState({ ...withCapture(enriched), unknown: "x".repeat(256 * 1024) }),
  ).toBeUndefined();
});
