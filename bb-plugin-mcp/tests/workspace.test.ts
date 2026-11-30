import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture, loopbackFetch } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const input = {
  operationKey: "workspace",
  projectId: "proj_a",
  prompt: "Workspace fixture",
  title: "Fixture",
};
const defaults = {
  model: "fixture-model",
  permissionMode: "accept-edits" as const,
  providerId: "fixture",
  reasoningLevel: "medium" as const,
  serviceTier: "default",
};
type Config = Awaited<ReturnType<NonNullable<typeof f>["host"]["bb"]["sdk"]["system"]["config"]>>;
const config = (primaryHostId: unknown) =>
  ({ primaryHostId, privateValue: "config-secret" }) as unknown as Config;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function setup(limits: Parameters<typeof fixture>[1] = {}) {
  f = await fixture({}, { limits: { responseWaitMs: 40, sdkDeadlineMs: 1000 }, ...limits });
  f.change({ controlEnabled: true });
  const readDefaults = vi.fn<typeof f.host.bb.sdk.projects.defaultExecutionOptions>(
    async () => defaults,
  );
  const readConfig = vi.fn<typeof f.host.bb.sdk.system.config>(async () => config("host_primary"));
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(async () =>
    makeThreadResponse({ id: "thr_workspace", projectId: "proj_a" }),
  );
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
  f.host.harness.sdk.stub("system.config", readConfig);
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("threads.get", async () =>
    makeThreadResponse({ id: "thr_workspace", projectId: "proj_a" }),
  );
  return { readConfig, readDefaults, spawn, token: await f.token({ scope: "bb.read bb.control" }) };
}
async function call(token: string, changes: object = {}) {
  return (
    await (
      await f.rpc(
        "tools/call",
        { arguments: { ...input, ...changes }, name: "bb_start_thread" },
        token,
      )
    ).json()
  ).result;
}
async function poll(operationId: string) {
  return (
    await (
      await f.rpc("tools/call", { arguments: { operationId }, name: "bb_get_operation" })
    ).json()
  ).result;
}
const modes = [undefined, "project-folder", "worktree"] as const;
it.each(modes)("submits the exact %s environment and all execution defaults", async (workspace) => {
  const { readDefaults, readConfig, spawn, token } = await setup();
  const result = await call(token, workspace ? { workspace } : {});
  expect(result.structuredContent).toMatchObject({
    code: null,
    state: "accepted",
    threadId: "thr_workspace",
  });
  expect(spawn.mock.calls).toEqual([
    [
      {
        environment:
          workspace === undefined
            ? { type: "project-default" }
            : workspace === "project-folder"
              ? {
                  hostId: "host_primary",
                  type: "host",
                  workspace: { path: null, type: "unmanaged" },
                }
              : {
                  hostId: "host_primary",
                  type: "host",
                  workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" },
                },
        model: "fixture-model",
        origin: "plugin",
        originPluginId: "test-plugin",
        permissionMode: "accept-edits",
        pluginMetadata: { operationId: result.structuredContent.operationId },
        projectId: "proj_a",
        prompt: "Workspace fixture",
        providerId: "fixture",
        reasoningLevel: "medium",
        serviceTier: "default",
        title: "Fixture",
        visibility: "visible",
      },
    ],
  ]);
  expect(readDefaults.mock.calls).toEqual([
    [{ projectId: "proj_a", signal: expect.any(AbortSignal) }],
  ]);
  expect(readConfig.mock.calls).toEqual(workspace ? [[{ signal: expect.any(AbortSignal) }]] : []);
  const hashes = {
    omitted: "230f795890dbd1d1ef265933456dd5392822a535e790a434015653a3619fa653",
    "project-folder": "8c7e426d8f931c529e85a06119d76f6f189316200aca1631326145a04405579f",
    worktree: "93c3f25d86c8dc3b6e3dff076d5feb33d1eabcc7b962454351a54d822a93d0df",
  };
  expect(
    f.host.bb.storage
      .database()
      .prepare("SELECT hash FROM operations WHERE id = ?")
      .get(result.structuredContent.operationId),
  ).toEqual({ hash: hashes[workspace ?? "omitted"] });
  if (workspace === undefined) {
    for (const explicit of ["project-folder", "worktree"]) {
      expect((await call(token, { workspace: explicit })).content).toEqual([
        { text: "OPERATION_CONFLICT", type: "text" },
      ]);
    }
  }
  readConfig.mockRejectedValue(new Error("changed primary config"));
  readDefaults.mockRejectedValue(new Error("changed execution config"));
  expect((await call(token, workspace ? { workspace } : {})).structuredContent).toEqual(
    result.structuredContent,
  );
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(readConfig).toHaveBeenCalledTimes(workspace ? 1 : 0);
});

