import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture, loopbackFetch, provider, project } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.close();
});
const input = { operationKey: "select-1", projectId: "proj_a", prompt: "Synthetic selection" };
const defaults = {
  model: "saved-model",
  permissionMode: "accept-edits" as const,
  providerId: "saved",
  reasoningLevel: "medium" as const,
  serviceTier: "saved-tier",
};
type Provider = Awaited<ReturnType<typeof f.host.bb.sdk.providers.list>>[number];
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
const call = async function call(name: string, args: object, credential?: string) {
  const result15 = await f.rpc("tools/call", { arguments: args, name }, credential);
  const result2 = await result15.json();
  return result2.result;
};
const discover = (projectId = "proj_a") => call("bb_list_providers", { projectId });
const setup = async function setup(options: Parameters<typeof fixture>[1] = {}) {
  f = await fixture({}, options);
  f.change({ controlEnabled: true });
  const providers = vi.fn<typeof f.host.bb.sdk.providers.list>(() =>
    Promise.try(() => [provider("saved"), provider("other"), provider("pi", ["full"])]),
  );
  const readDefaults = vi.fn<typeof f.host.bb.sdk.projects.defaultExecutionOptions>(() =>
    Promise.try(() => defaults),
  );
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() =>
    Promise.try(() => makeThreadResponse({ id: "thr_selected", projectId: "proj_a" })),
  );
  f.host.harness.sdk.stub("providers.list", providers);
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_selected", projectId: "proj_a" })),
  );
  const credential = await f.token({ scope: "bb.read bb.control" });
  return {
    credential,
    providers,
    readDefaults,
    spawn,
    start: (changes: object = {}) => call("bb_start_thread", { ...input, ...changes }, credential),
  };
};
const unavailable = function unavailable(result: unknown) {
  expect(result).toEqual({
    content: [{ text: "PROVIDERS_UNAVAILABLE", type: "text" }],
    isError: true,
  });
};

