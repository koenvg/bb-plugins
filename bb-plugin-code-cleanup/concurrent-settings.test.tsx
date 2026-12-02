// @vitest-environment jsdom
import type { PluginSettingsSectionProps } from "@get-bb/plugin-sdk/app";
import "./dialog-test-support";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { ProjectSummary, ProjectState, PromptResult, SettingsContract } from "./rpc";
import plugin from "./server";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

afterEach(cleanup);
const choices = [
  { id: "proj_a", name: "Alpha" },
  { id: "proj_b", name: "Beta" },
];
const state = (projectId: string, prompt: string | null = "Loaded\n"): ProjectState => ({
  effectivePrompt: prompt ?? "Factory",
  enableByDefault: false,
  enabled: false,
  enabledOverride: null,
  projectId,
  prompt,
});
const deferred = function deferred<T>() {
  let resolvePending!: (value: T) => void;
  let rejectPending!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  return { promise, reject: rejectPending, resolve: resolvePending };
};
const mount = async function mount(
  overrides: Partial<PluginRpcTestHandlers<SettingsContract>> = {},
) {
  const app = await loadPluginApp(() => import("./app"));
  return renderSlot<PluginSettingsSectionProps, SettingsContract>(
    app.settingsSections[0],
    {},
    {
      rpc: {
        getProject: ({ projectId }) => state(projectId),
        listProjectSummaries: () =>
          choices.map(({ id, name }) => ({
            enabled: false,
            enabledOverride: null,
            id,
            name,
            promptSource: "custom",
          })),
        listProjects: () => choices,
        setEnablement: ({ projectId, enabledOverride }) => ({
          ...state(projectId),
          enabled: enabledOverride ?? false,
          enabledOverride,
        }),
        setPrompt: ({ projectId, prompt }) => ({
          state: state(projectId, prompt),
          status: "saved",
        }),
        ...overrides,
      },
    },
  );
};
const select = async function select(view: Awaited<ReturnType<typeof mount>>, name = "Alpha") {
  const ui = within(view.container);
  if (ui.queryByRole("dialog")) {
    await userEvent.click(ui.getByRole("button", { name: "Cancel" }));
  }
  await userEvent.click(await ui.findByRole("button", { name: `Edit prompt for ${name}` }));
  await ui.findByRole("textbox");
  return ui;
};
const edit = async function edit(ui: ReturnType<typeof within>, text: string) {
  const editor = ui.getByRole("textbox") as HTMLTextAreaElement;
  await userEvent.clear(editor);
  await userEvent.click(editor);
  await userEvent.paste(text);
  return editor;
};
const setupHost = async function setupHost() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: {
        list: fixtureReply(() => choices.map((p) => ({ ...p, kind: "standard" })) as never),
      },
    },
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const call = host.harness.behavior.callRpc;
  const handlers: PluginRpcTestHandlers<SettingsContract> = {
    getProject: async (input) => (await call("getProject", input)) as ProjectState,
    listProjectSummaries: async (input) =>
      (await call("listProjectSummaries", input)) as ProjectSummary[],
    listProjects: async (input) => (await call("listProjects", input)) as typeof choices,
    setEnablement: async (input) => (await call("setEnablement", input)) as ProjectState,
    setPrompt: async (input) => (await call("setPrompt", input)) as PromptResult,
  };
  return { handlers, host };
};

