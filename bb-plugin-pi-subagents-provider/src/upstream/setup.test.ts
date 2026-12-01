import { describe, expect, it, vi } from "vitest";
import { planWeeklyCheck } from "./setup.ts";
import type { ScheduleRecord, SetupPorts } from "./setup.ts";

const projectId = "proj_fixture";
const serverHostId = "host_fixture";
const source = {
  durable: true,
  expiresAt: null,
  hostId: serverHostId,
  kind: "project-source" as const,
  path: "/srv/bb-fixture",
  projectId,
};
const ports = function ports() {
  const scheduler = {
    create: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(() => Promise.resolve({ complete: true, records: [] as ScheduleRecord[] })),
    pause: vi.fn(),
    resume: vi.fn(),
    run: vi.fn(),
    update: vi.fn(),
  };
  const p: SetupPorts = {
    inspect: vi.fn((root: string) =>
      Promise.try(() => ({
        packageDir: `${root}/bb-plugin-pi-subagents-provider`,
        ready: true as const,
        root,
        sourceRevision: "a".repeat(40),
      })),
    ),
    schedules: scheduler.list,
    sources: vi.fn(() => Promise.try(() => ({ complete: true, records: [source] }))),
  };
  return { p, scheduler };
};

it("never returns a wrapper plan for a thread path even if it is a normal clone", async () => {
  const { p, scheduler } = ports();
  p.sources = () =>
    Promise.try(() => ({
      complete: true,
      records: [{ ...source, path: "/srv/thr_owned/source" }],
    }));
  const plan = await planWeeklyCheck({ projectId, serverHostId }, p);
  expect(plan).toMatchObject({ action: "blocked" });
  expect(p.inspect).not.toHaveBeenCalled();
  expect(scheduler.list).not.toHaveBeenCalled();
  expect(scheduler.create).not.toHaveBeenCalled();
});
describe("inert project-owned weekly setup planning", () => {
  it("plans an explicit Monday UTC script and reuses one exact owned record", async () => {
    const { p, scheduler } = ports();
    const first = await planWeeklyCheck({ projectId, serverHostId }, p);
    expect(first).toMatchObject({
      action: "create-after-approval",
      cron: "0 9 * * 1",
      projectId,
      source: source.path,
      timezone: "UTC",
    });
    if (first.action !== "create-after-approval") {
      throw new Error("expected plan");
    }
    scheduler.list.mockResolvedValue({
      complete: true,
      records: [
        {
          cron: first.cron,
          enabled: true,
          id: "owned-fixture",
          interpreter: "bash",
          mode: "script",
          name: first.name,
          projectId,
          script: first.script,
          timezone: first.timezone,
          workingDirectory: { type: "automation-storage" },
        },
      ],
    });
    expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toMatchObject({
      action: "reuse",
      id: "owned-fixture",
    });
    for (const key of ["create", "update", "resume", "run", "pause", "delete"] as const) {
      expect(scheduler[key]).not.toHaveBeenCalled();
    }
  });
  it.each([
    { records: [] },
    { records: [{ ...source, kind: "worktree" }] },
    { records: [{ ...source, expiresAt: "2030-01-01" }] },
    { records: [{ ...source, durable: false }] },
    { records: [{ ...source, hostId: "host_other" }] },
    { records: [source, source] },
    { complete: false },
    { records: [{ ...source, path: "/srv/worktrees/worker" }] },
  ])("blocks missing, expiring, or ambiguous source %j", async (patch) => {
    const { p, scheduler } = ports();
    p.sources = vi.fn(() =>
      Promise.try(
        () =>
          ({ complete: true, records: [source], ...patch }) as Awaited<
            ReturnType<SetupPorts["sources"]>
          >,
      ),
    );
    expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toMatchObject({
      action: "blocked",
    });
    expect(scheduler.list).not.toHaveBeenCalled();
    expect(scheduler.create).not.toHaveBeenCalled();
  });

  it("blocks failed prerequisite lookup before consulting schedules", async () => {
    const { p, scheduler } = ports();
    p.inspect = () =>
      Promise.resolve({ ready: false, reason: "Missing committed checker or baseline" });
    expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toEqual({
      action: "blocked",
      reason: "Missing committed checker or baseline",
    });
    expect(scheduler.list).not.toHaveBeenCalled();
    expect(scheduler.create).not.toHaveBeenCalled();
  });

  it("preserves paused records and rejects duplicate, damaged, or changed ownership", async () => {
    const { p, scheduler } = ports();
    const plan = await planWeeklyCheck({ projectId, serverHostId }, p);
    if (plan.action !== "create-after-approval") {
      throw new Error("expected plan");
    }
    const record = {
      cron: plan.cron,
      enabled: false,
      id: "fixture",
      interpreter: "bash",
      mode: "script",
      name: plan.name,
      projectId,
      script: plan.script,
      timezone: plan.timezone,
      workingDirectory: { type: "automation-storage" },
    };
    scheduler.list.mockResolvedValue({ complete: true, records: [record] });
    expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toMatchObject({
      action: "reuse",
      enabled: false,
    });
    await Array.fromAsync(
      [
        [record, record],
        [{ ...record, problem: "invalid-stored-data" }],
        [{ ...record, cron: "0 8 * * 1" }],
        [{ ...record, script: `${record.script}\nchanged` }],
        [{ ...record, projectId: "proj_other" }],
      ],
      async (records) => {
        scheduler.list.mockResolvedValue({ complete: true, records });
        expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toMatchObject({
          action: "blocked",
        });
      },
    );
    scheduler.list.mockResolvedValue({ complete: false, records: [] });
    expect(await planWeeklyCheck({ projectId, serverHostId }, p)).toMatchObject({
      action: "blocked",
    });
    for (const key of ["create", "update", "resume", "run", "pause", "delete"] as const) {
      expect(scheduler[key]).not.toHaveBeenCalled();
    }
  });

  it("does not register a schedule on plugin install or reload", async () => {
    const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
    const { default: plugin } = await import("../../server.js");
    const host = createFakePluginHost({ pluginId: "pi-subagents-provider" });
    await plugin(host.bb);
    await host.harness.lifecycle.install();
    await host.harness.lifecycle.reload(plugin);
    expect(host.harness.registrations.schedules).toEqual([]);
    await host.harness.lifecycle.dispose();
  });
});
