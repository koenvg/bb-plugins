import { fail as missingValue } from "node:assert/strict";
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";

test.use({ locale: "en-GB" });
async function palette(page: Page, title: string) {
  await page.keyboard.press("ControlOrMeta+Shift+P");
  const input = page.getByRole("textbox", { name: "Find command" });
  await expect(input).toBeFocused();
  await page.keyboard.type(title);
  await expect(page.getByText(`Tasks: ${title}`, { exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Fixture command palette" })).toBeHidden();
}

test("editing the task title updates its heading and saves once on Enter", async ({ page }) => {
  await page.goto("/tests/task-commands.html");
  const title = page.getByRole("textbox", { name: "Task title" });
  const updated = "Keyboard title proof";
  await title.fill(updated);
  await title.press("Enter");

  await expect(title).not.toBeFocused();
  await expect(title).toHaveValue(updated);
  await expect(page.getByRole("heading", { level: 1, name: updated })).toBeVisible();
  const updates = page.getByLabel("Fixture updates", { exact: true });
  await expect
    .poll(async () =>
      JSON.parse((await updates.textContent()) ?? "[]").map(
        (entry: { title: string }) => entry.title,
      ),
    )
    .toEqual([updated]);
});

test("the home status menu keeps outside focus and restores row focus on Escape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/tests/task-commands.html?home");
  const row = page.locator('[data-task-key="TSK-1"]');
  const status = row.getByRole("button", { name: /change status/i });
  const openTask = row.getByRole("button", { name: "Open TSK-1: Task 1" });
  const menu = page.getByRole("menu");

  await status.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(openTask).toBeFocused();

  await status.click();
  await expect(menu).toBeVisible();
  const otherTask = page.getByRole("button", { name: "Open TSK-2: Task 2" });
  await otherTask.focus();
  await expect(menu).toBeHidden();
  await expect(otherTask).toBeFocused();
});
for (const width of [1200, 650]) {
  test(`dispatch command opens, cancels and delegates only an explicit preset at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/task-commands.html");
    await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
    await page.keyboard.press("Tab");
    const layout = page.locator(`[data-properties-layout="${width === 1200 ? "rail" : "inline"}"]`);
    const trigger = layout.getByRole("button", { name: "Choose dispatch preset" });
    const worker = page.getByRole("menuitem", { name: /^Worker/ });
    const delegations = page.getByLabel("Fixture delegations");
    await palette(page, "Dispatch task...");
    await expect(worker).toHaveCount(1);
    await expect(worker).toBeFocused();
    await expect(delegations).toHaveText("[]");
    await page.screenshot({ path: testInfo.outputPath("Dispatch-preset.png") });
    await page.keyboard.press("Escape");
    await expect(worker).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(delegations).toHaveText("[]");
    await page.keyboard.press("d");
    await expect(worker).toBeFocused();
    await expect(delegations).toHaveText("[]");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Alt+2");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue("Task 2");
    await palette(page, "Dispatch task...");
    await expect(worker).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(delegations).toHaveText(
      JSON.stringify([{ taskId: "task-2", presetId: "worker" }]),
    );
    await expect(layout.getByRole("button", { name: "Dispatching…", exact: true })).toBeDisabled();
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await expect(page.getByRole("textbox", { name: "Find command" })).toBeFocused();
    await expect(page.getByText("Tasks: Dispatch task...", { exact: true })).toBeHidden();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+9");
    await expect(layout.getByRole("button", { name: "Worker", exact: true })).toBeEnabled();
    await expect(worker).toHaveCount(0);
    await expect(delegations).toHaveText(
      JSON.stringify([{ taskId: "task-2", presetId: "worker" }]),
    );
    await expect(page.getByLabel("Fixture updates", { exact: true })).toHaveText("[]");
    await expect(page.getByLabel("Fixture project updates")).toHaveText("[]");
  });
  test(`linked-project command shared scope and explicit saves at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/task-commands.html");
    await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
    await page.keyboard.press("Tab");
    const layout = page.locator(`[data-properties-layout="${width === 1200 ? "rail" : "inline"}"]`);
    const trigger = layout.getByRole("button", { name: "Edit dispatch target" });
    const select = page.getByRole("combobox", { name: "Linked bb project" });
    const updates = page.getByLabel("Fixture project updates");
    await palette(page, "Change linked BB project");
    await expect(select).toHaveCount(1);
    await expect(select).toBeFocused();
    await expect(select).toHaveText("First workspace");
    await expect(page.getByText("Tracker project: Command fixture")).toBeVisible();
    await expect(
      page.getByText("This link applies to all tasks in Command fixture."),
    ).toBeVisible();
    await expect(updates).toHaveText("[]");
    await page.screenshot({ path: testInfo.outputPath("Linked-project.png") });
    await page.keyboard.press("Enter");
    await expect(page.getByRole("option", { name: "First workspace" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: "Second workspace" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(select).toHaveText("Second workspace");
    await expect(select).toBeFocused();
    await expect(updates).toHaveText("[]");
    await page.keyboard.press("Escape");
    await expect(select).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(updates).toHaveText("[]");

    await palette(page, "Change linked BB project");
    await expect(select).toBeFocused();
    await expect(select).toHaveText("First workspace");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("option", { name: "First workspace" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: "Second workspace" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(select).toHaveText("Second workspace");
    await expect(select).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Unlink", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    const saved = [{ projectId: "project-1", linkedBbProjectId: "proj_second" }];
    await expect(updates).toHaveText(JSON.stringify(saved));
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveText("Second workspace");

    await page.keyboard.press("Alt+2");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue("Task 2");
    await palette(page, "Change linked BB project");
    await expect(select).toBeFocused();
    await expect(select).toHaveText("Second workspace");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Unlink", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(updates).toHaveText(
      JSON.stringify([...saved, { projectId: "project-1", linkedBbProjectId: null }]),
    );
    await expect(select).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveText("Link a bb project…");
    await palette(page, "Change linked BB project");
    await expect(select).toBeFocused();
    await expect(select).toHaveText("Not linked");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(page.getByLabel("Fixture updates", { exact: true })).toHaveText("[]");
    await expect(page.getByLabel("Fixture delegations")).toHaveText("[]");
    await page.keyboard.press("Alt+0");
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await expect(page.getByText("Tasks: Change linked BB project", { exact: true })).toBeHidden();
    await page.keyboard.press("Escape");
  });
  test(`linked-project waits for palette focus restoration at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/task-commands.html?delayedPaletteHandoff");
    await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
    await page.keyboard.press("Tab");
    await palette(page, "Change linked BB project");
    await expect(page.getByLabel("Fixture palette handoffs")).toHaveText("1");
    await expect(page.getByRole("combobox", { name: "Linked bb project" })).toBeFocused();
    await expect(page.getByLabel("Fixture project updates")).toHaveText("[]");
    await page.keyboard.press("Escape");
    const layout = page.locator(`[data-properties-layout="${width === 1200 ? "rail" : "inline"}"]`);
    await expect(layout.getByRole("button", { name: "Edit dispatch target" })).toBeFocused();
  });
  test(`due-date command explicit choices and focus at ${width}px`, async ({ page }, testInfo) => {
    await page.clock.setFixedTime(new Date("2026-07-15T12:00:00"));
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/task-commands.html");
    await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
    await page.keyboard.press("Tab");
    const layout = page.locator(`[data-properties-layout="${width === 1200 ? "rail" : "inline"}"]`);
    const input = page.getByRole("dialog").getByLabel("Due date", { exact: true });
    const updates = page.getByLabel("Fixture updates");
    await palette(page, "Set due date");
    await expect(input).toHaveCount(1);
    await expect(input).toBeFocused();
    await expect(updates).toHaveText("[]");
    await page.screenshot({ path: testInfo.outputPath("Set-due-date.png") });
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(layout.getByRole("button", { name: "Set due date", exact: true })).toBeFocused();
    await expect(updates).toHaveText("[]");

    await palette(page, "Set due date");
    await expect(input).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: /^Next week/ })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: /^Tomorrow/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(updates).toHaveText(JSON.stringify([{ taskId: "task-1", dueDate: "2026-07-16" }]));
    await expect(input).toHaveCount(0);
    await expect(layout.getByRole("button", { name: "16 Jul", exact: true })).toBeFocused();

    await palette(page, "Set due date");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("2026-07-16");
    await page.keyboard.press("Alt+ArrowDown");
    await page.keyboard.press("ArrowRight");
    await expect(updates).toHaveText(
      JSON.stringify([
        { taskId: "task-1", dueDate: "2026-07-16" },
        { taskId: "task-1", dueDate: "2026-07-17" },
      ]),
    );
    await expect(input).toHaveCount(0);
    await expect(layout.getByRole("button", { name: "17 Jul", exact: true })).toBeFocused();

    await palette(page, "Set due date");
    await expect(input).toBeFocused();
    const remove = page.getByRole("button", { name: "Remove due date" });
    {
      const runStep = async () => {
        await page.keyboard.press("Tab");
        if (await remove.evaluate((element) => element === document.activeElement)) {
          return { kind: "break" } as const;
        }
      };
      for await (const stepResult of (async function* () {
        for (let step = 0; step < 5; step += 1) {
          yield runStep();
        }
      })()) {
        if (stepResult?.kind === "break") {
          break;
        }
      }
    }
    await expect(remove).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(updates).toHaveText(
      JSON.stringify([
        { taskId: "task-1", dueDate: "2026-07-16" },
        { taskId: "task-1", dueDate: "2026-07-17" },
        { taskId: "task-1", dueDate: null },
      ]),
    );
    await expect(layout.getByRole("button", { name: "Set due date", exact: true })).toBeFocused();

    await page.keyboard.press("Alt+2");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue("Task 2");
    await palette(page, "Set due date");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: /^Tomorrow/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(updates).toHaveText(
      JSON.stringify([
        { taskId: "task-1", dueDate: "2026-07-16" },
        { taskId: "task-1", dueDate: "2026-07-17" },
        { taskId: "task-1", dueDate: null },
        { taskId: "task-2", dueDate: "2026-07-16" },
      ]),
    );
    await page.keyboard.press("Alt+0");
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await expect(page.getByRole("textbox", { name: "Find command" })).toBeFocused();
    await expect(page.getByText("Tasks: Set due date", { exact: true })).toBeHidden();
    await page.keyboard.press("Escape");
  });
  test(`property command focus and keyboard saves at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/tests/task-commands.html");
    await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
    await page.keyboard.press("Tab");
    const layout = page.locator(`[data-properties-layout="${width === 1200 ? "rail" : "inline"}"]`);
    await expect(layout).toBeVisible();
    await Array.fromAsync(
      [
        ["Change status", "Todo", "Done", { taskId: "task-1", status: "done" }],
        ["Set priority", "No priority", "High", { taskId: "task-1", priority: "high" }],
        ["Edit labels", "Edit labels", "frontend", { taskId: "task-1", labelIds: ["label-1"] }],
      ] as const,
      async ([title, triggerName, choice, expected]) => {
        const updatesBefore = await page.getByLabel("Fixture updates").textContent();
        await palette(page, title);
        const role = title === "Edit labels" ? "option" : "menuitem";
        await expect(page.getByRole(role, { name: choice, exact: true })).toBeVisible();
        if (role === "option") {
          await expect(page.getByPlaceholder("Add labels…")).toBeFocused();
        } else {
          await expect(page.getByRole("menuitem").first()).toBeFocused();
        }
        await page.screenshot({ path: testInfo.outputPath(`${title.replaceAll(" ", "-")}.png`) });
        await page.keyboard.press("Escape");
        await expect(layout.getByRole("button", { name: triggerName, exact: true })).toBeFocused();
        await expect(page.getByLabel("Fixture updates")).toHaveText(
          updatesBefore ?? missingValue("Expected updatesBefore"),
        );
        await palette(page, title);
        if (role === "option") {
          await expect(page.getByPlaceholder("Add labels…")).toBeFocused();
        } else {
          await expect(page.getByRole("menuitem").first()).toBeFocused();
        }
        if (role === "option") {
          await page.keyboard.press("Enter");
        } else {
          await Array.fromAsync(
            (function* () {
              for (let step = 0; step < (title === "Change status" ? 4 : 1); step += 1) {
                yield step;
              }
            })(),
            async (step) => {
              await page.keyboard.press(width === 650 ? "Tab" : "ArrowDown");
              await expect(page.getByRole("menuitem").nth(step + 1)).toBeFocused();
            },
          );
          await expect(page.getByRole(role, { name: choice, exact: true })).toBeFocused();
          await page.keyboard.press("Enter");
        }
        await expect
          .poll(async () =>
            JSON.parse(
              (await page.getByLabel("Fixture updates").textContent()) ??
                missingValue("Expected a non-null value"),
            ),
          )
          .toContainEqual(expected);
        if (role === "option") {
          await page.keyboard.press("Escape");
        }
      },
    );
    await page.keyboard.press("Alt+2");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue("Task 2");
    await palette(page, "Set priority");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+0");
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await expect(page.getByRole("textbox", { name: "Find command" })).toBeFocused();
    await expect(page.getByText("Tasks: Set priority", { exact: true })).toBeHidden();
    await page.keyboard.press("Escape");
  });
}