it.each([
  { workspace: null },
  { workspace: "project-default" },
  { workspace: "folder" },
  { workspace: "reuse" },
  { workspace: {} },
  { workspace: { path: "/tmp/private", type: "unmanaged" } },
  { workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" } },
  { hostId: "host_other", workspace: "worktree" },
  { path: "/tmp/private", workspace: "worktree" },
  { branch: "main", workspace: "worktree" },
  { reuse: "env_other", workspace: "worktree" },
  { permissionMode: "full", workspace: "worktree" },
  { environment: { type: "project-default" }, workspace: "worktree" },
  { environmentProviderId: "git-worktree", workspace: "worktree" },
  { model: "other", workspace: "worktree" },
  { reasoningLevel: "high", workspace: "worktree" },
  { serviceTier: "priority", workspace: "worktree" },
])("rejects unsupported selection %j before any BB read", async (changes) => {
  const { readDefaults, readConfig, spawn, token } = await setup();
  const result = await call(token, changes);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Input validation error");
  expect(readDefaults.mock.calls).toEqual([]);
  expect(readConfig.mock.calls).toEqual([]);
  expect(spawn.mock.calls).toEqual([]);
});

it.each(["project-folder", "worktree"] as const)(
  "denies Personal and read-only callers before %s config resolution",
  async (workspace) => {
    const { readDefaults, readConfig, spawn, token } = await setup();
    for (const [credential, changes] of [
      [token, { projectId: "proj_personal", workspace }],
      [await f.token(), { workspace }],
    ] as const) {
      expect((await call(credential, changes)).content).toEqual([
        { text: "OPERATION_UNAVAILABLE", type: "text" },
      ]);
    }
    expect(readDefaults.mock.calls).toEqual([]);
    expect(readConfig.mock.calls).toEqual([]);
    expect(spawn.mock.calls).toEqual([]);
  },
);

it.each(["project-folder", "worktree"] as const)(
  "claims %s intent once concurrently and rejects changed or omitted placement",
  async (workspace) => {
    const { readConfig, spawn, token } = await setup();
    const ready = deferred<Config>();
    readConfig.mockImplementation(() => ready.promise);
    const results = await Promise.all(Array.from({ length: 4 }, () => call(token, { workspace })));
    expect(results.map((r) => r.structuredContent.state)).toEqual([
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    expect(new Set(results.map((r) => r.structuredContent.operationId)).size).toBe(1);
    expect(readConfig).toHaveBeenCalledTimes(1);
    for (const changes of [
      {},
      { workspace: workspace === "worktree" ? "project-folder" : "worktree" },
    ]) {
      expect((await call(token, changes)).content).toEqual([
        { text: "OPERATION_CONFLICT", type: "text" },
      ]);
    }
    ready.resolve(config("host_primary"));
    await expect
      .poll(
        async () => (await poll(results[0].structuredContent.operationId)).structuredContent.state,
      )
      .toBe("accepted");
    const reordered = {
      operationKey: "workspace",
      projectId: "proj_a",
      prompt: "Workspace fixture",
      title: "Fixture",
      workspace,
    };
    const reply = await (
      await f.rpc("tools/call", { arguments: reordered, name: "bb_start_thread" }, token)
    ).json();
    expect(reply.result.structuredContent.state).toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(1);
    await f.restart();
    f.host.harness.sdk.stub("threads.get", async () =>
      makeThreadResponse({ id: "thr_workspace", projectId: "proj_a" }),
    );
    expect((await call(token, { workspace })).structuredContent.state).toBe("accepted");
    expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["threads.get"]);
  },
);

it.each([null, undefined, "", "  ", 42, {}, "x".repeat(201), "reject"])(
  "fails invalid primary host %j before dispatch without config leakage",
  async (host) => {
    const { readConfig, spawn, token } = await setup();
    readConfig.mockImplementation(async () => {
      if (host === "reject") {
        throw new Error("config-secret");
      }
      return config(host);
    });
    const result = await call(token, { workspace: "worktree" });
    expect(result.structuredContent).toMatchObject({
      code: "START_NOT_DISPATCHED",
      state: "failed",
      threadId: null,
    });
    expect(JSON.stringify([result, f.logs])).not.toContain("config-secret");
    expect((await call(token, { workspace: "worktree" })).structuredContent).toEqual(
      result.structuredContent,
    );
    expect(readConfig).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls).toEqual([]);
  },
);

it("fails a missing system config before dispatch", async () => {
  const { readConfig, spawn, token } = await setup();
  readConfig.mockResolvedValue(null as unknown as Config);
  const result = await call(token, { workspace: "project-folder" });
  expect(result.structuredContent).toMatchObject({
    code: "START_NOT_DISPATCHED",
    state: "failed",
    threadId: null,
  });
  expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([
    "projects.defaultExecutionOptions",
    "system.config",
  ]);
  expect(spawn.mock.calls).toEqual([]);
});

it.each([
  { controlEnabled: false },
  { owner: "other" },
  { accessPermission: "read-control" as const, authMode: "cloudflare-access" as const },
  { remoteEnabled: false },
])("rechecks live access after delayed config %j", async (change) => {
  const { readConfig, spawn, token } = await setup();
  const ready = deferred<Config>();
  readConfig.mockImplementation(() => ready.promise);
  const pending = await call(token, { workspace: "project-folder" });
  expect(pending.structuredContent.state).toBe("pending");
  f.change(change);
  ready.resolve(config("host_primary"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  f.change({ authMode: "bearer-jwt", controlEnabled: true, owner: "owner-1", remoteEnabled: true });
  expect((await call(token, { workspace: "project-folder" })).structuredContent).toMatchObject({
    code: "START_NOT_DISPATCHED",
    state: "failed",
  });
  expect(spawn.mock.calls).toEqual([]);
});

it("rechecks identity expiry after delayed config", async () => {
  const { readConfig, spawn } = await setup({
    limits: { responseWaitMs: 40, sdkDeadlineMs: 3000 },
  });
  const ready = deferred<Config>();
  readConfig.mockImplementation(() => ready.promise);
  const token = await f.token({
    exp: Math.floor(Date.now() / 1000) + 1,
    scope: "bb.read bb.control",
  });
  const pending = await call(token, { workspace: "worktree" });
  expect(pending.structuredContent.state).toBe("pending");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  ready.resolve(config("host_primary"));
  await expect
    .poll(async () => (await poll(pending.structuredContent.operationId)).structuredContent.state)
    .toBe("failed");
  expect(spawn.mock.calls).toEqual([]);
});

it.each([false, true])("late config cannot dispatch after restart, crash=%s", async (crash) => {
  const { readConfig, spawn, token } = await setup();
  const ready = deferred<Config>();
  readConfig.mockImplementation(() => ready.promise);
  const pending = await call(token, { workspace: "worktree" });
  expect(pending.structuredContent.state).toBe("pending");
  await f.restart(crash);
  ready.resolve(config("host_primary"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await call(token, { workspace: "worktree" })).structuredContent).toMatchObject({
    code: crash ? "PLUGIN_RESTART" : "PLUGIN_STOPPED",
    state: "unknown",
  });
  expect(spawn.mock.calls).toEqual([]);
  expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([]);
});

it("late config cannot dispatch after local resolution", async () => {
  const { readConfig, spawn, token } = await setup();
  const ready = deferred<Config>();
  readConfig.mockImplementation(() => ready.promise);
  const pending = await call(token, { workspace: "worktree" });
  const args = [
    "resolve-operation",
    pending.structuredContent.operationId,
    "--outcome",
    "failed",
    "--project",
    "proj_a",
    "--verified",
    "--json",
  ];
  const active = await f.host.harness.behavior.runCli(args);
  expect(active).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("OPERATION_ACTIVE"),
  });
  await f.restart();
  const resolved = await f.host.harness.behavior.runCli(args);
  expect(resolved.exitCode).toBe(0);
  ready.resolve(config("host_primary"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await call(token, { workspace: "worktree" })).structuredContent).toMatchObject({
    code: "OWNER_VERIFIED_FAILED",
    state: "failed",
  });
  expect(spawn.mock.calls).toEqual([]);
});

it("bounds config by the remaining original SDK budget after defaults", async () => {
  const { readDefaults, readConfig, spawn, token } = await setup({
    limits: { responseWaitMs: 30, sdkDeadlineMs: 300 },
  });
  readDefaults.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 180));
    return defaults;
  });
  const ready = deferred<Config>();
  readConfig.mockImplementation(() => ready.promise);
  const result = await call(token, { workspace: "worktree" });
  expect(result.structuredContent.state).toBe("pending");
  await expect.poll(() => readConfig.mock.calls.length).toBe(1);
  const signal =
    (readConfig.mock.calls[0][0] ?? missingValue("Expected readConfig.mock.calls[0][0]")).signal ??
    missingValue("Expected a non-null value");
  expect(signal.aborted).toBe(false);
  await expect
    .poll(async () => (await poll(result.structuredContent.operationId)).structuredContent.code)
    .toBe("PRE_DISPATCH_DEADLINE");
  expect(signal.aborted).toBe(true);
  ready.resolve(config("host_primary"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await call(token, { workspace: "worktree" })).structuredContent.state).toBe("failed");
  expect(spawn.mock.calls).toEqual([]);
});

