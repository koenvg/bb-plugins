import { fail as missingValue } from "node:assert/strict";
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { makeTask, makeAttachment } from "../../test-fixtures";
import { tasksRpcContract } from "../../shared/contract";
import type { Task, TaskThread } from "../../shared/contract";

interface RequestRecord {
  method: string;
  input: Record<string, unknown>;
}
declare global {
  interface Window {
    boardFixture: {
      emitRealtime: (channel: string, payload: unknown) => Promise<void>;
      setRealtimeConnectionState: (state: "connected" | "reconnecting") => Promise<void>;
    };
  }
}

async function setup(page: Page) {
  const requests: RequestRecord[] = [];
  const state = { failMove: false, moveGate: null as Promise<void> | null };
  const tasks = [
    makeTask({ id: "task-1", projectId: "project-1", title: "First card", labelIds: ["label-1"] }),
    makeTask({
      id: "task-2",
      projectId: "project-1",
      number: 2,
      key: "TSK-2",
      title: "Second card",
      position: 1,
    }),
    makeTask({
      id: "child-1",
      projectId: "project-1",
      number: 3,
      key: "TSK-3",
      parentTaskId: "task-1",
    }),
  ];
  const threads: TaskThread[] = [
    {
      id: "link-1",
      taskId: "task-1",
      threadId: "thr_fixture",
      presetName: "Fixture agent",
      title: "Fixture work",
      liveStatus: "working",
      attachedAt: (tasks[0] ?? missingValue("Expected tasks[0]")).createdAt,
      updatedAt: (tasks[0] ?? missingValue("Expected tasks[0]")).createdAt,
    },
  ];
  const attachments = [makeAttachment("task-1")];
  const labels = [
    {
      id: "label-1",
      projectId: "project-1",
      name: "frontend",
      color: "blue",
      createdAt: (tasks[0] ?? missingValue("Expected tasks[0]")).createdAt,
    },
  ];
  await page.route("**/__board_rpc/*", async (route) => {
    const method =
      route.request().url().split("/").at(-1) ?? missingValue("Expected a non-null value");
    const input = route.request().postDataJSON() as Record<string, unknown>;
    requests.push({ method, input });
    let result: unknown;
    switch (method) {
      case "listTasks":
        result = {
          tasks: tasks.filter(
            (task) =>
              task.projectId === input.projectId &&
              (!input.activeOnly ||
                threads.some(
                  (thread) => thread.taskId === task.id && thread.liveStatus === "working",
                )),
          ),
          nextCursor: null,
        };
        break;
      case "listLabels":
        result = { labels: labels.filter((label) => label.projectId === input.projectId) };
        break;
      case "listTaskThreads":
        result = { taskThreads: threads.filter((thread) => thread.taskId === input.taskId) };
        break;
      case "listAttachments":
        result = {
          attachments: attachments.filter((attachment) => attachment.taskId === input.taskId),
        };
        break;
      case "listProjects":
        result = { projects: [] };
        break;
      case "boardMove": {
        if (state.moveGate) {
          await state.moveGate;
        }
        if (state.failMove) {
          result = tasksRpcContract.boardMove.output.parse({
            ok: false,
            error: { code: "task_pr_open", message: "Fixture move refused" },
          });
          break;
        }
        const task =
          tasks.find((task) => task.id === input.taskId) ??
          missingValue("Expected a non-null value");
        task.status = input.status as Task["status"];
        tasks.splice(tasks.indexOf(task), 1);
        const after = tasks.findIndex((task) => task.id === input.afterTaskId);
        const before = tasks.findIndex((task) => task.id === input.beforeTaskId);
        tasks.splice(after >= 0 ? after : before >= 0 ? before + 1 : 0, 0, task);
        result = { ok: true, task };
        break;
      }
      default:
        throw new Error(`Unexpected fixture RPC ${method}`);
    }
    await route.fulfill({ json: result });
    if (method === "boardMove" && !state.failMove) {
      await page.evaluate(
        (taskId) =>
          window.boardFixture.emitRealtime("tasks:changed", {
            taskId,
            projectId: "project-1",
          }),
        input.taskId,
      );
    }
  });
  await page.goto("/tests/board-resources.html");
  await expect(page.getByRole("button", { name: "Open TSK-1: First card" })).toContainText(
    "Fixture agent",
  );
  await expect(page.getByLabel("1 attachments")).toBeVisible();
  await page.waitForTimeout(600);
  const count = (method: string, activeOnly = false) =>
    requests.filter(
      (request) =>
        request.method === method &&
        (method !== "listTasks" || Boolean(request.input.activeOnly) === activeOnly),
    ).length;
  const counts = () => ({
    tasks: count("listTasks"),
    labels: count("listLabels"),
    activeTasks: count("listTasks", true),
    threads: count("listTaskThreads"),
    attachments: count("listAttachments"),
  });
  return { state, requests, tasks, threads, attachments, labels, counts };
}

