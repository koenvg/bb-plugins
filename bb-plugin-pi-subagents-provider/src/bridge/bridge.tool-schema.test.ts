import { fail as missingValue } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path2 from "node:path";
import type { JsonValue } from "@get-bb/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = path2;

let harness: FakePiBridgeHarness;
let dumpPath: string;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-tool-schema-",
  });
  dumpPath = join(harness.workspaceDir, "tools.ndjson");
  vi.stubEnv("FAKE_PI_TOOLS_DUMP", dumpPath);
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

it("carries descriptions, unions, constants, integers, and closed objects into the registered tool", async () => {
  await harness.request(1, "thread/start", {
    cwd: harness.workspaceDir,
    dynamicTools: [
      {
        description: "A richly typed bb tool.",
        inputSchema: {
          additionalProperties: false,
          description: "The call.",
          properties: Object.fromEntries<JsonValue>([
            ["mode", { description: "How fast.", enum: ["fast", "slow"], type: "string" }],
            ["count", { description: "How many.", minimum: 1, type: "integer" }],
            ["label", { description: "An optional label.", type: ["string", "null"] }],
            ["kind", { const: "file", description: "Always file." }],
            [
              "target",
              {
                anyOf: [
                  {
                    properties: { path: { type: "string" } },
                    required: ["path"],
                    type: "object",
                  },
                  {
                    properties: { id: { type: "string" } },
                    required: ["id"],
                    type: "object",
                  },
                ],
                description: "A path or an id.",
              },
            ],
          ]),
          required: ["mode", "count"],
          type: "object",
        },
        name: "bb_rich",
      },
    ],
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    threadId: "thr_schema",
  });
  expect(existsSync(dumpPath)).toBe(true);
  const registered = readFileSync(dumpPath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          name: string;
          description: string;
          parameters: Record<string, unknown>;
        },
    );
  const tool = registered.find((entry) => entry.name === "bb_rich");
  expect(tool).toBeDefined();
  expect((tool ?? missingValue("Expected tool")).description).toBe("A richly typed bb tool.");
  const parameters = (tool ?? missingValue("Expected tool")).parameters as {
    description?: string;
    additionalProperties?: boolean;
    required?: string[];
    properties: Record<string, Record<string, unknown>>;
  };
  expect(parameters.description).toBe("The call.");
  expect(parameters.additionalProperties).toBe(false);
  expect(parameters.required).toEqual(["mode", "count"]);
  expect(parameters.properties.mode).toMatchObject({
    anyOf: [{ const: "fast" }, { const: "slow" }],
    description: "How fast.",
  });
  expect(parameters.properties.count).toMatchObject({
    description: "How many.",
    type: "integer",
  });
  expect(parameters.properties.label).toMatchObject({
    anyOf: [{ type: "string" }, { type: "null" }],
    description: "An optional label.",
  });
  expect(parameters.properties.target).toMatchObject({
    anyOf: [
      {
        properties: { path: { type: "string" } },
        required: ["path"],
        type: "object",
      },
      {
        properties: { id: { type: "string" } },
        required: ["id"],
        type: "object",
      },
    ],
    description: "A path or an id.",
  });
  expect(parameters.properties.kind).toMatchObject({
    const: "file",
    description: "Always file.",
  });
}, 30_000);
