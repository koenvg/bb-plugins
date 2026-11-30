// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { tasksRpcContract, Project, Task } from "../../shared/contract.js";
import { TASKS_PAGE_MAX_LIMIT } from "../../shared/pagination.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import { COMPACT_VIEWPORT_QUERY } from "../../components/ui/hooks/use-compact-viewport.js";
import { app, project } from "./manage.test-support.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type DeleteResult = ReturnType<typeof tasksRpcContract.deleteProject.output.parse>;
interface TaskPage {
  tasks: Task[];
  nextCursor?: string | null;
}

const deferred = function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, reject, resolve };
};

const setup = function setup() {
  const state = {
    projects: [
      { ...project, name: "Home Lab", prefix: "HOME" },
      { ...project, id: "01HZZZZZZZZZZZZZZZZZZZZZP2", name: "Work", prefix: "WORK" },
    ],
  };
  const handlers: {
    projects: () => { projects: Project[] } | Promise<{ projects: Project[] }>;
    tasks: (input: Record<string, unknown>) => TaskPage | Promise<TaskPage>;
    remove: (input: Record<string, unknown>) => DeleteResult | Promise<DeleteResult>;
    save: (input: Record<string, unknown>) => { project: Project } | Promise<{ project: Project }>;
  } = {
    projects: () => ({ projects: state.projects.map((row) => ({ ...row })) }),
    remove: (input) => {
      state.projects = state.projects.filter((row) => row.id !== input.projectId);
      return { deleted: true, ok: true };
    },
    save: (input) => ({
      project: {
        ...(state.projects.find((row) => row.id === input.projectId) ??
          missingValue("Expected a non-null value")),
        name: String(input.name),
      },
    }),
    tasks: () => ({ tasks: [] }),
  };
  const slot = renderSlot(
    app.navPanels[0] ?? missingValue("Expected a non-null value"),
    { subPath: "manage" },
    {
      rpc: {
        deleteProject: (raw: unknown) => handlers.remove(rpcInput(raw)),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => handlers.projects(),
        listTasks: (raw: unknown) => handlers.tasks(rpcInput(raw)),
        sidebarSummary: () => ({ projects: [] }),
        updateProject: (raw: unknown) => handlers.save(rpcInput(raw)),
      },
    },
  );
  return {
    calls: (method: string) => slot.inspection.rpcCalls.filter((call) => call.method === method),
    handlers,
    slot,
    state,
  };
};