it("never begins config when defaults finish after the deadline", async () => {
  const { readDefaults, readConfig, spawn, token } = await setup({
    limits: { responseWaitMs: 30, sdkDeadlineMs: 70 },
  });
  const ready = deferred<typeof defaults>();
  readDefaults.mockImplementation(() => ready.promise);
  const result = await call(token, { workspace: "worktree" });
  await expect
    .poll(async () => (await poll(result.structuredContent.operationId)).structuredContent.code)
    .toBe("PRE_DISPATCH_DEADLINE");
  ready.resolve(defaults);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await call(token, { workspace: "worktree" })).structuredContent.code).toBe(
    "PRE_DISPATCH_DEADLINE",
  );
  expect(readConfig.mock.calls).toEqual([]);
  expect(spawn.mock.calls).toEqual([]);
});

it.each(["defaults", "config"])(
  "disconnect during %s never dispatches after late completion",
  async (stage) => {
    const { readDefaults, readConfig, spawn, token } = await setup({
      limits: { responseWaitMs: 2000, sdkDeadlineMs: 3000 },
    });
    const defaultsReady = deferred<typeof defaults>();
    const configReady = deferred<Config>();
    if (stage === "defaults") {
      readDefaults.mockImplementation(() => defaultsReady.promise);
    } else {
      readConfig.mockImplementation(() => configReady.promise);
    }
    const controller = new AbortController();
    const request = loopbackFetch(f.local + "/mcp", {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { ...input, workspace: "worktree" }, name: "bb_start_thread" },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer " + token,
        "content-type": "application/json",
        host: "mcp.example.org",
      },
      method: "POST",
      signal: controller.signal,
    }).catch(() => null);
    await expect
      .poll(() =>
        stage === "defaults" ? readDefaults.mock.calls.length : readConfig.mock.calls.length,
      )
      .toBe(1);
    controller.abort();
    await request;
    await expect
      .poll(async () => (await call(token, { workspace: "worktree" })).structuredContent.code)
      .toBe("PRE_DISPATCH_ABORTED");
    if (stage === "config") {
      expect(
        (
          (readConfig.mock.calls[0][0] ?? missingValue("Expected readConfig.mock.calls[0][0]"))
            .signal ?? missingValue("Expected a non-null value")
        ).aborted,
      ).toBe(true);
    }
    defaultsReady.resolve(defaults);
    configReady.resolve(config("host_primary"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawn.mock.calls).toEqual([]);
    expect(readConfig).toHaveBeenCalledTimes(stage === "config" ? 1 : 0);
  },
);

