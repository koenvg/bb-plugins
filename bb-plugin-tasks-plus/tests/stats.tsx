import { useEffect, useState } from "react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TasksAppShell } from "../shell/app-shell.js";
import { aggregateTaskStats } from "../shared/task-stats.js";
import { rpcInput, requireFixture } from "../test-fixtures.js";
import {
  statsProjects,
  statsInputs,
  interruptedInputs,
  canceledInput,
  statsDetailTasks,
} from "./stats-data.js";
import "./stats-preview.css";

const params = new URLSearchParams(window.location.search);
const state = params.get("state") ?? "normal";
const transport = params.has("transport");
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
const projects = state === "no-projects" ? [] : statsProjects;
const inputs =
  state === "empty" || state === "no-projects"
    ? []
    : [...statsInputs, canceledInput, ...(state === "interrupted" ? interruptedInputs : [])];
const tasks = statsDetailTasks(inputs);
let failed = state === "error";

const slotRef: { current?: ReturnType<typeof renderSlot> } = {};

const Fixture = () => {
  const [subPath, setSubPath] = useState(params.get("subPath") ?? "stats");
  useEffect(() => {
    let nextCall = 0;
    let frame: number;
    const followHostNavigation = () => {
      const currentSlot = requireFixture(slotRef.current, "slot");
      for (; nextCall < currentSlot.navigateCalls.length; nextCall += 1) {
        const call = requireFixture(
          currentSlot.navigateCalls[nextCall],
          "slot.navigateCalls[nextCall]",
        );
        if (call.method === "toPluginPanel" && call.path === "tasks") {
          setSubPath(call.options?.subPath ?? "");
        }
      }
      frame = requestAnimationFrame(followHostNavigation);
    };
    frame = requestAnimationFrame(followHostNavigation);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <>
      <p className="border-b border-border p-2 text-xs text-muted-foreground">
        Synthetic Stats fixture. No live tasks or installed plugin.
      </p>
      <div style={{ height: "calc(100vh - 36px)" }}>
        <TasksAppShell subPath={subPath} />
      </div>
      <output aria-label="Fixture route" hidden>
        {subPath}
      </output>
    </>
  );
};
const request = async (method: string, input: unknown) => {
  const response = await fetch(`/__stats_rpc/${method}`, {
    body: JSON.stringify(input ?? {}),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Fixture RPC ${method}: ${response.status}`);
  }
  return response.json();
};
const rpc = {
  getTaskByKey: (raw: unknown) => ({
    task: tasks.find((task) => task.key === rpcInput(raw).taskKey) ?? null,
  }),
  getTaskStats: (raw: unknown) => {
    if (failed) {
      failed = false;
      throw new Error("Synthetic Stats request failed. Retry to load data.");
    }
    const { projectId, includeInterrupted } = rpcInput(raw);
    return aggregateTaskStats(
      inputs.filter((task) => !projectId || task.projectId === projectId),
      projects.filter((project) => !projectId || project.id === projectId),
      includeInterrupted === true,
    );
  },
  listAttachments: () => ({ attachments: [] }),
  listFolders: () => ({ folders: [] }),
  listLabels: () => ({ labels: [] }),
  listPresets: () => ({ presets: [] }),
  listProjects: () => ({ projects }),
  listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
  listTaskThreads: () => ({ taskThreads: [] }),
  listTasks: (raw: unknown) => ({
    nextCursor: null,
    tasks: rpcInput(raw).parentTaskId ? [] : tasks,
  }),
  updateTask: (raw: unknown) => {
    const input = rpcInput(raw);
    const task = tasks.find((candidateTask) => candidateTask.id === input.taskId);
    if (!task) {
      throw new Error("Synthetic task not found");
    }
    Object.assign(task, input);
    return { ok: true, task: { ...task } };
  },
};
slotRef.current = renderSlot(
  { component: Fixture },
  {},
  {
    rpc: transport
      ? Object.fromEntries(
          Object.keys(rpc).map((method) => [method, (input: unknown) => request(method, input)]),
        )
      : rpc,
  },
);
