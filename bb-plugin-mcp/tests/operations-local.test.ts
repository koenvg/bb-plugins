import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import {
  operationMigration,
  operationSubmissionMigration,
  operationStopMigration,
} from "../operations.js";

let host: ReturnType<typeof createFakePluginHost>;
afterEach(async () => {
  await host?.harness.lifecycle.dispose();
});

const seed = function seed(
  count = 1,
  options: { tool?: string; thread?: string; state?: string; issuer?: string; owner?: string } = {},
) {
  host = createFakePluginHost();
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [
    operationMigration,
    operationSubmissionMigration,
    operationStopMigration,
  ]);
  for (let i = 0; i < count; i += 1) {
    db.prepare(`INSERT INTO operations (id, issuer, owner, tool, key, hash, project, thread, state, created, updated, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      `op-${String(i).padStart(3, "0")}`,
      options.issuer ?? "https://issuer.example.org",
      options.owner ?? "fixture-owner",
      options.tool ?? "bb_start_thread",
      `key-${i}`,
      "input-hash-not-content",
      "proj_a",
      options.thread ?? null,
      options.state ?? "pending",
      100,
      200,
      "old-generation",
    );
  }
};
const cli = function cli(argv: string[]) {
  return Promise.try(() => {
    return host.harness.behavior.runCli(argv);
  });
};
const operations = async function operations(argv: string[] = []) {
  const reply = await cli(["operations", ...argv, "--json"]);
  expect(reply.exitCode).toBe(0);
  return JSON.parse(reply.stdout);
};

it("preserves the displayed field order in compact and pretty operation summaries", async () => {
  seed(1, { state: "failed" });
  await plugin(host.bb);
  const compact = await cli(["operations", "--json"]);
  const pretty = await cli(["operations"]);
  const expected =
    '{"operations":[{"operationId":"op-000","issuer":"https://issuer.example.org",' +
    '"owner":"fixture-owner","tool":"bb_start_thread","operationKey":"key-0",' +
    '"projectId":"proj_a","threadId":null,"state":"failed","code":null,' +
    '"createdAt":100,"updatedAt":200,"resolvedAt":null,"active":false}],"nextCursor":null}';
  expect(compact).toMatchObject({ exitCode: 0, stdout: expected });
  expect(pretty).toMatchObject({
    exitCode: 0,
    stdout: JSON.stringify(JSON.parse(expected), null, 2),
  });
});

it("lists bounded local summaries and inspects one record without BB calls or content copies", async () => {
  seed(51);
  await plugin(host.bb);
  const first = await operations(["--limit", "50"]);
  expect(first.operations).toHaveLength(50);
  expect(first.nextCursor).toBe("op-049");
  expect(first.operations[0]).toEqual({
    active: false,
    code: "PLUGIN_RESTART",
    createdAt: 100,
    issuer: "https://issuer.example.org",
    operationId: "op-000",
    operationKey: "key-0",
    owner: "fixture-owner",
    projectId: "proj_a",
    resolvedAt: null,
    state: "unknown",
    threadId: null,
    tool: "bb_start_thread",
    updatedAt: expect.any(Number),
  });
  const next = await operations(["--cursor", first.nextCursor]);
  expect(next.operations).toHaveLength(1);
  expect(next.nextCursor).toBeNull();
  const one = await operations(["--operation", "op-000"]);
  expect(one.operations).toEqual([first.operations[0]]);
  expect(JSON.stringify(first)).not.toMatch(/input-hash|prompt|message|generation|token|output/u);
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

it("records a verified acceptance locally and retains it across plugin restart without SDK calls", async () => {
  seed();
  await plugin(host.bb);
  const beforeList = await operations();
  const [before] = beforeList.operations;
  const resolved = await cli([
    "resolve-operation",
    "op-000",
    "--outcome",
    "accepted",
    "--project",
    "proj_a",
    "--thread",
    "thr_verified",
    "--verified",
    "--json",
  ]);
  expect(resolved.exitCode).toBe(0);
  const afterList = await operations();
  const [after] = afterList.operations;
  expect(after).toMatchObject({
    ...before,
    code: "OWNER_VERIFIED_ACCEPTED",
    resolvedAt: expect.any(Number),
    state: "accepted",
    threadId: "thr_verified",
    updatedAt: expect.any(Number),
  });
  expect(host.harness.inspection.sdk.calls).toEqual([]);
  host = await host.harness.lifecycle.reload(plugin);
  const result4 = await operations();
  expect(result4.operations[0]).toEqual(after);
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

it.each([
  ["--outcome", "unknown", "--project", "proj_a", "--verified"],
  ["--outcome", "accepted", "--project", "proj_a", "--thread", "thr_verified"],
  ["--outcome", "accepted", "--project", "proj_other", "--thread", "thr_verified", "--verified"],
  ["--outcome", "accepted", "--project", "proj_a", "--verified"],
  ["--outcome", "failed", "--project", "proj_a", "--thread", "thr_unrelated", "--verified"],
  [
    "--outcome",
    "accepted",
    "--project",
    "proj_a",
    "--thread",
    "thr_verified",
    "--delivery",
    "sent",
    "--verified",
  ],
  [
    "--outcome",
    "accepted",
    "--project",
    "proj_a",
    "--thread",
    "thr_verified",
    "--verified",
    "--verified",
  ],
  ["--outcome", "failed", "--project", "proj_a", "--verified", "--approval"],
])("rejects invalid local resolution without changing the record: %j", async (...args) => {
  seed();
  await plugin(host.bb);
  const before = await operations();
  const result5 = await cli(["resolve-operation", "op-000", ...args, "--json"]);
  expect(result5.exitCode).toBe(1);
  expect(await operations()).toEqual(before);
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

it.each(["bb_send_message", "bb_stop_thread"])(
  "requires the existing target and consistent result for %s",
  async (tool) => {
    seed(1, { thread: "thr_original", tool });
    await plugin(host.bb);
    const before = await operations();
    const common = [
      "resolve-operation",
      "op-000",
      "--outcome",
      "accepted",
      "--project",
      "proj_a",
      "--verified",
    ];
    const result = tool === "bb_send_message" ? ["--delivery", "queued"] : [];
    await Array.fromAsync([[], ["--thread", "thr_other"]], async (target) => {
      const result6 = await cli([...common, ...target, ...result]);
      expect(result6.exitCode).toBe(1);
      expect(await operations()).toEqual(before);
    });
    if (tool === "bb_send_message") {
      const result7 = await cli([...common, "--thread", "thr_original"]);
      expect(result7.exitCode).toBe(1);
      expect(await operations()).toEqual(before);
    }
    const result8 = await cli([...common, "--thread", "thr_original", ...result]);
    expect(result8.exitCode).toBe(0);
    const after = await operations();
    const result9 = await cli([...common, "--thread", "thr_original", ...result]);
    expect(result9.stderr).toBe("OPERATION_ALREADY_FINAL");
    expect(await operations()).toEqual(after);
    expect(host.harness.inspection.sdk.calls).toEqual([]);
  },
);

it("records verified failure without inventing a thread or a replay opportunity", async () => {
  seed();
  await plugin(host.bb);
  const result10 = await cli([
    "resolve-operation",
    "op-000",
    "--outcome",
    "failed",
    "--project",
    "proj_a",
    "--verified",
  ]);
  expect(result10.exitCode).toBe(0);
  const result11 = await operations();
  expect(result11.operations[0]).toMatchObject({
    code: "OWNER_VERIFIED_FAILED",
    resolvedAt: expect.any(Number),
    state: "failed",
    threadId: null,
  });
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

it.each([
  ["--limit", "0"],
  ["--limit", "51"],
  ["--limit", "1.5"],
  ["--limit", "1e1"],
  ["--cursor"],
  ["--operation", "missing"],
  ["--operation", "op-000", "--cursor", "op-000"],
  ["--json", "--json"],
  ["--prompt", "secret"],
])("rejects malformed diagnostic input: %j", async (...args) => {
  seed();
  await plugin(host.bb);
  const result12 = await cli(["operations", ...args]);
  expect(result12.exitCode).toBe(1);
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

it("bounds encoded diagnostic output and retains a continuation with long identities", async () => {
  seed(50, { issuer: `https://issuer.example.org/${"界".repeat(1900)}`, owner: "界".repeat(256) });
  await plugin(host.bb);
  await Array.fromAsync([[], ["--json"]], async (flags) => {
    const result = await cli(["operations", ...flags]);
    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(65_536);
    const page = JSON.parse(result.stdout);
    expect(page.operations.length).toBeGreaterThan(0);
    expect(page.operations.length).toBeLessThan(50);
    expect(page.nextCursor).toBe(page.operations.at(-1).operationId);
  });
});

it.each(["accepted", "failed"])("cannot replace an existing final %s outcome", async (state) => {
  seed(1, { state });
  await plugin(host.bb);
  const before = await operations();
  const result = await cli([
    "resolve-operation",
    "op-000",
    "--outcome",
    "failed",
    "--project",
    "proj_a",
    "--verified",
  ]);
  expect(result.stderr).toBe("OPERATION_ALREADY_FINAL");
  expect(await operations()).toEqual(before);
});

it("only one concurrent local resolution can finalize an unresolved record", async () => {
  seed();
  await plugin(host.bb);
  const results = await Promise.all([
    cli([
      "resolve-operation",
      "op-000",
      "--outcome",
      "failed",
      "--project",
      "proj_a",
      "--verified",
    ]),
    cli([
      "resolve-operation",
      "op-000",
      "--outcome",
      "accepted",
      "--project",
      "proj_a",
      "--thread",
      "thr_other",
      "--verified",
    ]),
  ]);
  expect(results.map((r) => r.exitCode)).toEqual([0, 1]);
  expect(results[1].stderr).toBe("OPERATION_ALREADY_FINAL");
  const result13 = await operations();
  expect(result13.operations[0]).toMatchObject({ state: "failed", threadId: null });
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});