it.each(["project-folder", "worktree"] as const)(
  "preserves unknown %s rejection without substitution and across restart",
  async (workspace) => {
    const { readConfig, spawn, token } = await setup();
    for (const reason of ["missing-source", "invalid-host", "non-Git", "unavailable-provider"]) {
      spawn.mockRejectedValueOnce(new Error(reason + " private"));
      const changes = { operationKey: reason, workspace };
      const result = await call(token, changes);
      expect(result.structuredContent).toMatchObject({
        code: "BB_OUTCOME_UNKNOWN",
        state: "unknown",
        threadId: null,
      });
      expect(JSON.stringify([result, f.logs])).not.toContain("private");
      expect((await call(token, changes)).structuredContent).toEqual(result.structuredContent);
    }
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(readConfig).toHaveBeenCalledTimes(4);
    await f.restart();
    expect(
      (await call(token, { operationKey: "non-Git", workspace })).structuredContent.state,
    ).toBe("unknown");
    expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([]);
  },
);

it.each(["project-folder", "worktree"] as const)(
  "records late %s acceptance after the dispatch deadline without another lookup",
  async (workspace) => {
    const { readConfig, spawn, token } = await setup({
      limits: { responseWaitMs: 30, sdkDeadlineMs: 90 },
    });
    const work = deferred<ReturnType<typeof makeThreadResponse>>();
    spawn.mockImplementation(() => work.promise);
    const result = await call(token, { workspace });
    expect(result.structuredContent.state).toBe("pending");
    await expect
      .poll(async () => (await poll(result.structuredContent.operationId)).structuredContent.state)
      .toBe("unknown");
    expect((await call(token, { workspace })).structuredContent.state).toBe("unknown");
    work.resolve(makeThreadResponse({ id: "thr_workspace", projectId: "proj_a" }));
    await expect
      .poll(async () => (await poll(result.structuredContent.operationId)).structuredContent.state)
      .toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(readConfig).toHaveBeenCalledTimes(1);
  },
);
