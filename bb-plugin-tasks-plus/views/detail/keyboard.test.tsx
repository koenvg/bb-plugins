// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeAttachment, makeTask, rpcInput } from "../../test-fixtures.js";
import type { Attachment, Label, Task } from "../../shared/contract.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: false,
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
}
window.ResizeObserver ??= NoopResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 9,
  prefix: "TSK",
};
const label = {
  color: "#00f",
  createdAt: "2026-07-15T00:00:00.000Z",
  id: "01HZZZZZZZZZZZZZZZZZZZZZL1",
  name: "frontend",
  projectId: PROJECT_ID,
} as Label;
const preset = {
  baseBranch: null,
  builtin: false,
  createdAt: "2026-07-15T00:00:00.000Z",
  environmentKind: "project-default",
  id: "01HZZZZZZZZZZZZZZZZZZZZZE1",
  instructions: "",
  machineId: null,
  modelId: "claude-sonnet-5",
  name: "Default env",
  permissionMode: "accept-edits",
  providerId: "claude-code",
  reasoningLevel: "medium",
  serviceTier: null,
};

const task = function task(number: number, status: Task["status"]): Task {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `TSK-${number}`,
    number,
    position: number,
    projectId: PROJECT_ID,
    status,
    title: `Title ${number}`,
  });
};

const TASKS = [task(1, "todo"), task(2, "todo"), task(3, "in_progress")];

const render = function render(
  taskKey: string,
  {
    presets = [preset],
    calls = [] as string[],
    attachments = [] as Attachment[],
    update = (_input: Record<string, unknown>) => ({ ok: true, task: TASKS[0] }) as unknown,
    delegate = () => ({ ok: true }) as unknown,
    remove = (_input: Record<string, unknown>) => ({ deleted: true, ok: true }) as unknown,
    lookup = (key: unknown) => TASKS.find((entry) => entry.key === key) ?? null,
  } = {},
) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: `task/${taskKey}` },
    {
      rpc: {
        delegate: () => {
          calls.push("delegate");
          return delegate();
        },
        deleteAttachment: (raw) => remove(rpcInput(raw)),
        getTask: () => ({ task: null }),
        getTaskByKey: (raw) => ({
          task: lookup(rpcInput(raw).taskKey),
        }),
        listAttachments: () => ({ attachments }),
        listBbProjects: () => ({ bbProjects: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [label] }),
        listPresets: () => ({ presets }),
        listProjects: () => ({ projects: [project] }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) => {
          const input = rpcInput(raw);
          return {
            nextCursor: null,
            tasks: TASKS.filter(
              (entry) =>
                input.parentTaskId === undefined || entry.parentTaskId === input.parentTaskId,
            ),
          };
        },
        sidebarSummary: () => ({ projects: [] }),
        updateTask: (raw) => {
          calls.push("updateTask");
          return update(rpcInput(raw));
        },
      },
    },
  );
};

const ready = async function ready(slot: ReturnType<typeof render>, position: string) {
  await slot.findByText(position);
};

describe("task detail pager keys", () => {
  it("opens the next task on ]", async () => {
    const slot = render("TSK-1");
    await ready(slot, "1 / 3");
    fireEvent.keyDown(window, { key: "]" });
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-2" },
      path: "tasks",
    });
  });

  it("opens the previous task on [", async () => {
    const slot = render("TSK-2");
    await ready(slot, "2 / 3");
    fireEvent.keyDown(window, { key: "[" });
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-1" },
      path: "tasks",
    });
  });

  it("stays on the last task on ] and on the first task on [", async () => {
    const last = render("TSK-3");
    await ready(last, "3 / 3");
    fireEvent.keyDown(window, { key: "]" });
    expect(last.navigateCalls).toEqual([]);
    cleanup();

    const first = render("TSK-1");
    await ready(first, "1 / 3");
    fireEvent.keyDown(window, { key: "[" });
    expect(first.navigateCalls).toEqual([]);
  });
});

