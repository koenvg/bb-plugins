// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useState } from "react";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { makeTask, makeAttachment, rpcInput } from "../../test-fixtures.js";
import type { TaskThread } from "../../shared/contract.js";
import { useBoardData } from "./data.js";

const first = makeTask({ id: "task-1", projectId: "project-1" });
const second = makeTask({ id: "task-2", key: "OTHER-1", projectId: "project-2" });
const Probe = () => {
  const [projectId, setProjectId] = useState("project-1");
  const board = useBoardData(projectId);
  return (
    <>
      <button type="button" onClick={() => setProjectId("project-2")}>
        Switch tracker
      </button>
      <output>
        {JSON.stringify({
          meta: Object.fromEntries(board.metaByTaskId),
          statuses: board.tasks?.map((task) => task.status),
          tasks: board.tasks?.map((task) => task.key),
        })}
      </output>
    </>
  );
};
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
afterEach(cleanup);

it("keeps unfinished resource reads through a task-status update", async () => {
  const attachments = deferred<{ attachments: ReturnType<typeof makeAttachment>[] }>();
  const threads = deferred<{ taskThreads: TaskThread[] }>();
  const workingThread: TaskThread = {
    attachedAt: first.createdAt,
    id: "link-1",
    liveStatus: "working",
    presetName: "Working agent",
    taskId: first.id,
    threadId: "thr_working",
    title: "Pending work",
    updatedAt: first.updatedAt,
  };
  let task = first;
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listAttachments: () => attachments.promise,
        listLabels: () => ({ labels: [] }),
        listTaskThreads: () => threads.promise,
        listTasks: () => ({ nextCursor: null, tasks: [task] }),
      },
    },
  );
  const output = () =>
    JSON.parse(
      (slot.container.querySelector("output") ?? missingValue("Expected a non-null value"))
        .textContent ?? missingValue("Expected a non-null value"),
    );
  await waitFor(() =>
    expect(slot.rpcCalls.filter((call) => call.method === "listTaskThreads")).toHaveLength(1),
  );
  task = { ...first, status: "done" };
  await slot.behavior.emitRealtime("tasks:changed", { projectId: task.projectId, taskId: task.id });
  await waitFor(() => expect(output().statuses).toEqual(["done"]));
  await act(() =>
    Promise.try(() => {
      attachments.resolve({ attachments: [makeAttachment(first.id)] });
      threads.resolve({ taskThreads: [workingThread] });
    }),
  );
  await waitFor(() => expect(output().meta[first.id]?.attachmentCount).toBe(1));
  await waitFor(() => expect(output().meta[first.id].workingThreads).toEqual([workingThread]));
  expect(slot.rpcCalls.filter((call) => call.method === "listAttachments")).toHaveLength(1);
  expect(slot.rpcCalls.filter((call) => call.method === "listTaskThreads")).toHaveLength(1);
  expect(slot.rpcCalls.filter((call) => call.method === "listLabels")).toHaveLength(1);
  expect(slot.rpcCalls.filter((call) => call.method === "listTasks")).toHaveLength(3);
});

it("rejects an attachment response overtaken by a real attachment change", async () => {
  const old = deferred<{ attachments: ReturnType<typeof makeAttachment>[] }>();
  let reads = 0;
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listAttachments: () =>
          (reads += 1) === 1
            ? old.promise
            : { attachments: [makeAttachment(first.id), makeAttachment(first.id)] },
        listLabels: () => ({ labels: [] }),
        listTasks: (raw) => ({ nextCursor: null, tasks: rpcInput(raw).activeOnly ? [] : [first] }),
      },
    },
  );
  const output = () =>
    JSON.parse(
      (slot.container.querySelector("output") ?? missingValue("Expected a non-null value"))
        .textContent ?? missingValue("Expected a non-null value"),
    );
  await waitFor(() => expect(reads).toBe(1));
  await slot.behavior.emitRealtime("tasks:changed", {
    projectId: first.projectId,
    resource: "attachments",
    taskId: first.id,
  });
  await waitFor(() => expect(output().meta[first.id]?.attachmentCount).toBe(2));
  await act(() => Promise.try(() => old.resolve({ attachments: [] })));
  expect(output().meta[first.id].attachmentCount).toBe(2);
});

it("does not publish old tracker inventory or counts after a tracker switch", async () => {
  const old = deferred<{ attachments: ReturnType<typeof makeAttachment>[] }>();
  const next = deferred<{ tasks: (typeof first)[]; nextCursor: null }>();
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listAttachments: (raw) =>
          rpcInput(raw).taskId === first.id ? old.promise : { attachments: [] },
        listLabels: () => ({ labels: [] }),
        listTasks: (raw) => {
          if (rpcInput(raw).activeOnly) {
            return { nextCursor: null, tasks: [] };
          }
          if (rpcInput(raw).projectId === first.projectId) {
            return { nextCursor: null, tasks: [first] };
          }
          return next.promise;
        },
      },
    },
  );
  const output = () =>
    JSON.parse(
      (slot.container.querySelector("output") ?? missingValue("Expected a non-null value"))
        .textContent ?? missingValue("Expected a non-null value"),
    );
  await waitFor(() => expect(output().tasks).toEqual([first.key]));
  fireEvent.click(slot.getByRole("button", { name: "Switch tracker" }));
  expect(output().tasks).toBeUndefined();
  await act(() =>
    Promise.try(() => {
      old.resolve({ attachments: [makeAttachment(first.id)] });
      next.resolve({ nextCursor: null, tasks: [second] });
    }),
  );
  await waitFor(() => expect(output().tasks).toEqual([second.key]));
  expect(output().meta[first.id]).toBeUndefined();
  expect(output().meta[second.id].attachmentCount).toBe(0);
});