async function emit(page: Page, channel: string, payload: unknown) {
  await page.evaluate(
    ({ channel, payload }) => window.boardFixture.emitRealtime(channel, payload),
    { channel, payload },
  );
  await page.waitForTimeout(600);
}

test("status edit moves the card without reloading unrelated board resources", async ({
  page,
}, testInfo) => {
  const fixture = await setup(page);
  const before = fixture.counts();
  const card = page.getByRole("button", { name: "Open TSK-1: First card" });
  await expect(card).toContainText("0/1");
  await card.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  await expect(page.locator('[data-board-column="done"]')).toContainText("First card");
  await page.waitForTimeout(600);
  const after = fixture.counts();
  const extraReads = Object.fromEntries(
    Object.keys(before).map((key) => [
      key,
      after[key as keyof typeof after] - before[key as keyof typeof before],
    ]),
  );
  await testInfo.attach("status-edit-requests", {
    body: JSON.stringify({ before, after, extraReads, requests: fixture.requests }, null, 2),
    contentType: "application/json",
  });
  expect(extraReads).toEqual({ tasks: 1, labels: 0, activeTasks: 0, threads: 0, attachments: 0 });
  await expect(card).toContainText("Fixture agent");
  await expect(card.getByLabel("1 attachments")).toBeVisible();
  await expect(card).toContainText("frontend");

  (fixture.tasks[2] ?? missingValue("Expected fixture.tasks[2]")).status = "done";
  await emit(page, "tasks:changed", { taskId: "child-1", projectId: "project-1" });
  await expect(card).toContainText("1/1");
  expect(fixture.counts().attachments).toBe(after.attachments);
});

test("real resource events, refresh, reconnect and tracker switches update the board", async ({
  page,
}) => {
  const fixture = await setup(page);
  const card = page.getByRole("button", { name: "Open TSK-1: First card" });
  (fixture.threads[0] ?? missingValue("Expected fixture.threads[0]")).liveStatus = "idle";
  await emit(page, "threads:changed", { taskId: "task-1" });
  await expect(card).not.toContainText("Fixture agent");
  (fixture.threads[0] ?? missingValue("Expected fixture.threads[0]")).liveStatus = "working";
  await emit(page, "threads:changed", { taskId: "task-1" });
  await expect(card).toContainText("Fixture agent");

  fixture.attachments.push({ ...makeAttachment("task-1"), id: "attachment-2" });
  await emit(page, "tasks:changed", {
    taskId: "task-1",
    projectId: "project-1",
    resource: "attachments",
  });
  await expect(card.getByLabel("2 attachments")).toBeVisible();
  fixture.attachments.length = 0;
  await emit(page, "tasks:changed", {
    taskId: "task-1",
    projectId: "project-1",
    resource: "attachments",
  });
  await expect(card.getByLabel(/attachments/)).toHaveCount(0);
  (fixture.labels[0] ?? missingValue("Expected fixture.labels[0]")).name = "renamed";
  await emit(page, "projects:changed", { projectId: "project-1" });
  await expect(card).toContainText("renamed");

  await Array.fromAsync(["refresh", "reconnect"], async (action) => {
    const before = fixture.counts();
    fixture.attachments.push(makeAttachment("task-1"));
    (fixture.threads[0] ?? missingValue("Expected fixture.threads[0]")).presetName = action;
    (fixture.labels[0] ?? missingValue("Expected fixture.labels[0]")).name = action;
    if (action === "refresh") {
      await page.getByRole("button", { name: "Refresh tasks" }).click();
    } else {
      await page.evaluate(() => window.boardFixture.setRealtimeConnectionState("reconnecting"));
      await page.evaluate(() => window.boardFixture.setRealtimeConnectionState("connected"));
    }
    await expect(card).toContainText(action);
    await expect(card.getByLabel(`${fixture.attachments.length} attachments`)).toBeVisible();
    await page.waitForTimeout(600);
    const after = fixture.counts();
    for (const resource of Object.keys(before) as (keyof typeof before)[]) {
      expect(after[resource]).toBeGreaterThan(before[resource]);
    }
  });
  await page.getByRole("button", { name: "Switch tracker" }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: "Switch tracker" }).click();
  await expect(card).toContainText("reconnect");
});

