import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../test-fixtures.js";

const app = await loadPluginApp(() => import("../app"));
export const panel = app.navPanels[0] ?? missingValue("Missing fixture value");
export const ticketRegistration =
  app.tabs.find(
    (tab): tab is Extract<typeof tab, { context: { kind: "nav-panel" }; availability: "fixed" }> =>
      tab.id === "ticket" &&
      tab.availability === "fixed" &&
      tab.context.kind === "nav-panel" &&
      tab.context.panelId === "tasks",
  ) ?? missingValue("Missing fixture value");
const TasksPage = panel.component;
export const Panel = ({
  subPath,
  ticketVisible = true,
}: {
  subPath: string;
  ticketVisible?: boolean;
}) => {
  const Ticket = ticketRegistration.component;
  return (
    <>
      <TasksPage subPath={subPath} />
      {ticketVisible && <Ticket subPath={subPath} />}
    </>
  );
};
export const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: "01HZZZZZZZZZZZZZZZZZZZZZP1",
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 4,
  prefix: "TSK",
};
export const tasks = [1, 2, 3].map((n) =>
  makeTask({
    description: `Description ${n}`,
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${n}`,
    key: `TSK-${n}`,
    number: n,
    projectId: project.id,
    title: `Title ${n}`,
  }),
);
export const panelSize = { width: 1000 };
export const registerWorkspaceTestLifecycle = function registerWorkspaceTestLifecycle() {
  beforeEach(() => {
    panelSize.width = 1000;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function clientWidth(
      this: HTMLElement,
    ) {
      return this.tagName === "MAIN" ? panelSize.width : 0;
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
};
export const setup = function setup(
  subPath = "all",
  overrides: Record<string, (raw: unknown) => unknown> = {},
  { nativeTab = true, openTab = () => true }: { nativeTab?: boolean; openTab?: () => boolean } = {},
) {
  const slot = renderSlot(
    { ...panel, component: nativeTab ? Panel : TasksPage },
    { subPath },
    {
      experimental_panel: { openTab },
      rpc: {
        getTask: () => ({ task: null }),
        getTaskByKey: (raw) => ({
          task: tasks.find((t) => t.key === rpcInput(raw).taskKey) ?? null,
        }),
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [project] }),
        listTaskDependencies: () => ({ blockers: [], blocking: [] }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) => ({
          nextCursor: null,
          tasks: rpcInput(raw).parentTaskId ? [] : tasks,
        }),
        ...overrides,
      },
    },
  );
  return Object.assign(slot, { nativeTab });
};
// The SDK records navigation; only the host delivers accepted subpath props.
export const acceptNavigation = async function acceptNavigation(slot: ReturnType<typeof setup>) {
  const call = slot.inspection.navigateCalls.at(-1);
  expect(call?.method).toBe("toPluginPanel");
  if (call?.method !== "toPluginPanel") {
    throw new Error("Expected navigation");
  }
  const Component = slot.nativeTab ? Panel : TasksPage;
  slot.lifecycle.rerender(<Component subPath={call.options?.subPath ?? ""} />);
  await act(() => Promise.resolve());
};
export const row = (slot: ReturnType<typeof setup>, n: number) =>
  slot.getByRole("button", { name: `Open TSK-${n}: Title ${n}` });
export const select = async function select(slot: ReturnType<typeof setup>, n: number) {
  const before = slot.inspection.navigateCalls.length;
  fireEvent.click(row(slot, n));
  await waitFor(() => expect(slot.inspection.navigateCalls.length).toBeGreaterThan(before));
  await acceptNavigation(slot);
  await slot.findByRole("textbox", { name: "Task title" });
};
export const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
export const readyDescription = async function readyDescription(slot: ReturnType<typeof setup>) {
  await waitFor(() =>
    expect(slot.container.querySelectorAll('.tiptap[contenteditable="true"]')).toHaveLength(1),
  );
};
export const edit = async function edit(slot: ReturnType<typeof setup>, text: string, index = 0) {
  await readyDescription(slot);
  await act(() =>
    Promise.try(() => {
      const editor =
        slot.container.querySelectorAll<HTMLElement>(' .tiptap[contenteditable="true"]')[index] ??
        missingValue("Missing fixture value");
      editor.innerHTML = `<p>${text}</p>`;
      fireEvent.input(editor);
    }),
  );
};