const ignoreUnstartedDispatch = () => {};
describe("task detail property keys", () => {
  it("opens one status menu on s", async () => {
    const slot = render("TSK-1");
    await ready(slot, "1 / 3");
    fireEvent.keyDown(window, { key: "s" });
    const menus = await slot.findAllByRole("menu");
    expect(menus).toHaveLength(1);
    expect((menus[0] ?? missingValue("Expected menus[0]")).textContent).toContain("In Review");
  });

  it("opens one priority menu on p", async () => {
    const slot = render("TSK-1");
    await ready(slot, "1 / 3");
    fireEvent.keyDown(window, { key: "p" });
    const menus = await slot.findAllByRole("menu");
    expect(menus).toHaveLength(1);
    expect((menus[0] ?? missingValue("Expected menus[0]")).textContent).toContain("Urgent");
  });

  it("opens the labels picker on l", async () => {
    const slot = render("TSK-1");
    await ready(slot, "1 / 3");
    fireEvent.keyDown(window, { key: "l" });
    expect(await slot.findByRole("option", { name: "frontend" })).toBeDefined();
  });

  it("opens the dispatch preset menu on d without dispatching", async () => {
    const calls: string[] = [];
    const slot = render("TSK-1", { calls });
    await ready(slot, "1 / 3");
    await waitFor(() => expect(slot.getAllByText("Default env").length).toBeGreaterThan(0));
    fireEvent.keyDown(window, { key: "d" });
    const menu = await slot.findByRole("menu");
    expect(menu.textContent).toContain("Dispatch with preset");
    expect(calls).toEqual([]);
  });

  it("does not open the preset menu later when d was pressed during a dispatch", async () => {
    let finish: (value: unknown) => void = ignoreUnstartedDispatch;
    const slot = render("TSK-1", {
      delegate: () =>
        (() => {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          try {
            finish = resolve;
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })(),
    });
    await ready(slot, "1 / 3");
    const [dispatchButton] = await slot.findAllByRole("button", {
      name: "Default env",
    });
    fireEvent.click(dispatchButton ?? missingValue("Expected dispatchButton"));
    await slot.findAllByText("Dispatching…");
    fireEvent.keyDown(window, { key: "d" });
    finish({ ok: true });
    await waitFor(() => expect(slot.queryAllByText("Dispatching…")).toHaveLength(0));
    expect(slot.queryByRole("menu")).toBeNull();
  });

  it("ignores d when there are no presets", async () => {
    const slot = render("TSK-1", { presets: [] });
    await ready(slot, "1 / 3");
    await slot.findAllByText("Add a preset…");
    fireEvent.keyDown(window, { key: "d" });
    expect(slot.queryByRole("menu")).toBeNull();
  });
});

describe("task detail comment key", () => {
  it("leaves m inactive and protects description typing", async () => {
    const slot = render("TSK-1");
    await ready(slot, "1 / 3");
    const focus = document.activeElement;
    fireEvent.keyDown(window, { key: "m" });
    expect(document.activeElement).toBe(focus);
    expect(slot.queryByRole("region", { name: "Activity" })).toBeNull();
    const description =
      slot.container.querySelector<HTMLElement>('.tiptap[contenteditable="true"]') ??
      missingValue("Expected a non-null value");
    description.focus();
    fireEvent.keyDown(description, { key: "c" });
    expect(slot.queryByRole("dialog")).toBeNull();
  });
});

describe("Markdown dialog in the full Tasks app", () => {
  it.each([false, true])(
    "preserves editor, title and description edits, route, scroll and workflow with isolated keys, compact=%s",
    async (compact) => {
      const nativeMedia = window.matchMedia;
      vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
        ...nativeMedia(query),
        matches: compact && query.includes("max-width: 767px"),
      }));
      const attachment: Attachment = {
        createdAt: "2026-07-20T00:00:00.000Z",
        fileName: "investigation.MD",
        id: "attachment-generic",
        isImage: false,
        mime: "application/octet-stream",
        sizeBytes: 14,
        taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id,
      };
      const fetch = vi.fn(() =>
        Promise.try(() =>
          Response.json({
            attachmentId: attachment.id,
            byteSize: 14,
            fileName: attachment.fileName,
            text: "# Investigation".slice(0, 14),
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const calls: string[] = [];
      const updates: Record<string, unknown>[] = [];
      let saved = { ...(TASKS[0] ?? missingValue("Expected TASKS[0]")) };
      const { promise: saveGate, resolve: resolveSaveGate } = Promise.withResolvers<undefined>();
      const finishSave = () => {
        resolveSaveGate(undefined);
      };
      const slot = render("TSK-1", {
        attachments: [attachment],
        calls,
        lookup: () => saved,
        update: async (input) => {
          updates.push(input);
          await saveGate;
          saved = { ...saved, ...input };
          return { ok: true, task: saved };
        },
      });
      await ready(slot, "1 / 3");
      const description =
        slot.container.querySelector<HTMLElement>('.tiptap[contenteditable="true"]') ??
        missingValue("Expected a non-null value");
      const title = slot.getByRole("textbox", { name: "Task title" });
      const status = slot.getAllByRole("button", { name: "Todo" });
      const priority = slot.getAllByRole("button", { name: "No priority" });
      fireEvent.change(title, { target: { value: "Edited investigation title" } });
      await act(() =>
        Promise.try(() => {
          description.innerHTML = "<p>Unfinished task draft</p>";
          fireEvent.input(description);
        }),
      );
      await waitFor(() => {
        expect(updates).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id,
              title: "Edited investigation title",
            }),
            expect.objectContaining({
              description: "Unfinished task draft",
              taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id,
            }),
          ]),
        );
      });
      const scroll =
        description.closest<HTMLElement>('[class*="overflow-y-auto"], [class*="overflow-auto"]') ??
        missingValue("Expected a non-null value");
      if (!scroll) {
        throw new Error("Task scroll region is missing");
      }
      scroll.scrollTop = 170;
      const expectTaskUnchanged = () => {
        expect(slot.container.querySelector('.tiptap[contenteditable="true"]')).toBe(description);
        expect(slot.container.querySelector('[aria-label="Task title"]')).toBe(title);
        expect(title).toHaveProperty("value", "Edited investigation title");
        expect(description.textContent).toBe("Unfinished task draft");
        expect(status.map((control) => control.textContent)).toEqual(["Todo", "Todo"]);
        expect(priority.map((control) => control.textContent)).toEqual([
          "No priority",
          "No priority",
        ]);
        expect(scroll.scrollTop).toBe(170);
        expect(slot.navigateCalls).toEqual([]);
        expect(calls.every((method) => method === "updateTask")).toBe(true);
        expect(
          updates.every((input) =>
            Object.keys(input).every((key) => ["taskId", "title", "description"].includes(key)),
          ),
        ).toBe(true);
        expect(slot.getByText("1 / 3").textContent).toBe("1 / 3");
      };
      const trigger = await slot.findByRole("button", { name: "investigation.MD" });
      await Array.fromAsync(["Close", "Escape"], async (dismissal) => {
        trigger.focus();
        fireEvent.click(trigger);
        const dialog = await slot.findByRole("dialog", { name: "investigation.MD" });
        await slot.findByRole("heading", { level: 1, name: "Investigatio" });
        expectTaskUnchanged();
        for (const key of ["]", "[", "s", "p", "l", "d", "m"]) {
          fireEvent.keyDown(dialog, { key });
        }
        fireEvent.click(slot.getByRole("button", { name: "Raw" }));
        expect(slot.getByLabelText("Raw Markdown").textContent).toBe("# Investigatio");
        expectTaskUnchanged();
        fireEvent.click(slot.getByRole("button", { name: "Preview" }));
        expectTaskUnchanged();
        if (dismissal === "Close") {
          fireEvent.click(slot.getByRole("button", { name: "Close" }));
        } else {
          fireEvent.keyDown(dialog, { key: "Escape" });
        }
        await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
        await waitFor(() => expect(document.activeElement).toBe(trigger));
        expectTaskUnchanged();
      });
      expect(fetch.mock.calls.length).toBe(2);
      await act(() => Promise.try(() => finishSave()));
      expectTaskUnchanged();
      await act(() =>
        Promise.try(() => {
          description.innerHTML = "<p>Continued task draft</p>";
          fireEvent.input(description);
        }),
      );
      await waitFor(() =>
        expect(updates).toContainEqual({
          description: "Continued task draft",
          taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id,
        }),
      );
      expect(description.textContent).toBe("Continued task draft");
      expect(title).toHaveProperty("value", "Edited investigation title");
      trigger.focus();
      fireEvent.keyDown(window, { key: "s" });
      const statusOption = await slot.findByText("In Review");
      expect(statusOption.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull();
    },
  );
  it.each([true, false])(
    "settles asynchronous removal before closing a concurrently opened preview, success=%s",
    async (success) => {
      const attachment: Attachment = {
        ...makeAttachment((TASKS[0] ?? missingValue("Expected TASKS[0]")).id, "pending.md"),
        mime: "application/octet-stream",
      };
      const attachments = [attachment];
      let finishRemoval!: (result: unknown) => void;
      let finishPreview!: (response: Response) => void;
      let signal!: AbortSignal;
      const removals: Record<string, unknown>[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((_url, options) => {
          ({ signal } = options);
          {
            const { promise, resolve } = Promise.withResolvers<Response>();
            finishPreview = resolve;
            return promise;
          }
        }),
      );
      const slot = render("TSK-1", {
        attachments,
        remove: (input) => {
          removals.push(input);
          {
            const { promise, resolve } = Promise.withResolvers<unknown>();
            finishRemoval = resolve;
            return promise;
          }
        },
      });
      await ready(slot, "1 / 3");
      fireEvent.click(await slot.findByLabelText("Remove pending.md"));
      fireEvent.click(await slot.findByRole("button", { name: "Remove" }));
      await waitFor(() =>
        expect(removals).toEqual([
          {
            attachmentId: attachment.id,
            removeDescriptionReferences: true,
          },
        ]),
      );
      fireEvent.click(slot.getByRole("button", { name: "pending.md" }));
      const byRole = await slot.findByRole("dialog", { name: "pending.md" });
      expect(byRole.textContent).toContain("Loading Markdown preview…");
      expect(signal.aborted).toBe(false);
      await act(() =>
        Promise.try(() => {
          if (success) {
            attachments.splice(0);
          }
          finishRemoval(
            success
              ? { deleted: true, ok: true }
              : { error: { code: "internal", message: "Disk is read-only" }, ok: false },
          );
        }),
      );
      if (success) {
        await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
        expect(signal.aborted).toBe(true);
        await waitFor(() => expect(slot.queryByRole("button", { name: "pending.md" })).toBeNull());
        await waitFor(() =>
          expect(document.activeElement).toBe(slot.getByRole("button", { name: "Attach file" })),
        );
      } else {
        const byText = await slot.findByText("Disk is read-only");
        expect(byText.textContent).toBe("Disk is read-only");
        expect(slot.getByRole("dialog", { name: "pending.md" }).textContent).toContain(
          "Loading Markdown preview…",
        );
        expect(signal.aborted).toBe(false);
      }
      await act(() =>
        Promise.try(() =>
          finishPreview(
            Response.json({
              attachmentId: attachment.id,
              byteSize: 14,
              fileName: "pending.md",
              text: "# Still usable",
            }),
          ),
        ),
      );
      if (success) {
        expect(slot.queryByRole("dialog")).toBeNull();
        expect(slot.queryByRole("heading", { name: "Still usable" })).toBeNull();
        expect(document.activeElement).toBe(slot.getByRole("button", { name: "Attach file" }));
      } else {
        const byRole2 = await slot.findByRole("heading", { level: 1, name: "Still usable" });
        expect(byRole2.textContent).toBe("Still usable");
        expect(slot.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
          `/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=${attachment.id}`,
        );
        fireEvent.click(slot.getByRole("button", { name: "Close" }));
        expect(slot.getByRole("button", { name: "pending.md" }).textContent).toContain(
          "pending.md",
        );
        expect((slot.getByLabelText("Remove pending.md") as HTMLButtonElement).disabled).toBe(
          false,
        );
      }
      expect(slot.navigateCalls).toEqual([]);
    },
  );
});