const load = async function load(env: ReturnType<typeof setup>) {
  fireEvent.mouseDown(env.slot.getByRole("tab", { name: "Projects" }));
  const input = await env.slot.findByRole("textbox", { name: "Project name for HOME" });
  await waitFor(() =>
    expect(env.slot.getByRole("table", { name: "Projects" }).getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
  return input;
};

const open = function open(env: ReturnType<typeof setup>, prefix = "HOME") {
  return Promise.try(() => {
    fireEvent.click(env.slot.getByRole("button", { name: `Delete ${prefix}` }));
    return within(document.body).findByRole("dialog");
  });
};

const confirm = async function confirm(dialog: HTMLElement, prefix = "HOME") {
  const input = within(dialog).getByRole("textbox", { name: `Type ${prefix} to confirm` });
  fireEvent.change(input, { target: { value: prefix } });
  const button = within(dialog).getByRole("button", { name: "Delete project and tasks" });
  await waitFor(() => expect(button).toHaveProperty("disabled", false));
  return { button, input };
};

describe("production project deletion safeguards", () => {
  it("counts every page without status, nesting or active filters, and waits for the final page", async () => {
    const env = setup();
    await load(env);
    const first = deferred<TaskPage>();
    const last = deferred<TaskPage>();
    env.handlers.tasks = (input) => (input.cursor ? last.promise : first.promise);
    const dialog = await open(env);
    const input = within(dialog).getByRole("textbox", { name: "Type HOME to confirm" });
    fireEvent.change(input, { target: { value: "HOME" } });
    const button = within(dialog).getByRole("button", { name: "Delete project and tasks" });
    expect(button).toHaveProperty("disabled", true);
    expect(within(dialog).getByRole("status").textContent).toContain("Counting all tasks");
    await act(() =>
      Promise.try(() => {
        first.resolve({ nextCursor: "second", tasks: [makeTask({ status: "done" })] });
      }),
    );
    await waitFor(() => expect(env.calls("listTasks")).toHaveLength(2));
    expect(button).toHaveProperty("disabled", true);
    expect(env.calls("listTasks").map((call) => call.input)).toEqual([
      { limit: TASKS_PAGE_MAX_LIMIT, projectId: project.id },
      { cursor: "second", limit: TASKS_PAGE_MAX_LIMIT, projectId: project.id },
    ]);
    await act(() =>
      Promise.try(() => {
        last.resolve({
          tasks: [
            makeTask({ id: "child", parentTaskId: "parent", status: "canceled" }),
            makeTask({ id: "grandchild", parentTaskId: "child" }),
          ],
        });
      }),
    );
    await waitFor(() =>
      expect(within(dialog).getByRole("status").textContent).toBe(
        "Delete this project and all 3 tasks? This cannot be undone.",
      ),
    );
    expect(button).toHaveProperty("disabled", false);
    expect(env.calls("deleteProject")).toEqual([]);
  });

  it("announces count failure and permits manual Retry without inventing a zero or deleting", async () => {
    const env = setup();
    await load(env);
    env.handlers.tasks = () => {
      throw new Error("Count unavailable");
    };
    const dialog = await open(env);
    const input = within(dialog).getByRole("textbox", { name: "Type HOME to confirm" });
    fireEvent.change(input, { target: { value: "HOME" } });
    const byRole = await within(dialog).findByRole("alert");
    expect(byRole.textContent).toContain("Count unavailable");
    const button = within(dialog).getByRole("button", { name: "Delete project and tasks" });
    expect(button).toHaveProperty("disabled", true);
    expect(within(dialog).getByRole("status").textContent).not.toContain("0 tasks");
    expect(env.calls("listTasks")).toHaveLength(1);
    const retry = deferred<TaskPage>();
    env.handlers.tasks = () => retry.promise;
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry task count" }));
    expect(button).toHaveProperty("disabled", true);
    await act(() =>
      Promise.try(() => {
        retry.resolve({ tasks: [] });
      }),
    );
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    expect(env.calls("listTasks")).toHaveLength(2);
    expect(env.calls("deleteProject")).toEqual([]);
  });

  it("ignores dismissed count results and resets confirmation when reopened for either identity", async () => {
    const env = setup();
    await load(env);
    const count = deferred<TaskPage>();
    env.handlers.tasks = () => count.promise;
    let dialog = await open(env);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Type HOME to confirm" }), {
      target: { value: "HOME" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    env.handlers.tasks = () => ({ tasks: [] });
    dialog = await open(env, "WORK");
    const workInput = within(dialog).getByRole("textbox", { name: "Type WORK to confirm" });
    expect(workInput).toHaveProperty("value", "");
    await act(() =>
      Promise.try(() => {
        count.resolve({ tasks: Array.from({ length: 42 }, () => makeTask()) });
      }),
    );
    await waitFor(() =>
      expect(within(dialog).getByRole("status").textContent).toContain("all 0 tasks"),
    );
    expect(workInput).toHaveProperty("value", "");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    dialog = await open(env);
    expect(within(dialog).getByRole("textbox", { name: "Type HOME to confirm" })).toHaveProperty(
      "value",
      "",
    );
    expect(env.calls("deleteProject")).toEqual([]);
  });

  it("uses the responsive drawer with Cancel focus, exact confirmation and focus return", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      addEventListener: () => {},
      addListener: () => {},
      dispatchEvent: () => false,
      matches: query === COMPACT_VIEWPORT_QUERY,
      media: query,
      onchange: null,
      removeEventListener: () => {},
      removeListener: () => {},
    }));
    const env = setup();
    const home = await load(env);
    fireEvent.change(home, { target: { value: "Keep drawer draft" } });
    const trigger = env.slot.getByRole("button", { name: "Delete HOME" });
    const dialog = await open(env);
    const cancel = await within(dialog).findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    await confirm(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(home).toHaveProperty("value", "Keep drawer draft");
    expect(env.calls("deleteProject")).toEqual([]);
  });

  it.each(["transport", "domain"])(
    "blocks pending edits, saves, dismissal and duplicate deletion, then retries %s failure manually",
    async (failure) => {
      const env = setup();
      const home = await load(env);
      const work = env.slot.getByRole("textbox", { name: "Project name for WORK" });
      fireEvent.change(home, { target: { value: "Keep home draft" } });
      fireEvent.change(work, { target: { value: "Keep work draft" } });
      const workSave = env.slot.getByRole("button", { name: "Save WORK" });
      const deleteWork = env.slot.getByRole("button", { name: "Delete WORK" });
      const pending = deferred<DeleteResult>();
      env.handlers.remove = () => pending.promise;
      const dialog = await open(env);
      const { input, button } = await confirm(dialog);
      const cancel = within(dialog).getByRole("button", { name: "Cancel" });
      await act(() =>
        Promise.try(() => {
          fireEvent.click(button);
          fireEvent.click(button);
          fireEvent.submit(work.closest("form") ?? missingValue("Expected a non-null value"));
          fireEvent.click(deleteWork);
          fireEvent.click(cancel);
          fireEvent.change(input, { target: { value: "WORK" } });
          fireEvent.change(work, { target: { value: "Changed while pending" } });
          fireEvent.keyDown(dialog, { key: "Escape" });
        }),
      );
      expect(env.calls("deleteProject")).toHaveLength(1);
      expect(env.calls("updateProject")).toEqual([]);
      for (const control of [home, work, input, cancel, workSave, deleteWork, button]) {
        expect(control).toHaveProperty("disabled", true);
      }
      expect(input).toHaveProperty("value", "HOME");
      expect(work).toHaveProperty("value", "Keep work draft");
      expect(within(document.body).getByRole("dialog")).toBe(dialog);
      expect(button.textContent).toBe("Deleting…");
      await act(() =>
        Promise.try(() => {
          if (failure === "transport") {
            pending.reject(new Error("Transport failed"));
          } else {
            pending.resolve({
              error: { code: "project_not_empty", message: "Domain refused deletion" },
              ok: false,
            });
          }
        }),
      );
      const byRole = await within(dialog).findByRole("alert");
      expect(byRole.textContent).toContain(
        failure === "transport" ? "Transport failed" : "Domain refused deletion",
      );
      expect(home).toHaveProperty("value", "Keep home draft");
      expect(input).toHaveProperty("value", "HOME");
      expect(cancel).toHaveProperty("disabled", false);
      expect(env.calls("deleteProject")).toHaveLength(1);
      env.handlers.remove = (payload) => {
        env.state.projects = env.state.projects.filter((row) => row.id !== payload.projectId);
        return { deleted: true, ok: true };
      };
      fireEvent.click(button);
      await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
      expect(env.calls("deleteProject")).toHaveLength(2);
      expect(work).toHaveProperty("value", "Keep work draft");
    },
  );

  it("excludes delete activation while a save holds the synchronous table lock", async () => {
    const env = setup();
    const home = await load(env);
    const trigger = env.slot.getByRole("button", { name: "Delete WORK" });
    const save = deferred<{ project: Project }>();
    env.handlers.save = () => save.promise;
    fireEvent.change(home, { target: { value: "Pending save" } });
    await act(() =>
      Promise.try(() => {
        fireEvent.submit(home.closest("form") ?? missingValue("Expected a non-null value"));
        fireEvent.click(trigger);
      }),
    );
    expect(env.calls("updateProject")).toHaveLength(1);
    expect(env.calls("deleteProject")).toEqual([]);
    expect(within(document.body).queryByRole("dialog")).toBeNull();
    await act(() =>
      Promise.try(() => {
        save.resolve({
          project: {
            ...(env.state.projects[0] ?? missingValue("Expected a non-null value")),
            name: "Pending save",
          },
        });
      }),
    );
    await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  });

  it.each(["loading", "failure", "removed"])(
    "prevents a confirmed deletion when the inventory becomes %s",
    async (state) => {
      const env = setup();
      await load(env);
      const dialog = await open(env);
      const { button } = await confirm(dialog);
      const read = deferred<{ projects: Project[] }>();
      env.handlers.projects = () => read.promise;
      await env.slot.emitRealtime("projects:changed", {});
      if (state === "failure") {
        await act(() =>
          Promise.try(() => {
            read.reject(new Error("Inventory unavailable"));
          }),
        );
      }
      if (state === "removed") {
        await act(() =>
          Promise.try(() => {
            read.resolve({
              projects: [env.state.projects[1] ?? missingValue("Expected a non-null value")],
            });
          }),
        );
      }
      await waitFor(() => expect(button).toHaveProperty("disabled", true));
      fireEvent.click(button);
      expect(env.calls("deleteProject")).toEqual([]);
      if (state === "loading") {
        await act(() =>
          Promise.try(() => {
            read.resolve({ projects: env.state.projects });
          }),
        );
      }
    },
  );
  it("retains the delete lock and confirmation through Manage-tab transitions", async () => {
    const env = setup();
    await load(env);
    const work = env.slot.getByRole("textbox", { name: "Project name for WORK" });
    const labels = env.slot.getByRole("tab", { name: "Labels" });
    const projects = env.slot.getByRole("tab", { name: "Projects" });
    const deletion = deferred<DeleteResult>();
    env.handlers.remove = () => deletion.promise;
    let dialog = await open(env);
    const { button } = await confirm(dialog);
    fireEvent.click(button);
    fireEvent.mouseDown(labels);
    expect(env.slot.queryByRole("table", { name: "Projects" })).toBeNull();
    fireEvent.mouseDown(projects);
    dialog = await within(document.body).findByRole("dialog");
    expect(within(dialog).getByRole("textbox", { name: "Type HOME to confirm" })).toHaveProperty(
      "value",
      "HOME",
    );
    expect(work).toHaveProperty("disabled", true);
    fireEvent.submit(work.closest("form") ?? missingValue("Expected a non-null value"));
    expect(env.calls("updateProject")).toEqual([]);
    expect(env.calls("deleteProject")).toHaveLength(1);
    await act(() =>
      Promise.try(() => {
        deletion.reject(new Error("Transition fixture failure"));
      }),
    );
    await within(dialog).findByRole("alert");
    expect(work).toHaveProperty("disabled", false);
    expect(within(dialog).getByRole("textbox", { name: "Type HOME to confirm" })).toHaveProperty(
      "value",
      "HOME",
    );
  });

  it("reports an already absent project without claiming this request deleted it", async () => {
    const env = setup();
    await load(env);
    env.handlers.remove = () => ({ deleted: false, ok: true });
    env.handlers.projects = () => ({
      projects: [env.state.projects[1] ?? missingValue("Expected a non-null value")],
    });
    const dialog = await open(env);
    const { button } = await confirm(dialog);
    fireEvent.click(button);
    await env.slot.findByText("Home Lab (HOME) is already absent.");
    expect(env.slot.queryByText(/^Deleted /u)).toBeNull();
    expect(env.slot.queryByRole("textbox", { name: "Project name for HOME" })).toBeNull();
    expect(env.calls("listProjects").length).toBeGreaterThan(1);
  });

  it("keeps a confirmed removal through stale reads and a failed refresh, then preserves other drafts on Retry", async () => {
    const env = setup();
    await load(env);
    const work = env.slot.getByRole("textbox", { name: "Project name for WORK" });
    fireEvent.change(work, { target: { value: "Surviving draft" } });
    const deletion = deferred<DeleteResult>();
    env.handlers.remove = () => deletion.promise;
    const dialog = await open(env);
    const { button } = await confirm(dialog);
    fireEvent.click(button);
    const overlap = deferred<{ projects: Project[] }>();
    env.handlers.projects = () => overlap.promise;
    await env.slot.emitRealtime("projects:changed", {});
    await act(() =>
      Promise.try(() => {
        deletion.resolve({ deleted: true, ok: true });
      }),
    );
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    expect(env.slot.queryByRole("textbox", { name: "Project name for HOME" })).toBeNull();
    await act(() =>
      Promise.try(() => {
        overlap.resolve({ projects: env.state.projects });
      }),
    );
    await waitFor(() => expect(work).toHaveProperty("disabled", false));
    expect(env.slot.queryByRole("textbox", { name: "Project name for HOME" })).toBeNull();
    env.handlers.projects = () => {
      throw new Error("Post-delete read failed");
    };
    await env.slot.emitRealtime("projects:changed", {});
    const byRole = await env.slot.findByRole("alert");
    expect(byRole.textContent).toContain("Post-delete read failed");
    expect(env.slot.queryByRole("textbox", { name: "Project name for HOME" })).toBeNull();
    expect(env.slot.getByText("Deleted Home Lab (HOME) and all its tasks.")).toBeDefined();
    expect(work).toHaveProperty("value", "Surviving draft");
    env.handlers.projects = () => ({
      projects: [env.state.projects[1] ?? missingValue("Expected a non-null value")],
    });
    fireEvent.click(env.slot.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(env.slot.queryByRole("alert")).toBeNull());
    expect(work).toHaveProperty("value", "Surviving draft");
    expect(env.calls("deleteProject")).toHaveLength(1);
  });
});
