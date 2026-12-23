// @vitest-environment jsdom
import type { ExperimentalOpenTabOptions } from "@get-bb/plugin-sdk/app";
import { fail as missingValue } from "node:assert/strict";
import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPluginAppRegistrations } from "@get-bb/plugin-sdk/internal/plugin-app-collector";
import {
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  experimental_useAppPanel,
} from "@get-bb/plugin-sdk/app";
import tasksApp from "../../app.js";
import { createLocalHost } from "./local-host.js";
import type { LocalHostOptions } from "./local-host.js";
import { createSafeTaskTransition } from "../../views/detail/safe-transition.js";
import { createTaskEditSession } from "../../views/detail/edit-session.js";

const app = collectPluginAppRegistrations(tasksApp);
const panel = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
const ticketRegistration =
  app.tabs.find(
    (tab): tab is Extract<typeof tab, { context: { kind: "nav-panel" }; availability: "fixed" }> =>
      tab.id === "ticket" &&
      tab.availability === "fixed" &&
      tab.context.kind === "nav-panel" &&
      tab.context.panelId === "tasks",
  ) ?? missingValue("Expected a non-null value");
const hosts: ReturnType<typeof createLocalHost>[] = [];
const containers: HTMLElement[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (hosts.length) {
    (hosts.pop() ?? missingValue("Expected hosts.pop()")).dispose();
  }
  while (containers.length) {
    (containers.pop() ?? missingValue("Expected containers.pop()")).remove();
  }
});
const setup = function setup(
  rpc: LocalHostOptions["rpc"] = (_method: string, input: unknown) =>
    Promise.try(() => ({ input })),
  tabs: LocalHostOptions["tabs"] = app.tabs,
) {
  const host = createLocalHost({ panel, rpc, tabs });
  hosts.push(host);
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  return { container, host };
};
describe("production-mounting host boundary without test renderer", () => {
  it("collects actual registrations and preserves component/context/controller identity across route and fixed-tab changes", async () => {
    expect(panel.path).toBe("tasks");
    expect(ticketRegistration).toMatchObject({
      availability: "fixed",
      context: { kind: "nav-panel", panelId: "tasks" },
      id: "ticket",
    });
    const { host, container } = setup();
    let created = 0;
    let destroyed = 0;
    interface Snapshot {
      rpc: ReturnType<typeof useRpc>;
      context: ReturnType<typeof useBbContext>;
      navigate: ReturnType<typeof useBbNavigate>;
      controller: ReturnType<typeof experimental_useAppPanel>;
      mount: string;
      subPath: string;
      ticketVisible: boolean;
    }
    const latest: { snapshot?: Snapshot } = {};
    const read = () => latest.snapshot ?? missingValue("Expected navigation snapshot");
    const Consumer = ({ subPath, ticketVisible }: { subPath: string; ticketVisible: boolean }) => {
      const mount = useId();
      const rpc = useRpc();
      const context = useBbContext();
      const navigate = useBbNavigate();
      const controller = experimental_useAppPanel();
      useEffect(() => {
        created += 1;
        return () => {
          destroyed += 1;
        };
      }, []);
      useLayoutEffect(() => {
        latest.snapshot = { context, controller, mount, navigate, rpc, subPath, ticketVisible };
      });
      return <output>{subPath}</output>;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(latest.snapshot?.subPath).toBe("all"));
    const initial = read();
    read().navigate.toPluginPanel("tasks", { replace: true, subPath: "all?task=BENCH-1" });
    await waitFor(() => expect(read().subPath).toBe("all?task=BENCH-1"));
    host.lifecycle.rerender("all?task=BENCH-2");
    host.behavior.setTicketVisible(false);
    await waitFor(() => expect(read().ticketVisible).toBe(false));
    expect(read().controller.openTab({ tab: ticketRegistration })).toBe(true);
    await waitFor(() => expect(read().ticketVisible).toBe(true));
    for (const key of ["rpc", "context", "navigate", "controller", "mount"] as const) {
      expect(read()[key]).toBe(initial[key]);
    }
    expect(read().context).toEqual({
      experimental_pluginPanel: null,
      projectId: null,
      threadId: null,
    });
    expect(created).toBe(1);
    expect(destroyed).toBe(0);
    expect(host.inspection.experimental_panelCalls).toEqual([
      { method: "openTab", options: { tab: ticketRegistration } },
    ]);
    expect(() => host.lifecycle.mount(container, Consumer)).toThrow("already mounted");
    expect(() => read().navigate.toPluginPanel("other")).toThrow("blocks");
    expect(() => read().navigate.toThread("thr_foreign")).toThrow("blocks");
    const unsupported: ExperimentalOpenTabOptions[] = [
      { tab: { ...ticketRegistration, id: "foreign" } },
      { tab: { ...ticketRegistration, context: { kind: "nav-panel", panelId: "other" } } },
      { tab: ticketRegistration, target: { taskKey: "BENCH-1" } },
      { tab: { ...ticketRegistration, availability: "action" } },
    ];
    for (const options of unsupported) {
      expect(read().controller.openTab(options)).toBe(false);
      expect(read().controller.toggleTab(options)).toBe(false);
    }
    expect(read().ticketVisible).toBe(true);
    expect(host.inspection.experimental_panelCalls.slice(1)).toEqual(
      unsupported.flatMap((options) => [
        { method: "openTab", options },
        { method: "toggleTab", options },
      ]),
    );
    expect(read().controller.toggleTab({ tab: ticketRegistration })).toBe(true);
    await waitFor(() => expect(read().ticketVisible).toBe(false));
    expect(read().controller.toggleTab({ tab: ticketRegistration })).toBe(true);
    await waitFor(() => expect(read().ticketVisible).toBe(true));
    expect(read().controller.close()).toBe(true);
    await waitFor(() => expect(read().ticketVisible).toBe(false));
    expect(read().controller.close()).toBe(true);
    expect(read().controller.openTab({ tab: ticketRegistration })).toBe(true);
    await waitFor(() => expect(read().ticketVisible).toBe(true));
    expect(host.inspection.experimental_panelCalls.slice(-5)).toEqual([
      { method: "toggleTab", options: { tab: ticketRegistration } },
      { method: "toggleTab", options: { tab: ticketRegistration } },
      { method: "close" },
      { method: "close" },
      { method: "openTab", options: { tab: ticketRegistration } },
    ]);
    host.dispose();
    expect(destroyed).toBe(1);
    expect(() => read().controller.openTab({ tab: ticketRegistration })).toThrow("disposed");
    expect(() => read().controller.toggleTab({ tab: ticketRegistration })).toThrow("disposed");
    expect(() => read().controller.close()).toThrow("disposed");
    expect(container.textContent).toBe("");
    expect(() => host.lifecycle.rerender("all")).toThrow("disposed");
  });
  it("rejects a Ticket reference that has no captured registration", async () => {
    const { host, container } = setup(undefined, []);
    let controller: ReturnType<typeof experimental_useAppPanel> | undefined;
    const Consumer = () => {
      controller = experimental_useAppPanel();
      return null;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(controller).toBeDefined());
    expect(
      (controller ?? missingValue("Expected controller")).openTab({ tab: ticketRegistration }),
    ).toBe(false);
    expect(
      (controller ?? missingValue("Expected controller")).toggleTab({ tab: ticketRegistration }),
    ).toBe(false);
    expect(host.inspection.experimental_panelCalls).toEqual([
      { method: "openTab", options: { tab: ticketRegistration } },
      { method: "toggleTab", options: { tab: ticketRegistration } },
    ]);
  });
  it("round-trips RPC, delivers latest realtime handlers and connection state, and revokes response/subscription rights on disposal", async () => {
    let resolve!: (value: unknown) => void;
    const rpcBackend = vi.fn((method: string, input: unknown) =>
      Promise.try(() =>
        method === "pending"
          ? (() => {
              const { promise, resolve: done } = Promise.withResolvers<unknown>();
              resolve = done;
              return promise;
            })()
          : { input },
      ),
    );
    const { host, container } = setup(rpcBackend);
    const received: unknown[] = [];
    interface Snapshot {
      rpc: ReturnType<typeof useRpc>;
      connection: ReturnType<typeof useRealtimeConnectionState>;
    }
    const latest: { snapshot?: Snapshot } = {};
    const read = () => latest.snapshot ?? missingValue("Expected realtime snapshot");
    const Consumer = ({ subPath }: { subPath: string; ticketVisible: boolean }) => {
      const rpc = useRpc();
      const connection = useRealtimeConnectionState();
      useRealtime("tasks:changed", (payload) => received.push({ payload, subPath }));
      useLayoutEffect(() => {
        latest.snapshot = { connection, rpc };
      });
      return <output>{connection}</output>;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(latest.snapshot?.connection).toBe("connected"));
    const input = { nested: { title: "Original" } };
    const result = await read().rpc.call("echo", input);
    expect(result).toEqual({ input });
    if (typeof result !== "object" || result === null || !("input" in result)) {
      throw new Error("Missing echo payload");
    }
    expect(result.input).not.toBe(input);
    input.nested.title = "Changed";
    expect(
      (host.inspection.rpcCalls[0] ?? missingValue("Expected host.inspection.rpcCalls[0]")).input,
    ).toEqual({ nested: { title: "Original" } });
    host.lifecycle.rerender("all?task=BENCH-2");
    await waitFor(() => expect(container.textContent).toBe("connected"));
    // Wait for normal React effects, not a host-injected act/flush.
    await waitFor(async () => {
      received.length = 0;
      await host.behavior.emitRealtime("tasks:changed", { taskId: "owned" });
      expect(received).toEqual([{ payload: { taskId: "owned" }, subPath: "all?task=BENCH-2" }]);
    });
    host.behavior.setRealtimeConnectionState("reconnecting");
    await waitFor(() => expect(read().connection).toBe("reconnecting"));
    const pending = read().rpc.call("pending", null);
    const rejected = expect(pending).rejects.toThrow("disposed");
    const previousCount = received.length;
    host.dispose();
    resolve({ late: true });
    await rejected;
    await expect(host.behavior.emitRealtime("tasks:changed", {})).rejects.toThrow("disposed");
    expect(received).toHaveLength(previousCount);
    expect(() => host.behavior.setRealtimeConnectionState("connected")).toThrow("disposed");
  });
  it("delivers accepted routes after the actual pending-save transition commit settles", async () => {
    const { host, container } = setup();
    const transition = createSafeTaskTransition();
    const editor = createTaskEditSession("BENCH-1", {
      save: () => Promise.resolve({ ok: true }),
      schedule: () => () => {},
    });
    transition.register(editor);
    const errors: string[] = [];
    const accepted: string[] = [];
    let navigate: ReturnType<typeof useBbNavigate>;
    const Consumer = ({ subPath }: { subPath: string; ticketVisible: boolean }) => {
      const navigation = useBbNavigate();
      useLayoutEffect(() => {
        navigate = navigation;
      }, [navigation]);
      const previous = useRef(subPath);
      useLayoutEffect(() => {
        if (previous.current === subPath) {
          return;
        }
        previous.current = subPath;
        try {
          void transition.request(() => accepted.push(subPath));
        } catch (error) {
          errors.push((error as Error).message);
        }
      }, [subPath]);
      return <output>{subPath}</output>;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(container.textContent).toBe("all"));
    editor.stage({ title: "Owned draft" });
    expect(
      await transition.request(() =>
        (navigate ?? missingValue("Expected navigate")).toPluginPanel("tasks", {
          subPath: "all?task=BENCH-2",
        }),
      ),
    ).toBe(true);
    await waitFor(() => expect(container.textContent).toBe("all?task=BENCH-2"));
    expect(errors).toEqual([]);
    expect(accepted).toEqual(["all?task=BENCH-2"]);
  });

  it("preserves each accepted route in FIFO order without remounting, and revokes queued delivery on disposal", async () => {
    const { host, container } = setup();
    const visited: string[] = [];
    let mounts = 0;
    const Consumer = ({ subPath }: { subPath: string; ticketVisible: boolean }) => {
      useLayoutEffect(() => {
        mounts += 1;
      }, []);
      useLayoutEffect(() => {
        visited.push(subPath);
      }, [subPath]);
      return <output>{subPath}</output>;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(container.textContent).toBe("all"));
    host.lifecycle.rerender("one");
    host.lifecycle.rerender("two");
    host.lifecycle.rerender("three");
    await waitFor(() => expect(visited).toEqual(["all", "one", "two", "three"]));
    expect(mounts).toBe(1);
    expect(host.inspection.routePublications).toEqual(["one", "two", "three"]);
    vi.useFakeTimers();
    host.lifecycle.rerender("revoked");
    host.dispose();
    vi.runAllTimers();
    expect(host.inspection.routePublications).toEqual(["one", "two", "three"]);
    expect(container.textContent).toBe("");
  });

  it("keeps the actual failed-save origin and draft, and delivers the destination only after explicit retry", async () => {
    const { host, container } = setup();
    const transition = createSafeTaskTransition();
    const save = vi
      .fn()
      .mockResolvedValueOnce({ errorMessage: "Owned failure", ok: false })
      .mockResolvedValue({ ok: true });
    const editor = createTaskEditSession("origin-task", { save, schedule: () => () => {} });
    transition.register(editor);
    const origins: string[] = [];
    transition.onPendingTransition(() => {
      origins.push(editor.taskId);
    });
    let navigate: ReturnType<typeof useBbNavigate>;
    const Consumer = ({ subPath }: { subPath: string; ticketVisible: boolean }) => {
      const navigation = useBbNavigate();
      useLayoutEffect(() => {
        navigate = navigation;
      }, [navigation]);
      return <output>{subPath}</output>;
    };
    host.lifecycle.mount(container, Consumer);
    await waitFor(() => expect(container.textContent).toBe("all"));
    editor.stage({ title: "Origin draft" });
    expect(
      await transition.request(() =>
        (navigate ?? missingValue("Expected navigate")).toPluginPanel("tasks", {
          subPath: "destination",
        }),
      ),
    ).toBe(false);
    expect(container.textContent).toBe("all");
    expect(origins).toEqual(["origin-task"]);
    expect(host.inspection.navigateCalls).toEqual([]);
    expect(editor.getSnapshot()).toMatchObject({
      draft: { title: "Origin draft" },
      error: "Owned failure",
      pending: true,
    });
    expect(await transition.retry()).toBe(true);
    await waitFor(() => expect(container.textContent).toBe("destination"));
    expect(save.mock.calls).toEqual([
      ["origin-task", { title: "Origin draft" }],
      ["origin-task", { title: "Origin draft" }],
    ]);
    expect(host.inspection.routePublications).toEqual(["destination"]);
  });
});