describe("provider discovery through MCP", () => {
  it.each(["bearer-jwt", "cloudflare-access"] as const)(
    "projects only safe fields with read-only %s credentials",
    async (mode) => {
      f = await fixture({}, {}, undefined, mode);
      const list = vi.fn<typeof f.host.bb.sdk.providers.list>(() =>
        Promise.try(() => [{ ...provider("z"), available: false }, provider("a", ["full"])]),
      );
      f.host.harness.sdk.stub("providers.list", list);
      const result = await discover();
      const data = {
        providers: [
          { available: true, displayName: "Name a", id: "a", permissionModes: ["full"] },
          {
            available: false,
            displayName: "Name z",
            id: "z",
            permissionModes: ["auto", "accept-edits", "full"],
          },
        ],
      };
      expect(result).toEqual({
        content: [
          {
            text:
              '{"providers":[{"id":"a","displayName":"Name a","available":true,"permissionModes":["full"]},' +
              '{"id":"z","displayName":"Name z","available":false,"permissionModes":["auto","accept-edits","full"]}]}',
            type: "text",
          },
        ],
        structuredContent: data,
      });
      expect(list.mock.calls).toEqual([[{ signal: expect.any(AbortSignal) }]]);
      expect(f.list).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["proj_missing", "proj_personal"])(
    "denies exact nonmember %s before provider reads",
    async (id) => {
      const { providers } = await setup();
      unavailable(await discover(id));
      expect(providers).not.toHaveBeenCalled();
    },
  );
  it.each(["project", "provider", "capabilities", "modes", "overflow"])(
    "fails closed without raw data on %s failure",
    async (failure) => {
      const { providers } = await setup();
      if (failure === "project") {
        f.list.mockRejectedValue(new Error("private project"));
      } else if (failure === "provider") {
        providers.mockRejectedValue(new Error("private provider"));
      } else if (failure === "overflow") {
        providers.mockResolvedValue([{ ...provider("x"), displayName: '\\"\n😀'.repeat(5000) }]);
      } else {
        providers.mockResolvedValue([
          {
            ...provider("x"),
            capabilities: failure === "capabilities" ? undefined : { permissionModes: ["invalid"] },
          } as unknown as Provider,
        ]);
      }
      unavailable(await discover());
      expect(JSON.stringify(f.logs)).not.toMatch(/private|😀|secret-plugin/u);
    },
  );
  it.each(["project", "provider"])("rechecks read access after the %s await", async (stage) => {
    const { providers } = await setup();
    const ready = deferred<undefined>();
    if (stage === "project") {
      f.list.mockImplementation(async () => {
        await ready.promise;
        return [project("proj_a")];
      });
    } else {
      providers.mockImplementation(async () => {
        await ready.promise;
        return [provider("secret")];
      });
    }
    const pending = discover();
    await expect
      .poll(() => (stage === "project" ? f.list.mock.calls.length : providers.mock.calls.length))
      .toBe(1);
    f.change({ owner: "revoked" });
    ready.resolve(undefined);
    unavailable(await pending);
    if (stage === "project") {
      expect(providers).not.toHaveBeenCalled();
    }
  });
  it.each(["project", "provider"])(
    "stops after cancellation during the %s await",
    async (stage) => {
      const { providers } = await setup();
      const ready = deferred<undefined>();
      if (stage === "project") {
        f.list.mockImplementation(async () => {
          await ready.promise;
          return [project("proj_a")];
        });
      } else {
        providers.mockImplementation(async () => {
          await ready.promise;
          return [provider("secret")];
        });
      }
      const controller = new AbortController();
      const pending = loopbackFetch(`${f.local}/mcp`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { projectId: "proj_a" }, name: "bb_list_providers" },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${await f.token()}`,
          "content-type": "application/json",
          host: "mcp.example.org",
        },
        method: "POST",
        signal: controller.signal,
      }).catch(() => null);
      await expect
        .poll(() => (stage === "project" ? f.list.mock.calls.length : providers.mock.calls.length))
        .toBe(1);
      controller.abort();
      await pending;
      await (() => {
        const { promise: pendingPromise, resolve, reject: fail } = Promise.withResolvers();
        try {
          setTimeout(resolve, 20);
        } catch (error) {
          fail(error);
        }
        return pendingPromise;
      })();
      ready.resolve(undefined);
      await expect
        .poll(() =>
          f.logs.some(
            (entry) =>
              entry !== null &&
              typeof entry === "object" &&
              "tool" in entry &&
              entry.tool === "bb_list_providers" &&
              "code" in entry &&
              entry.code === "PROVIDERS_UNAVAILABLE",
          ),
        )
        .toBe(true);
      if (stage === "project") {
        expect(providers).not.toHaveBeenCalled();
      } else {
        expect(providers.mock.calls[0][0]?.signal?.aborted).toBe(true);
      }
    },
  );
  it("bounds both encoded copies including escaped Unicode instead of just the projection", async () => {
    const { providers } = await setup();
    const name = '\\"\n😀'.repeat(2500);
    const data = {
      providers: [{ available: true, displayName: name, id: "x", permissionModes: ["full"] }],
    };
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(28_000);
    expect(
      Buffer.byteLength(
        JSON.stringify({
          content: [{ text: JSON.stringify(data), type: "text" }],
          structuredContent: data,
        }),
      ),
    ).toBeGreaterThan(60_000);
    providers.mockResolvedValue([{ ...provider("x", ["full"]), displayName: name }]);
    unavailable(await discover());
    providers.mockResolvedValue([
      { ...provider("x", ["full"]), displayName: '\\"\n😀'.repeat(1000) },
    ]);
    const response = await f.rpc("tools/call", {
      arguments: { projectId: "proj_a" },
      name: "bb_list_providers",
    });
    const text = await response.text();
    expect(Buffer.byteLength(text)).toBeLessThan(60_000);
    expect(JSON.parse(text).result.structuredContent.providers).toEqual([
      { available: true, displayName: '\\"\n😀'.repeat(1000), id: "x", permissionModes: ["full"] },
    ]);
  });
  it("strictly rejects routing and control overrides before SDK reads", async () => {
    const { providers } = await setup();
    await Array.fromAsync(
      [
        { host: "private" },
        { environment: "private" },
        { permissionMode: "full" },
        { projectId: "" },
        { providerId: "x" },
      ],
      async (override) => {
        const result3 = await call("bb_list_providers", { projectId: "proj_a", ...override });
        expect(result3.isError).toBe(true);
      },
    );
    expect(providers).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  });
  it("bounds unresolved provider reads across timed-out requests", async () => {
    f = await fixture({ concurrent: 2, deadlineMs: 60 });
    const ready = deferred<Provider[]>();
    const list = vi.fn<typeof f.host.bb.sdk.providers.list>(() => ready.promise);
    f.host.harness.sdk.stub("providers.list", list);
    await Array.fromAsync(Array.from({ length: 2 }), async () => {
      const response = await f.rpc("tools/call", {
        arguments: { projectId: "proj_a" },
        name: "bb_list_providers",
      });
      expect(response.status).toBe(504);
    });
    unavailable(await discover());
    expect(list).toHaveBeenCalledTimes(2);
    ready.resolve([]);
  });
});

describe("explicit provider start", () => {
  it.each([undefined, "saved", "other"])(
    "sends exact execution fields for %s",
    async (providerId) => {
      const { start, spawn, providers, readDefaults } = await setup();
      const result = await start(providerId === undefined ? {} : { providerId });
      expect(result.structuredContent).toMatchObject({
        code: null,
        state: "accepted",
        threadId: "thr_selected",
      });
      const execution =
        providerId === "other" ? { permissionMode: "accept-edits", providerId: "other" } : defaults;
      expect(spawn.mock.calls[0][0]).toEqual({
        ...execution,
        environment: { type: "project-default" },
        origin: "plugin",
        originPluginId: "test-plugin",
        pluginMetadata: { operationId: result.structuredContent.operationId },
        projectId: "proj_a",
        prompt: input.prompt,
        visibility: "visible",
      });
      expect(readDefaults).toHaveBeenCalledTimes(1);
      expect(providers).toHaveBeenCalledTimes(providerId === undefined ? 0 : 1);
    },
  );
  it.each(["auto", "accept-edits", "full"] as const)(
    "never escalates %s for full-only Pi",
    async (permissionMode) => {
      const { start, spawn, readDefaults } = await setup();
      readDefaults.mockResolvedValue({ ...defaults, permissionMode });
      const result = await start({ providerId: "pi" });
      expect(result.structuredContent).toMatchObject(
        permissionMode === "full"
          ? { code: null, state: "accepted" }
          : { code: "START_NOT_DISPATCHED", state: "failed", threadId: null },
      );
      if (permissionMode === "full") {
        expect(spawn.mock.calls[0][0]).toMatchObject({ permissionMode: "full", providerId: "pi" });
      } else {
        expect(spawn).not.toHaveBeenCalled();
      }
    },
  );
  it("validates capability compatibility even for the saved provider", async () => {
    const { start, providers, spawn } = await setup();
    providers.mockResolvedValue([provider("saved", ["full"])]);
    const result4 = await start({ providerId: "saved" });
    expect(result4.structuredContent).toMatchObject({
      code: "START_NOT_DISPATCHED",
      state: "failed",
      threadId: null,
    });
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each([
    "absent",
    "unavailable",
    "capabilities",
    "modes",
    "reject",
    "defaults-null",
    "defaults-reject",
  ])("records safe failed operation for %s", async (failure) => {
    const { start, spawn, providers, readDefaults } = await setup();
    if (failure === "absent") {
      providers.mockResolvedValue([]);
    }
    if (failure === "unavailable") {
      providers.mockResolvedValue([{ ...provider("saved"), available: false }]);
    }
    if (failure === "capabilities" || failure === "modes") {
      providers.mockResolvedValue([
        {
          ...provider("saved"),
          capabilities: failure === "capabilities" ? undefined : { permissionModes: "full" },
        } as unknown as Provider,
      ]);
    }
    if (failure === "reject") {
      providers.mockRejectedValue(new Error("private provider failure"));
    }
    if (failure === "defaults-null") {
      readDefaults.mockResolvedValue(null);
    }
    if (failure === "defaults-reject") {
      readDefaults.mockRejectedValue(new Error("private defaults failure"));
    }
    const result = await start({ providerId: "saved" });
    expect(result.structuredContent).toMatchObject({
      code: "START_NOT_DISPATCHED",
      state: "failed",
      threadId: null,
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(await start({ providerId: "saved" })).toEqual(result);
    expect(spawn).not.toHaveBeenCalled();
    expect(readDefaults).toHaveBeenCalledTimes(1);
    expect(providers).toHaveBeenCalledTimes(failure.startsWith("defaults-") ? 0 : 1);
  });
  it.each([
    { providerId: " " },
    { providerId: "x".repeat(201) },
    { model: "override", providerId: "saved" },
    { providerId: "saved", reasoningLevel: "high" },
    { providerId: "saved", serviceTier: "override" },
  ])("rejects invalid selection or privileged override %j", async (change) => {
    const { start, readDefaults, providers } = await setup();
    const result5 = await start(change);
    expect(result5.isError).toBe(true);
    expect(readDefaults).not.toHaveBeenCalled();
    expect(providers).not.toHaveBeenCalled();
  });
  it("normalizes explicit IDs and protects concurrent duplicate keys and changed selections", async () => {
    const { start, providers, readDefaults, spawn } = await setup();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => start({ providerId: " saved " })),
    );
    expect(results[0].structuredContent.state).toBe("accepted");
    for (const result of results) {
      expect(result).toEqual(results[0]);
    }
    expect(await start({ providerId: "saved" })).toEqual(results[0]);
    await Array.fromAsync([{}, { providerId: "other" }], async (change) => {
      expect(await start(change)).toEqual({
        content: [{ text: "OPERATION_CONFLICT", type: "text" }],
        isError: true,
      });
    });
    expect(providers).toHaveBeenCalledTimes(1);
    expect(readDefaults).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
  it("replays the exact legacy three-element hash without defaults, providers or dispatch", async () => {
    const { start, providers, readDefaults, spawn } = await setup();
    const hash = createHash("sha256")
      .update(JSON.stringify(["proj_a", "Synthetic selection", null]))
      .digest("hex");
    const stamp = Date.now();
    f.host.bb.storage
      .database()
      .prepare(
        "INSERT INTO operations (id, issuer, owner, tool, key, hash, project, state, code, created, updated, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "historical",
        f.policy().issuer,
        "owner-1",
        "bb_start_thread",
        input.operationKey,
        hash,
        "proj_a",
        "failed",
        "START_NOT_DISPATCHED",
        stamp,
        stamp,
        "old-generation",
      );
    const result6 = await start();
    expect(result6.structuredContent).toMatchObject({
      code: "START_NOT_DISPATCHED",
      operationId: "historical",
      state: "failed",
    });
    const result7 = await start({ providerId: "saved" });
    expect(result7.content).toEqual([{ text: "OPERATION_CONFLICT", type: "text" }]);
    expect(providers).not.toHaveBeenCalled();
    expect(readDefaults).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each(["defaults", "provider"])(
    "rechecks control and absolute deadline after %s, before any further SDK work",
    async (stage) => {
      const { start, providers, readDefaults, spawn, credential } = await setup({
        limits: { responseWaitMs: 3000, sdkDeadlineMs: 5000 },
      });
      const ready = deferred<undefined>();
      if (stage === "defaults") {
        readDefaults.mockImplementation(async () => {
          await ready.promise;
          return defaults;
        });
      } else {
        providers.mockImplementation(async () => {
          await ready.promise;
          return [provider("saved")];
        });
      }
      const pending = start({ providerId: "saved" });
      await expect
        .poll(() =>
          stage === "defaults" ? readDefaults.mock.calls.length : providers.mock.calls.length,
        )
        .toBe(1);
      const realNow = Date.now;
      const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 6000);
      ready.resolve(undefined);
      const result = await pending;
      now.mockRestore();
      expect(result.structuredContent).toMatchObject({
        code: "START_NOT_DISPATCHED",
        state: "failed",
      });
      expect(spawn).not.toHaveBeenCalled();
      if (stage === "defaults") {
        expect(providers).not.toHaveBeenCalled();
      } else {
        expect(providers.mock.calls[0][0]?.signal).toBeInstanceOf(AbortSignal);
      }
      const result8 = await call("bb_start_thread", { ...input, providerId: "saved" }, credential);
      expect(result8.structuredContent.state).toBe("failed");
    },
  );
  it.each(["defaults", "provider"])(
    "blocks control revocation across the %s read",
    async (stage) => {
      const { start, providers, readDefaults, spawn } = await setup({
        limits: { responseWaitMs: 3000 },
      });
      const ready = deferred<undefined>();
      if (stage === "defaults") {
        readDefaults.mockImplementation(async () => {
          await ready.promise;
          return defaults;
        });
      } else {
        providers.mockImplementation(async () => {
          await ready.promise;
          return [provider("saved")];
        });
      }
      const pending = start({ providerId: "saved" });
      await expect
        .poll(() =>
          stage === "defaults" ? readDefaults.mock.calls.length : providers.mock.calls.length,
        )
        .toBe(1);
      f.change({ controlEnabled: false });
      ready.resolve(undefined);
      const result9 = await pending;
      expect(result9.content).toEqual([{ text: "OPERATION_UNAVAILABLE", type: "text" }]);
      f.change({ controlEnabled: true });
      const result10 = await start({ providerId: "saved" });
      expect(result10.structuredContent.state).toBe("failed");
      expect(spawn).not.toHaveBeenCalled();
      if (stage === "defaults") {
        expect(providers).not.toHaveBeenCalled();
      }
    },
  );
  it.each(["defaults", "provider"])("blocks token expiry across the %s read", async (stage) => {
    const { providers, readDefaults, spawn } = await setup({ limits: { responseWaitMs: 3000 } });
    const credential = await f.token({
      exp: Math.floor(Date.now() / 1000) + 30,
      scope: "bb.read bb.control",
    });
    const ready = deferred<undefined>();
    if (stage === "defaults") {
      readDefaults.mockImplementation(async () => {
        await ready.promise;
        return defaults;
      });
    } else {
      providers.mockImplementation(async () => {
        await ready.promise;
        return [provider("saved")];
      });
    }
    const pending = call("bb_start_thread", { ...input, providerId: "saved" }, credential);
    await expect
      .poll(() =>
        stage === "defaults" ? readDefaults.mock.calls.length : providers.mock.calls.length,
      )
      .toBe(1);
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31_000);
    ready.resolve(undefined);
    const result11 = await pending;
    expect(result11.content).toEqual([{ text: "OPERATION_UNAVAILABLE", type: "text" }]);
    clock.mockRestore();
    expect(spawn).not.toHaveBeenCalled();
    if (stage === "defaults") {
      expect(providers).not.toHaveBeenCalled();
    }
  });
  it.each(["defaults", "provider"])(
    "passes cancellation and never spawns after abort during %s",
    async (stage) => {
      const { start, providers, readDefaults, spawn, credential } = await setup({
        limits: { responseWaitMs: 3000 },
      });
      const ready = deferred<undefined>();
      if (stage === "defaults") {
        readDefaults.mockImplementation(async () => {
          await ready.promise;
          return defaults;
        });
      } else {
        providers.mockImplementation(async () => {
          await ready.promise;
          return [provider("saved")];
        });
      }
      const controller = new AbortController();
      const pending = loopbackFetch(`${f.local}/mcp`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { ...input, providerId: "saved" }, name: "bb_start_thread" },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          host: "mcp.example.org",
        },
        method: "POST",
        signal: controller.signal,
      }).catch(() => null);
      await expect
        .poll(() =>
          stage === "defaults" ? readDefaults.mock.calls.length : providers.mock.calls.length,
        )
        .toBe(1);
      controller.abort();
      await pending;
      const readSignal =
        stage === "defaults"
          ? readDefaults.mock.calls[0][0].signal
          : providers.mock.calls[0][0]?.signal;
      await expect.poll(() => readSignal?.aborted).toBe(true);
      ready.resolve(undefined);
      const result12 = await start({ providerId: "saved" });
      expect(result12.structuredContent.state).toBe("failed");
      expect(spawn).not.toHaveBeenCalled();
      if (stage === "defaults") {
        expect(providers).not.toHaveBeenCalled();
      }
    },
  );
  it("gives provider reads only the remaining absolute SDK budget", async () => {
    const { start, providers, readDefaults, spawn } = await setup({
      limits: { responseWaitMs: 3000, sdkDeadlineMs: 5000 },
    });
    const ready = deferred<Provider[]>();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    readDefaults.mockImplementation(() =>
      Promise.try(() => {
        clock.mockReturnValue(startedAt + 4850);
        return defaults;
      }),
    );
    providers.mockImplementation(() => ready.promise);
    const pending = start({ providerId: "saved" });
    await expect.poll(() => providers.mock.calls.length).toBe(1);
    const signal = providers.mock.calls[0][0]?.signal;
    await expect.poll(() => signal?.aborted, { timeout: 1000 }).toBe(true);
    clock.mockReturnValue(startedAt + 5000);
    ready.resolve([provider("saved")]);
    const result13 = await pending;
    expect(result13.structuredContent).toMatchObject({
      code: "START_NOT_DISPATCHED",
      state: "failed",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
  it("shares one pending explicit selection read between concurrent duplicate calls", async () => {
    const { start, providers, spawn, readDefaults } = await setup({
      limits: { responseWaitMs: 50 },
    });
    const ready = deferred<Provider[]>();
    providers.mockImplementation(() => ready.promise);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => start({ providerId: "saved" })),
    );
    for (const result of results) {
      expect(result.structuredContent).toMatchObject({
        operationId: results[0].structuredContent.operationId,
        state: "pending",
      });
    }
    expect(providers).toHaveBeenCalledTimes(1);
    expect(readDefaults).toHaveBeenCalledTimes(1);
    ready.resolve([provider("saved")]);
    await expect
      .poll(async () => {
        const result14 = await start({ providerId: "saved" });
        return result14.structuredContent.state;
      })
      .toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(1);
    const hash = createHash("sha256")
      .update(JSON.stringify(["proj_a", "Synthetic selection", null, "saved"]))
      .digest("hex");
    expect(
      f.host.bb.storage
        .database()
        .prepare("SELECT hash FROM operations WHERE id = ?")
        .get(results[0].structuredContent.operationId),
    ).toEqual({ hash });
  });
  it("never dispatches an old generation after provider discovery settles", async () => {
    const { start, providers, spawn } = await setup({ limits: { responseWaitMs: 50 } });
    const ready = deferred<Provider[]>();
    providers.mockImplementation(() => ready.promise);
    const pending = await start({ providerId: "saved" });
    expect(pending.structuredContent.state).toBe("pending");
    await f.restart();
    ready.resolve([provider("saved")]);
    const replay = await start({ providerId: "saved" });
    expect(replay.structuredContent).toMatchObject({
      code: "PLUGIN_STOPPED",
      operationId: pending.structuredContent.operationId,
      state: "unknown",
    });
    expect(providers).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toEqual([]);
  });
  it("retains unknown outcomes once an explicit spawn begins", async () => {
    const { start, spawn, providers } = await setup();
    spawn.mockRejectedValue(new Error("private post-spawn failure"));
    const result = await start({ providerId: "other" });
    expect(result.structuredContent).toMatchObject({
      code: "BB_OUTCOME_UNKNOWN",
      state: "unknown",
    });
    expect(await start({ providerId: "other" })).toEqual(result);
    expect(providers).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
