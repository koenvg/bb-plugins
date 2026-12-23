import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginCommandContext } from "@get-bb/plugin-sdk/app";
import { TasksAppShell } from "../shell/app-shell";
import { TASKS_COMMANDS } from "../shell/commands";
import { makeTask, rpcInput, requireFixture } from "../test-fixtures";
import { tasksRpcContract } from "../shared/contract";
import "./preview.css";

const durationTransport = new URLSearchParams(window.location.search).has("durationTransport");
if (durationTransport) {
  document.documentElement.dataset.theme =
    new URLSearchParams(window.location.search).get("theme") ?? "light";
}
const durationRequest = async function durationRequest(method: string, input: unknown) {
  const response = await fetch(`/__task_duration_rpc/${method}`, {
    body: JSON.stringify(input ?? null),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Fixture RPC ${method}: ${response.status}`);
  }
  return response.json();
};

const unusedContextMember = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get(_target, property) {
      throw new Error(`Command fixture does not implement ${name}.${String(property)}`);
    },
  });

const context: PluginCommandContext = {
  composer: null,
  navigate: unusedContextMember<PluginCommandContext["navigate"]>("navigate"),
  panel: {
    close: () => false,
    closeTab: () => false,
    getTabs: () => ({ open: false, selectedKey: null, tabs: [] }),
    openTab: () => false,
    selectTab: () => false,
    toggleTab: () => false,
  },
  projectId: null,
  sdk: unusedContextMember<PluginCommandContext["sdk"]>("sdk"),
  threadId: null,
  threadRequests: unusedContextMember<PluginCommandContext["threadRequests"]>("threadRequests"),
};
const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: "project-1",
  linkedBbProjectId: "proj_first" as string | null,
  name: "Command fixture",
  nextTaskNumber: 3,
  prefix: "TSK",
};
const mentionRefresh = new URLSearchParams(location.search).has("mentionRefresh");
const tasks = [1, 2].map((number) =>
  makeTask({
    ...(mentionRefresh && number === 1 ? { description: "before\n\n@" } : {}),
    id: `task-${number}`,
    key: `TSK-${number}`,
    number,
    priority: "none",
    projectId: project.id,
    status: "todo",
    title: `Task ${number}`,
  }),
);
const updates: Record<string, unknown>[] = [];
const projectUpdates: Record<string, unknown>[] = [];
const delegations: Record<string, unknown>[] = [];
const bbProjects = [
  { id: "proj_first", name: "First workspace" },
  { id: "proj_second", name: "Second workspace" },
];
const refreshOrder = new URLSearchParams(window.location.search).get("refreshOrder");
let previewReads = 0;
let deliveredEvents = 0;
const slotRef: { current?: ReturnType<typeof renderSlot> } = {};
const pause = () =>
  (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      setTimeout(() => {
        resolve(undefined);
      }, 60);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();

const deliverChange = async function deliverChange(changeId?: string) {
  await requireFixture(slotRef.current, "slot").behavior.emitRealtime("tasks:changed", {
    taskId: "task-1",
    ...(changeId ? { changeId } : {}),
  });
  deliveredEvents += 1;
  window.dispatchEvent(new Event("fixture-update"));
};
const label = {
  color: "blue",
  createdAt: project.createdAt,
  id: "label-1",
  name: "frontend",
  projectId: project.id,
};

const presets = [
  {
    baseBranch: null,
    builtin: false,
    createdAt: project.createdAt,
    environmentKind: "project-default",
    id: "worker",
    instructions: "",
    machineId: null,
    modelId: "fixture-model",
    name: "Worker",
    permissionMode: "accept-edits",
    providerId: "fixture-provider",
    reasoningLevel: null,
    serviceTier: null,
  },
];
type PendingCommand = (() => void) | null;
const Fixture = () => {
  const [subPath, setSubPath] = useState(
    new URLSearchParams(window.location.search).has("home") ? "all" : "task/TSK-1",
  );
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [, refresh] = useState(0);
  const [paletteHandoffs, setPaletteHandoffs] = useState(0);
  const returnFocus = useRef<HTMLElement | null>(null);
  const pendingRunRef = useRef<PendingCommand>(null);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        returnFocus.current = document.activeElement as HTMLElement;
        setQuery("");
        setOpen(true);
      }
      if (event.altKey && event.key === "2") {
        event.preventDefault();
        setSubPath("task/TSK-2");
      }
      if (event.altKey && event.key === "0") {
        event.preventDefault();
        setSubPath("all");
      }
      if (event.altKey && event.key === "9") {
        event.preventDefault();
        window.dispatchEvent(new Event("fixture-finish-delegation"));
      }
    };
    const updated = () => refresh((value) => value + 1);
    const accepted = () => {
      const call = requireFixture(slotRef.current, "slot").inspection.navigateCalls.at(-1);
      if (call?.method === "toPluginPanel") {
        setSubPath(call.options?.subPath ?? "");
      }
    };
    window.addEventListener("fixture-accept-navigation", accepted);
    window.addEventListener("keydown", handler);
    window.addEventListener("fixture-update", updated);
    return () => {
      window.removeEventListener("keydown", handler);
      window.removeEventListener("fixture-update", updated);
      window.removeEventListener("fixture-accept-navigation", accepted);
    };
  }, []);
  const matches = TASKS_COMMANDS.filter(
    (entry) =>
      entry.id.startsWith("task-") &&
      entry.isAvailable?.(context) &&
      entry.title.toLowerCase().includes(query.toLowerCase()),
  );
  const select = () => {
    const [command] = matches;
    pendingRunRef.current = command
      ? () => {
          command.run(context);
        }
      : null;
    setOpen(false);
  };
  const handoff = () => {
    const pending = pendingRunRef.current;
    pendingRunRef.current = null;
    returnFocus.current?.focus();
    setPaletteHandoffs((value) => value + 1);
    pending?.();
  };

  return (
    <>
      <div style={{ height: "90vh", width: "100vw" }}>
        <TasksAppShell subPath={subPath} />
      </div>
      <output aria-label="Fixture updates">{JSON.stringify(updates)}</output>
      <output aria-label="Fixture project updates">{JSON.stringify(projectUpdates)}</output>
      <output aria-label="Fixture delegations">{JSON.stringify(delegations)}</output>
      <output aria-label="Fixture palette handoffs">{paletteHandoffs}</output>
      {refreshOrder && (
        <>
          <output aria-label="Preview reads">{previewReads}</output>
          <output aria-label="Delivered events">{deliveredEvents}</output>
          <button
            type="button"
            onClick={() => {
              tasks[0] = {
                ...requireFixture(tasks[0], "tasks[0]"),
                title: "External edit",
                updatedAt: "2026-10-20T00:00:00Z",
              };
              void deliverChange();
            }}
          >
            External task edit
          </button>
        </>
      )}
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay style={{ background: "#0004", inset: 0, position: "fixed" }} />
          <Dialog.Content
            style={{
              background: "var(--background)",
              left: "10%",
              padding: 16,
              position: "fixed",
              top: 30,
              width: "80%",
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (new URLSearchParams(window.location.search).has("delayedPaletteHandoff")) {
                window.setTimeout(handoff, 150);
              } else {
                handoff();
              }
            }}
          >
            <Dialog.Title>Fixture command palette</Dialog.Title>
            <Dialog.Description>
              SDK commands with a simulated host focus handoff.
            </Dialog.Description>
            <input
              aria-label="Find command"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  select();
                }
              }}
            />
            {matches.map((entry) => (
              <div key={entry.id}>{entry.title}</div>
            ))}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
};
slotRef.current = renderSlot(
  { component: Fixture },
  {},
  {
    rpc: {
      delegate: async (raw) => {
        delegations.push(rpcInput(raw));
        window.dispatchEvent(new Event("fixture-update"));
        await (() => {
          const { promise, resolve, reject } = Promise.withResolvers<undefined>();
          try {
            window.addEventListener("fixture-finish-delegation", () => resolve(undefined), {
              once: true,
            });
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
        return { ok: true };
      },
      getTask: () => ({ task: null }),
      getTaskByKey: async (raw) => {
        if (refreshOrder) {
          previewReads += 1;
          window.dispatchEvent(new Event("fixture-update"));
          await pause();
        }
        return { task: tasks.find((task) => task.key === rpcInput(raw).taskKey) ?? null };
      },
      listAttachments: () => ({ attachments: [] }),
      listBbProjects: () => ({ bbProjects }),
      listFolders: () => ({ folders: [] }),
      listLabels: () => ({ labels: [label] }),
      listPresets: () => ({ presets }),
      listProjects: () => ({ projects: [{ ...project }] }),
      listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
      listTaskThreads: () => ({ taskThreads: [] }),
      listTasks: (raw: unknown) => ({
        nextCursor: null,
        tasks: rpcInput(raw).parentTaskId ? [] : tasks,
      }),
      sidebarSummary: () => ({ projects: [] }),
      updateProject: (raw) => {
        const input = rpcInput(raw);
        projectUpdates.push(input);
        Object.assign(project, input);
        window.dispatchEvent(new Event("fixture-update"));
        queueMicrotask(() =>
          requireFixture(slotRef.current, "slot").emitRealtime("projects:changed", {}),
        );
        return { project: { ...project } };
      },
      updateTask: async (raw) => {
        const input = rpcInput(raw);
        updates.push(input);
        const task = requireFixture(
          tasks.find((entry) => entry.id === input.taskId),
          "tasks.find((entry) => entry.id === input.taskId)",
        );
        Object.assign(task, input);
        window.dispatchEvent(new Event("fixture-update"));
        if (refreshOrder) {
          const changeId = `fixture-save-${updates.length}`;
          if (refreshOrder === "event-first") {
            await deliverChange(changeId);
            await pause();
          } else {
            void pause().then(() => deliverChange(changeId));
          }
          return { changeId, ok: true, task: { ...task } };
        }
        return { ok: true, task: { ...task } };
      },
      ...(durationTransport
        ? Object.fromEntries(
            Object.keys(tasksRpcContract).map((method) => [
              method,
              (input: unknown) => durationRequest(method, input),
            ]),
          )
        : {}),
    },
  },
);
if (durationTransport) {
  Object.assign(window, {
    taskDurationFixture: requireFixture(slotRef.current, "slot").behavior,
  });
}
if (mentionRefresh) {
  window.addEventListener("fixture-update-mention-description", () => {
    const task = requireFixture(tasks[0], "tasks[0]");
    tasks[0] = { ...task, description: "## before\n\n@" };
    void deliverChange();
  });
}