describe("Settings invalidation and conflict recovery", () => {
  it("keeps two clients current after UI and CLI writes, without replacing a dirty baseline", async () => {
    const { host, handlers } = await setupHost();
    const a = await mount(handlers);
    const b = await mount(handlers);
    const uiA = await select(a);
    const uiB = await select(b);
    await edit(uiA, "Client A\n");
    const draftB = await edit(uiB, "Client B\n");
    await userEvent.click(uiA.getByRole("button", { name: "Save" }));
    expect(uiA.queryByRole("dialog")).toBeNull();
    await select(a);
    const signal = requireFixtureValue(host.harness.inspection.realtimeSignals.at(-1));
    await b.behavior.emitRealtime(signal.channel, signal.payload);
    await uiB.findByText(/Saved settings changed/);
    expect(draftB.value).toBe("Client B\n");
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    await b.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    expect(
      uiB
        .getByRole("switch", { name: "Enable Code Cleanup for Alpha" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await userEvent.click(uiB.getByRole("button", { name: "Save" }));
    await uiB.findByText(/Prompt conflict/);
    expect(b.inspection.rpcCalls.filter((c) => c.method === "setPrompt").at(-1)?.input).toEqual({
      expectedPrompt: null,
      projectId: "proj_a",
      prompt: "Client B\n",
    });
    expect(draftB.value).toBe("Client B\n");
    expect((uiB.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(uiB.getByRole("button", { name: "Reload saved settings" }));
    const cancel = await uiB.findByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(uiB.getByRole("button", { name: "Reload saved settings" }));
    expect(draftB.value).toBe("Client B\n");
    await userEvent.click(uiB.getByRole("button", { name: "Reload saved settings" }));
    await userEvent.click(uiB.getByRole("button", { name: "Discard and reload" }));
    await act(async () => {});
    expect(draftB.value).toBe("Client A\n");
    expect(document.activeElement).toBe(uiB.getByRole("button", { name: "Reload saved settings" }));
    expect(uiB.queryByText(/Prompt conflict/)).toBeNull();
    expect(b.inspection.rpcCalls.filter((c) => c.method === "setPrompt")).toHaveLength(1);
    await host.harness.behavior.runCli(["prompt", "set", "--project", "proj_a", "--text", "CLI\n"]);
    const cliSignal = requireFixtureValue(host.harness.inspection.realtimeSignals.at(-1));
    await a.behavior.emitRealtime(cliSignal.channel, cliSignal.payload);
    await b.behavior.emitRealtime(cliSignal.channel, cliSignal.payload);
    expect((uiA.getByRole("textbox") as HTMLTextAreaElement).value).toBe("CLI\n");
    expect(draftB.value).toBe("CLI\n");
  });

  it("a stale confirmed Reset keeps even a clean draft and needs explicit Reload", async () => {
    const { host, handlers } = await setupHost();
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "Original",
    ]);
    const view = await mount(handlers);
    const ui = await select(view);
    await userEvent.click(ui.getByRole("button", { name: "Reset to plugin default" }));
    await host.harness.behavior.runCli(["prompt", "set", "--project", "proj_a", "--text", "Newer"]);
    await userEvent.click(ui.getByRole("button", { name: "Confirm reset" }));
    await ui.findByText(/Prompt conflict/);
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Original");
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Original");
    expect(
      (ui.getByRole("button", { name: "Reset to plugin default" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "proj_a" }),
    ).toMatchObject({ prompt: "Newer" });
  });

  it("reconnect recovers missed prompt and project/default choices in clean and dirty views", async () => {
    const { host, handlers } = await setupHost();
    const view = await mount(handlers);
    const ui = await select(view);
    const editor = ui.getByRole("textbox") as HTMLTextAreaElement;
    await view.behavior.setRealtimeConnectionState("reconnecting");
    await host.harness.behavior.setSettings({ enableByDefault: true });
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "Missed",
    ]);
    await view.behavior.setRealtimeConnectionState("connected");
    expect(
      ui
        .getByRole("switch", { name: "Enable Code Cleanup for Alpha" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(editor.value).toBe("Missed");
    await edit(ui, "Offline draft");
    await view.behavior.setRealtimeConnectionState("reconnecting");
    await host.harness.behavior.runCli(["disable", "--project", "proj_a"]);
    await host.harness.behavior.runCli(["prompt", "reset", "--project", "proj_a"]);
    await view.behavior.setRealtimeConnectionState("connected");
    expect(
      ui
        .getByRole("switch", { name: "Enable Code Cleanup for Alpha" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    await ui.findByText(/Saved settings changed/);
    expect(editor.value).toBe("Offline draft");
  });

  it("ignores other-project notifications and late same-project read generations", async () => {
    const late = deferred<ProjectState>();
    let reads = 0;
    const view = await mount({
      getProject: ({ projectId }) =>
        (reads += 1) === 2 ? late.promise : state(projectId, `Read ${reads}`),
    });
    const ui = await select(view);
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_b" });
    await view.behavior.emitRealtime("settings.changed", { kind: "invalid" });
    expect(reads).toBe(1);
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await ui.findByText("Refreshing saved settings…");
    await view.behavior.emitRealtime("settings.changed", { kind: "default" });
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Read 3");
    await act(fixtureReply(() => late.resolve(state("proj_a", "Late stale read"))));
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Read 3");
  });

  it("does not replace edits typed during a pending refresh or adopt its prompt precondition", async () => {
    const late = deferred<ProjectState>();
    let reads = 0;
    const view = await mount({
      getProject: ({ projectId }) => ((reads += 1) === 1 ? state(projectId) : late.promise),
    });
    const ui = await select(view);
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await edit(ui, "Typed during refresh");
    await act(fixtureReply(() => late.resolve(state("proj_a", "New saved text"))));
    await ui.findByText(/Saved settings changed/);
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Typed during refresh");
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    expect(view.inspection.rpcCalls.find((c) => c.method === "setPrompt")?.input).toEqual({
      expectedPrompt: "Loaded\n",
      projectId: "proj_a",
      prompt: "Typed during refresh",
    });
  });

  it("invalidates a read started before a write and handles notifications during delayed Save", async () => {
    const oldRead = deferred<ProjectState>();
    const saved = deferred<PromptResult>();
    let reads = 0;
    const view = await mount({
      getProject: ({ projectId }) =>
        (reads += 1) === 2
          ? oldRead.promise
          : state(projectId, reads === 1 ? "Loaded\n" : "Newest"),
      setPrompt: () => saved.promise,
    });
    const ui = await select(view);
    const editor = await edit(ui, "Saved draft");
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    expect(editor.disabled).toBe(true);
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await act(fixtureReply(() => oldRead.resolve(state("proj_a", "Old read"))));
    expect(editor.value).toBe("Saved draft");
    await act(
      fixtureReply(() => saved.resolve({ state: state("proj_a", "Saved draft"), status: "saved" })),
    );
    expect(ui.queryByRole("dialog")).toBeNull();
    await select(view);
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Newest");
    expect(view.inspection.rpcCalls.filter((c) => c.method === "setPrompt")).toHaveLength(1);
  });

  it("keeps a dirty draft on refresh/reload failures and makes retries explicit", async () => {
    let fail = false;
    const view = await mount({
      getProject: ({ projectId }) => {
        if (fail) {
          throw new Error("offline");
        }
        return state(projectId, "Saved value");
      },
    });
    const ui = await select(view);
    const editor = await edit(ui, "Keep on failure");
    fail = true;
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await ui.findByText(/Could not refresh project settings: offline/);
    expect(editor.value).toBe("Keep on failure");
    await userEvent.click(ui.getByRole("button", { name: "Reload saved settings" }));
    await userEvent.click(ui.getByRole("button", { name: "Discard and reload" }));
    await ui.findByText(/Could not refresh project settings: offline/);
    expect(editor.value).toBe("Keep on failure");
    expect(editor.disabled).toBe(false);
    fail = false;
    await userEvent.click(ui.getByRole("button", { name: "Retry project" }));
    expect(editor.value).toBe("Keep on failure");
    await userEvent.click(ui.getByRole("button", { name: "Reload saved settings" }));
    await userEvent.click(ui.getByRole("button", { name: "Discard and reload" }));
    await act(async () => {});
    expect(editor.value).toBe("Saved value");
  });

  it("ignores a late refresh after project selection and old save results after unmount", async () => {
    const late = deferred<ProjectState>();
    let reads = 0;
    const view = await mount({
      getProject: ({ projectId }) =>
        (reads += 1) === 2 ? late.promise : state(projectId, projectId),
    });
    const ui = await select(view);
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await select(view, "Beta");
    await act(fixtureReply(() => late.resolve(state("proj_a", "Late Alpha"))));
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("proj_b");
    const save = deferred<PromptResult>();
    cleanup();
    const old = await mount({ setPrompt: () => save.promise });
    const oldUi = await select(old);
    await edit(oldUi, "Old client draft");
    await userEvent.click(oldUi.getByRole("button", { name: "Save" }));
    old.unmount();
    const fresh = await mount();
    await select(fresh, "Beta");
    await act(
      fixtureReply(() =>
        save.resolve({ state: state("proj_a", "Old client draft"), status: "saved" }),
      ),
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Loaded\n");
    expect(screen.queryByText("Saved prompt for Alpha.")).toBeNull();
  });

  it("freezes the Reset precondition while its confirmation is open", async () => {
    const { host, handlers } = await setupHost();
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "Before dialog",
    ]);
    const view = await mount(handlers);
    const ui = await select(view);
    await userEvent.click(ui.getByRole("button", { name: "Reset to plugin default" }));
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "After dialog",
    ]);
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await userEvent.click(ui.getByRole("button", { name: "Confirm reset" }));
    await ui.findByText(/Prompt conflict/);
    expect(view.inspection.rpcCalls.find((c) => c.method === "setPrompt")?.input).toEqual({
      expectedPrompt: "Before dialog",
      projectId: "proj_a",
      prompt: null,
    });
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "proj_a" }),
    ).toMatchObject({ prompt: "After dialog" });
  });

  it("a failed Save retries with the same loaded precondition, not a newer refresh value", async () => {
    const late = deferred<PromptResult>();
    let reads = 0;
    let writes = 0;
    const view = await mount({
      getProject: ({ projectId }) =>
        state(projectId, (reads += 1) === 1 ? "Loaded\n" : "Changed externally"),
      setPrompt: () => {
        if ((writes += 1) === 1) {
          return late.promise;
        }
        return { state: state("proj_a", "Changed externally"), status: "conflict" };
      },
    });
    const ui = await select(view);
    const editor = await edit(ui, "Retry draft");
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    await view.behavior.emitRealtime("settings.changed", { kind: "project", projectId: "proj_a" });
    await act(fixtureReply(() => late.reject(new Error("lost response"))));
    await ui.findByText(/Could not save: lost response/);
    await ui.findByText(/Saved settings changed/);
    expect(editor.value).toBe("Retry draft");
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    await ui.findByText(/Prompt conflict/);
    expect(
      view.inspection.rpcCalls.filter((c) => c.method === "setPrompt").map((c) => c.input),
    ).toEqual(
      Array(2).fill({ expectedPrompt: "Loaded\n", projectId: "proj_a", prompt: "Retry draft" }),
    );
  });

  it("rejects mismatched read and save targets without replacing the editor", async () => {
    let mismatch = true;
    const view = await mount({
      getProject: ({ projectId }) => state(mismatch ? "proj_b" : projectId),
      setPrompt: () => ({ state: state("proj_b", "Wrong project"), status: "saved" }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit prompt for Alpha" }));
    await screen.findByText(/Project response did not match the selection/);
    expect(screen.queryByRole("textbox")).toBeNull();
    mismatch = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry project" }));
    const ui = within(view.container);
    await ui.findByRole("textbox");
    const editor = await edit(ui, "Correct project draft");
    await userEvent.click(ui.getByRole("button", { name: "Save" }));
    await ui.findByText(/Project response did not match the save target/);
    expect(editor.value).toBe("Correct project draft");
    expect(ui.queryByText("Saved prompt for Alpha.")).toBeNull();
  });

  it("explicit Reload recovers a missed change in a clean editor without a discard dialog", async () => {
    const { host, handlers } = await setupHost();
    const view = await mount(handlers);
    const ui = await select(view);
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "Missed notification",
    ]);
    await userEvent.click(ui.getByRole("button", { name: "Reload saved settings" }));
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Missed notification");
    expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Missed notification");
    expect(ui.queryByRole("button", { name: "Discard and reload" })).toBeNull();
    expect(view.inspection.rpcCalls.filter((c) => c.method.startsWith("set"))).toEqual([]);
  });

  it.each(["failed", "saved"] as const)(
    "successful Reload clears old %s write feedback, but failed Reload keeps it",
    async (outcome) => {
      let failRead = false;
      const view = await mount({
        getProject: ({ projectId }) => {
          if (failRead) {
            throw new Error("Reload offline");
          }
          return state(projectId, "Current saved text");
        },
        setPrompt: ({ projectId, prompt }) => {
          if (outcome === "failed") {
            throw new Error("Save offline");
          }
          return { state: state(projectId, prompt), status: "saved" };
        },
      });
      const ui = await select(view);
      const editor = await edit(ui, "Written draft");
      if (outcome === "failed") {
        await userEvent.click(ui.getByRole("button", { name: "Save" }));
      } else {
        await userEvent.click(ui.getByRole("button", { name: "Reset to plugin default" }));
        await userEvent.click(ui.getByRole("button", { name: "Confirm reset" }));
      }
      const feedback =
        outcome === "failed" ? /Could not save: Save offline/ : /Reset prompt for Alpha/;
      await ui.findByText(feedback);
      const reload = async function reload() {
        await userEvent.click(ui.getByRole("button", { name: "Reload saved settings" }));
        if (outcome === "failed") {
          await userEvent.click(ui.getByRole("button", { name: "Discard and reload" }));
        }
      };
      failRead = true;
      await reload();
      await ui.findByText(/Could not refresh project settings: Reload offline/);
      expect(editor.value).toBe(outcome === "failed" ? "Written draft" : "Factory");
      expect(ui.getByText(feedback)).toBeTruthy();
      failRead = false;
      await reload();
      await act(async () => {});
      expect(editor.value).toBe("Current saved text");
      expect(ui.queryByText(feedback)).toBeNull();
    },
  );
});