test("drag ordering survives task refresh and failed moves restore the card", async ({ page }) => {
  const fixture = await setup(page);
  const todo = page.locator('[data-board-column="todo"]');
  const first = page.getByRole("button", { name: "Open TSK-1: First card" });
  const second = page.getByRole("button", { name: "Open TSK-2: Second card" });
  const inventoryRefreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/__board_rpc/listTasks") &&
      !response.request().postDataJSON().activeOnly,
  );
  const cardOrder = () =>
    todo
      .locator("[data-task-key]")
      .evaluateAll((cards) => cards.map((card) => card.getAttribute("data-task-key")));
  const start =
    (await second.boundingBox()) ?? missingValue("Expected (await second.boundingBox())");
  const target =
    (await first.boundingBox()) ?? missingValue("Expected (await first.boundingBox())");
  await page.mouse.move(start.x + 40, start.y + 15);
  await page.mouse.down();
  await page.mouse.move(target.x + 40, target.y + 2, { steps: 10 });
  await page.mouse.up();
  await expect.poll(cardOrder).toEqual(["TSK-2", "TSK-1"]);
  const result = await inventoryRefreshed;
  await result.finished();
  await page.waitForTimeout(600);
  await expect.poll(cardOrder).toEqual(["TSK-2", "TSK-1"]);
  expect(fixture.requests.find((request) => request.method === "boardMove")?.input).toEqual({
    taskId: "task-2",
    status: "todo",
    beforeTaskId: null,
    afterTaskId: "task-1",
  });
  const before = fixture.counts();
  fixture.state.failMove = true;
  await second.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Fixture move refused");
  await expect(todo.getByRole("button", { name: "Open TSK-2: Second card" })).toBeVisible();
  await page.waitForTimeout(600);
  expect(fixture.counts()).toEqual({ ...before, tasks: before.tasks + 1 });
  await expect(first).toContainText("Fixture agent");
  await expect(first.getByLabel("1 attachments")).toBeVisible();
});

