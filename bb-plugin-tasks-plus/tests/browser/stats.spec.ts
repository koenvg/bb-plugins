import { fail as missingValue } from "node:assert/strict";
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../../api";
import type { TaskStatus } from "../../shared/contract.js";

const setup = async function setup(page: Page) {
  const { bb, harness } = createFakePluginHost({ pluginId: "stats-browser" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const db = bb.storage.database();
  const alpha = store.tasks.createProject({
    color: "#a89bc8",
    name: "Developer tools",
    prefix: "DEV",
  });
  const beta = store.tasks.createProject({
    color: "#a89bc8",
    name: "Research and development experiments with a long project name",
    prefix: "LAB",
  });
  const task = function task(
    projectId: string,
    title: string,
    hours: number,
    statuses: TaskStatus[] = ["in_progress", "done"],
  ) {
    const candidateTask = store.tasks.createTask({
      priority: "medium",
      projectId,
      status: "todo",
      title,
    });
    for (const status of statuses) {
      store.tasks.updateTask(candidateTask.id, { status });
    }
    for (const [index, row] of store.tasks.listTaskStatusTransitions(candidateTask.id).entries()) {
      db.prepare("UPDATE task_status_transitions SET changed_at = ? WHERE id = ?").run(
        new Date(index ? hours * 3_600_000 : 0).toISOString(),
        row.id,
      );
    }
    return candidateTask;
  };
  task(alpha.id, "Read the request", 1);
  const slow = task(alpha.id, "Keep keyboard focus when switching between task details", 3);
  task(beta.id, "Keep long project names readable while narrowing the panel", 5);
  task(beta.id, "Interrupted work stays separate", 24, ["in_progress", "backlog", "done"]);
  task(beta.id, "Canceled work", 50, ["in_progress", "canceled"]);
  task(beta.id, "No recorded start", 50, ["done"]);
  let refuseSave = true;
  const calls: { method: string; input: unknown }[] = [];
  await page.route("**/__stats_rpc/*", async (route) => {
    const method =
      route.request().url().split("/").at(-1) ?? missingValue("Expected a non-null value");
    const input: unknown = route.request().postDataJSON();
    calls.push({ input, method });
    if (method === "updateTask" && refuseSave) {
      refuseSave = false;
      await route.fulfill({ json: { error: { message: "Synthetic save refusal" }, ok: false } });
      return;
    }
    try {
      await route.fulfill({ json: await harness.behavior.callRpc(method, input) });
    } catch (error) {
      await route.fulfill({ json: { error: String(error) }, status: 500 });
    }
  });
  return { alpha, beta, calls, harness, slow, store };
};

test("production Stats uses persisted history, filters, disclosure and save-guarded detail Back", async ({
  page,
}, testInfo) => {
  const f = await setup(page);
  try {
    await page.goto("/tests/stats.html?transport");
    const measures = page.locator(".stats-summary dd");
    await expect(measures).toHaveText(["3h", "3h", "3"]);
    await page.getByRole("button", { name: "Show tasks" }).click();
    await expect(
      page.getByRole("button", { name: /Open LAB-2: Interrupted work stays separate/u }),
    ).toBeVisible();
    await expect(measures).toHaveText(["3h", "3h", "3"]);
    await expect(page.locator(".stats-slowest")).not.toContainText(
      "Interrupted work stays separate",
    );
    await page.getByRole("button", { name: "Hide tasks" }).click();
    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { exact: true, name: f.alpha.name }).click();
    await expect(measures).toHaveText(["2h", "2h", "2"]);
    await expect(
      page.getByText("Only 2 tasks so far. Treat these numbers as an early indication."),
    ).toBeVisible();
    const slow = page.getByRole("button", { name: `Open ${f.slow.key}: ${f.slow.title}` });
    await slow.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(f.slow.title);
    const editor = page.locator(".tiptap");
    await editor.fill("Retained Stats navigation draft");
    await page.getByRole("button", { name: "Back (Esc)" }).click();
    await expect(page.getByRole("alert")).toContainText("Synthetic save refusal");
    await expect(editor).toHaveText("Retained Stats navigation draft");
    await expect(page.locator(".stats-summary")).toHaveCount(0);
    await page.getByRole("button", { name: "Retry save" }).click();
    await expect(measures).toHaveText(["2h", "2h", "2"]);
    await expect(page.locator('output[aria-label="Fixture route"]')).toHaveText(
      `stats?project=${f.alpha.id}`,
    );
    expect(f.store.tasks.getTask(f.slow.id)?.description).toBe("Retained Stats navigation draft");
    expect(f.calls.filter((call) => call.method === "updateTask")).toEqual([
      {
        input: { description: "Retained Stats navigation draft", taskId: f.slow.id },
        method: "updateTask",
      },
      {
        input: { description: "Retained Stats navigation draft", taskId: f.slow.id },
        method: "updateTask",
      },
    ]);
    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { exact: true, name: "All projects" }).click();
    await expect(measures).toHaveText(["3h", "3h", "3"]);
    await page.screenshot({ fullPage: true, path: testInfo.outputPath("stats.png") });
  } finally {
    await f.harness.dispose();
  }
});

test("standalone synthetic fixture needs no route interception and remains readable in a small panel", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ height: 844, width: 390 });
  await page.goto("/tests/stats.html?state=interrupted");
  await expect(page.locator(".stats-summary dd")).toHaveText(["1d 4h", "1d 7.6h", "10"]);
  await page.getByRole("button", { name: "Show tasks" }).click();
  await expect(page.getByRole("button", { name: /Open DEV-11:/u })).toBeVisible();
  expect(await page.locator("main").evaluate((main) => main.scrollWidth <= main.clientWidth)).toBe(
    true,
  );
  await page.screenshot({ fullPage: true, path: testInfo.outputPath("stats-small.png") });
  await page.goto("/tests/stats.html?state=empty");
  await expect(page.getByText("No duration data yet")).toBeVisible();
  await expect(page.locator(".stats-summary dd")).toHaveText(["No data", "No data", "0"]);
});
