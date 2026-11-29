// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { rpcInput } from "../../test-fixtures.js";
import { app, project } from "./manage.test-support.js";

const { describePresetEnvironment, savePresetDraft } = await import("./preset-dialog.js");

afterEach(cleanup);

const MACHINES = [{ id: "mach_1", name: "Sawyer Air" }];

const presetRow = function presetRow(overrides: Record<string, unknown> = {}) {
  return {
    baseBranch: "main",
    builtin: false,
    createdAt: "2026-07-15T00:00:00.000Z",
    environmentKind: "new-worktree",
    id: "01HZZZZZZZZZZZZZZZZZZZZZE1",
    instructions: "",
    machineId: "mach_1",
    modelId: "claude-sonnet-5",
    name: "FB3 BE live worktree",
    permissionMode: "accept-edits",
    providerId: "claude-code",
    reasoningLevel: "medium",
    serviceTier: null,
    ...overrides,
  };
};

describe("describePresetEnvironment", () => {
  it("summarizes worktree presets and falls back to defaults and raw ids", () => {
    expect(describePresetEnvironment(presetRow() as never, MACHINES)).toBe(
      "Worktree · main · Sawyer Air",
    );
    expect(
      describePresetEnvironment(
        presetRow({ baseBranch: null, machineId: null }) as never,
        MACHINES,
      ),
    ).toBe("Worktree · default · default");
    expect(
      describePresetEnvironment(presetRow({ machineId: "mach_gone" }) as never, MACHINES),
    ).toBe("Worktree · main · mach_gone");
    expect(
      describePresetEnvironment(
        presetRow({ environmentKind: "project-default" }) as never,
        MACHINES,
      ),
    ).toBe("Project default");
  });
});

const captureRpc = function captureRpc() {
  const calls: { method: string; input: unknown }[] = [];
  const rpc = {
    call: (method: string, input: unknown) => {
      calls.push({ input, method });
      return Promise.resolve({});
    },
  };
  return { calls, rpc: rpc as never };
};

describe("savePresetDraft", () => {
  const draft = {
    baseBranch: " main ",
    environmentKind: "new-worktree",
    instructions: "",
    machineId: "mach_1",
    modelId: "claude-sonnet-5",
    name: "FB3",
    permissionMode: "accept-edits",
    providerId: "claude-code",
    reasoningLevel: "medium",
    serviceTier: undefined,
  } as const;

  it.each([null, presetRow() as never])(
    "rejects unsupported picker reasoning before create/update RPC, editing=%s",
    async (editing) => {
      const { calls, rpc } = captureRpc();
      await expect(
        savePresetDraft(rpc, editing, { ...draft, reasoningLevel: "provider-specific" }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  it("sends trimmed worktree targets on create", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, null, draft);
    expect(calls).toHaveLength(1);
    expect((calls[0] ?? missingValue("Expected calls[0]")).method).toBe("createPreset");
    expect((calls[0] ?? missingValue("Expected calls[0]")).input).toMatchObject({
      baseBranch: "main",
      environmentKind: "new-worktree",
      machineId: "mach_1",
    });
  });

  it("nulls stale targets when the kind is project-default", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, presetRow() as never, {
      ...draft,
      environmentKind: "project-default",
    });
    expect((calls[0] ?? missingValue("Expected calls[0]")).method).toBe("updatePreset");
    expect((calls[0] ?? missingValue("Expected calls[0]")).input).toMatchObject({
      baseBranch: null,
      environmentKind: "project-default",
      machineId: null,
      presetId: presetRow().id,
    });
  });

  it("maps empty worktree targets to nulls (defaults)", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, null, {
      ...draft,
      baseBranch: "",
      machineId: "",
    });
    expect((calls[0] ?? missingValue("Expected calls[0]")).input).toMatchObject({
      baseBranch: null,
      environmentKind: "new-worktree",
      machineId: null,
    });
  });
});

const renderManagePresets = function renderManagePresets(
  presets: unknown[],
  rpcOverrides: Record<string, unknown> = {},
) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "manage" },
    {
      rpc: {
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listMachines: () => ({ machines: MACHINES }),
        listPresets: () => ({ presets }),
        listProjects: () => ({ projects: [project] }),
        listTasks: () => ({ tasks: [] }),
        sidebarSummary: () => ({ projects: [] }),
        ...rpcOverrides,
      },
    },
  );
};

describe("PresetDialog environment section", () => {
  it("shows the environment column and hydrates a worktree preset", async () => {
    const slot = renderManagePresets([presetRow({ reasoningLevel: "ultra" })]);
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
    await slot.findByText("Worktree · main · Sawyer Air");
    fireEvent.click(slot.getByRole("button", { name: "Edit preset FB3 BE live worktree" }));
    const branch = (await slot.findByLabelText("Base branch")) as HTMLInputElement;
    expect(branch.value).toBe("main");
    expect(branch.placeholder).toBe("project default base — leave empty");
    expect(slot.getByLabelText("Machine")).toBeDefined();
    await waitFor(() =>
      expect((slot.getByLabelText("Reasoning level") as HTMLInputElement).value).toBe("ultra"),
    );
    expect(slot.getByTestId("bb-provider-model-picker").dataset.routingKind).toBe("host");
    expect(slot.getByTestId("bb-provider-model-picker").dataset.routingId).toBe("mach_1");
    expect(slot.getByTestId("bb-permission-mode-picker").dataset.align).toBe("start");
  });

  it("hides worktree fields for project-default presets", async () => {
    const slot = renderManagePresets([
      presetRow({
        baseBranch: null,
        environmentKind: "project-default",
        machineId: null,
        name: "Default env",
      }),
    ]);
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
    await slot.findByText("Project default");
    fireEvent.click(slot.getByRole("button", { name: "Edit preset Default env" }));
    await slot.findByLabelText("Execution environment");
    expect(slot.queryByLabelText("Base branch")).toBeNull();
    expect(slot.queryByLabelText("Machine")).toBeNull();
  });

  it.each(["fast", "priority"])(
    "saves the host picker selection with tier %s",
    async (serviceTier) => {
      const updates: Record<string, unknown>[] = [];
      const slot = renderManagePresets([presetRow()], {
        updatePreset: (raw: unknown) => {
          const input = rpcInput(raw);
          updates.push(input);
          return { preset: { ...presetRow(), ...input } };
        },
      });
      fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
      fireEvent.click(
        await slot.findByRole("button", {
          name: "Edit preset FB3 BE live worktree",
        }),
      );

      fireEvent.change(await slot.findByLabelText("Provider ID"), {
        target: { value: "codex" },
      });
      fireEvent.change(slot.getByLabelText("Model"), {
        target: { value: "gpt-5.6-sol" },
      });
      fireEvent.change(slot.getByLabelText("Reasoning level"), {
        target: { value: "high" },
      });
      // The SDK test picker has fixed default/fast options, not a provider catalog.
      const tierPicker = slot.getByLabelText("Service tier") as HTMLSelectElement;
      if (serviceTier === "priority") {
        tierPicker.add(new Option("Priority", serviceTier));
      }
      fireEvent.change(slot.getByLabelText("Service tier"), {
        target: { value: serviceTier },
      });
      fireEvent.click(slot.getByRole("button", { name: "Apply execution selection" }));
      fireEvent.click(slot.getByRole("button", { name: "Save preset" }));

      await waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({
        modelId: "gpt-5.6-sol",
        providerId: "codex",
        reasoningLevel: "high",
        serviceTier,
      });
    },
  );
});