test("an accepted inventory replaces the optimistic columns while a move is pending", async ({
  page,
}) => {
  const fixture = await setup(page);
  const moveGate = Promise.withResolvers<void>();
  fixture.state.moveGate = moveGate.promise;
  fixture.state.failMove = true;
  const first = page.getByRole("button", { name: "Open TSK-1: First card", exact: true });
  const firstDone = page.locator('[data-board-column="done"]').getByRole("button", {
    name: "Open TSK-1: First card",
    exact: true,
  });
  const refreshed = page.locator('[data-board-column="todo"]').getByRole("button", {
    name: "Open TSK-1: Refreshed first card",
    exact: true,
  });
  try {
    await first.focus();
    await page.keyboard.press("s");
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
    await expect(firstDone).toBeVisible();
    await expect
      .poll(() => fixture.requests.filter(({ method }) => method === "boardMove").length)
      .toBe(1);

    const task = fixture.tasks[0] ?? missingValue("Expected first task");
    task.title = "Refreshed first card";
    await page.evaluate(() =>
      window.boardFixture.emitRealtime("tasks:changed", {
        taskId: "task-1",
        projectId: "project-1",
      }),
    );
    await expect(refreshed).toBeVisible();
    await expect(firstDone).toHaveCount(0);
  } finally {
    moveGate.resolve();
  }
  await expect(page.getByRole("alert")).toHaveText("Fixture move refused");
  await expect(refreshed).toBeVisible();

  fixture.tasks.push(
    makeTask({ id: "task-b", key: "NEW-1", projectId: "project-2", title: "Replacement card" }),
  );
  await page.getByRole("button", { name: "Switch tracker" }).click();
  await expect(page.getByRole("button", { name: "Open NEW-1: Replacement card" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const scenario of ["tracker switch", "reparent"] as const) {
  test(`a drag cannot move a card removed by ${scenario}`, async ({ page }) => {
    const fixture = await setup(page);
    const first = page.getByRole("button", { name: "Open TSK-1: First card", exact: true });
    const replacementKey = scenario === "tracker switch" ? "NEW-1" : "TSK-2";
    const replacementName = scenario === "tracker switch" ? "Replacement card" : "Second card";
    const replacement = page.getByRole("button", {
      name: `Open ${replacementKey}: ${replacementName}`,
      exact: true,
    });
    const start = (await first.boundingBox()) ?? missingValue("Expected old card bounds");
    await page.mouse.move(start.x + 40, start.y + 15);
    await page.mouse.down();
    await page.mouse.move(start.x + 52, start.y + 15);
    await expect(page.locator(".cursor-grabbing")).toBeVisible();

    if (scenario === "tracker switch") {
      fixture.tasks.push(
        makeTask({ id: "task-b", key: "NEW-1", projectId: "project-2", title: "Replacement card" }),
      );
      await page.getByRole("button", { name: "Switch tracker" }).evaluate((button) => {
        if (!(button instanceof HTMLButtonElement)) {
          throw new Error("Expected tracker button");
        }
        button.click();
      });
    } else {
      const task = fixture.tasks[0] ?? missingValue("Expected first task");
      task.parentTaskId = "task-2";
      await page.evaluate(() =>
        window.boardFixture.emitRealtime("tasks:changed", {
          taskId: "task-1",
          projectId: "project-1",
        }),
      );
    }
    await expect(first).toHaveCount(0);
    await expect(replacement).toBeVisible();
    const target = (await replacement.boundingBox()) ?? missingValue("Expected replacement bounds");
    await page.mouse.move(target.x + 40, target.y + 15);
    await page.mouse.up();

    await replacement.focus();
    await page.keyboard.press("s");
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
    const done = page.locator('[data-board-column="done"]');
    await expect(
      done.getByRole("button", { name: `Open ${replacementKey}: ${replacementName}` }),
    ).toBeVisible();
    await expect
      .poll(() =>
        fixture.requests
          .filter(({ method }) => method === "boardMove")
          .map(({ input }) => input.taskId),
      )
      .toEqual([scenario === "tracker switch" ? "task-b" : "task-2"]);
  });
}

test("confirming blocked work cannot move a card reparented while the prompt was open", async ({
  page,
}) => {
  const fixture = await setup(page);
  const task = fixture.tasks[0] ?? missingValue("Expected first task");
  task.blockedBy = [{ id: "task-2", key: "TSK-2", title: "Second card", status: "todo" }];
  task.blocked = true;
  await emit(page, "tasks:changed", { taskId: "task-1", projectId: "project-1" });
  const first = page.getByRole("button", { name: "Open TSK-1: First card", exact: true });
  await first.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: "In Progress", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "TSK-1 is blocked" });
  await expect(dialog).toBeVisible();

  task.parentTaskId = "task-2";
  await page.evaluate(() =>
    window.boardFixture.emitRealtime("tasks:changed", {
      taskId: "task-1",
      projectId: "project-1",
    }),
  );
  await expect(first).toHaveCount(0);
  await dialog.getByRole("button", { name: "Start anyway" }).click();
  await expect(dialog).toHaveCount(0);
  const second = page.getByRole("button", { name: "Open TSK-2: Second card", exact: true });
  await second.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  await expect(page.locator('[data-board-column="done"]')).toContainText("Second card");
  await expect
    .poll(() =>
      fixture.requests
        .filter(({ method }) => method === "boardMove")
        .map(({ input }) => input.taskId),
    )
    .toEqual(["task-2"]);
});
