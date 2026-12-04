import { fail as missingValue } from "node:assert/strict";
import { test, expect } from "@playwright/test";

test("a completion lookup error retains the status draft and permits manual retry", async ({
  page,
}) => {
  await page.goto("/tests/creator-thread.html?completion-unavailable");
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    "Creator-thread follow-up",
  );
  await page
    .getByRole("button", { exact: true, name: "Backlog" })
    .filter({ visible: true })
    .click();
  await page.getByRole("menuitem", { exact: true, name: "Done" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not inspect attached thread pull requests",
  );
  await expect(page.getByLabel("Stored task status")).toHaveText("backlog");
  await expect(
    page.getByRole("button", { exact: true, name: "Done" }).filter({ visible: true }),
  ).toBeVisible();
  await page.getByRole("button", { exact: true, name: "Retry save" }).click();
  await expect(page.getByLabel("Stored task status")).toHaveText("done");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const attribution = page.getByRole("region", { name: "Creation attribution" });
  await expect(attribution.getByText("Not archived", { exact: true })).toBeVisible();
});

test("creator attribution is visible and opens its saved ID on touch", async ({ browser }) => {
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    viewport: { height: 844, width: 390 },
  });
  try {
    const page = await context.newPage();
    await page.goto("/tests/creator-thread.html");
    const attribution = page.getByRole("region", { name: "Creation attribution" });
    await expect(attribution.getByText("Creator review thread", { exact: true })).toBeVisible();
    await expect(attribution.getByText("thr_creator", { exact: true })).toBeVisible();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await attribution
      .getByRole("button", { name: "Open creator thread thr_creator: Creator review thread" })
      .tap();
    await expect(page.getByLabel("Host navigation")).toHaveText(
      '[{"method":"toThread","threadId":"thr_creator"}]',
    );
    await expect(page.getByLabel("Stored task status")).toHaveText("backlog");
    await page.screenshot({
      fullPage: true,
      path: test.info().outputPath("creator-attribution-touch.png"),
    });
  } finally {
    await context.close();
  }
});

for (const width of [1280, 390]) {
  test(`creator attribution and immediate todo save at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/creator-thread.html");
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
      /Creator-thread follow-up/u,
    );
    const blocked = page.getByRole("region", { name: "Blocked by" });
    const attribution = page.getByRole("region", { name: "Creation attribution" });
    const creator = attribution.getByRole("button", {
      name: "Open creator thread thr_creator: Creator review thread",
    });
    await expect(blocked.getByText("No open blockers.", { exact: true })).toBeVisible();
    await expect(blocked.getByRole("button", { name: /Open creator thread/u })).toHaveCount(0);
    await expect(creator).toBeVisible();
    await page
      .getByRole("button", { exact: true, name: "Backlog" })
      .filter({ visible: true })
      .click();
    await page.getByRole("menuitem", { exact: true, name: "Todo" }).click();
    await expect(page.getByLabel("Stored task status")).toHaveText("todo");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.screenshot({ fullPage: true, path: test.info().outputPath("creator-todo.png") });
    await page.getByRole("button", { exact: true, name: "Archive creator" }).click();
    await expect(attribution.getByText("Archived", { exact: true })).toBeVisible();
    await page.getByRole("button", { exact: true, name: "Unarchive creator" }).click();
    await expect(attribution.getByText("Not archived", { exact: true })).toBeVisible();
    await expect(blocked.getByText("No open blockers.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Stored task status")).toHaveText("todo");
    expect(errors).toEqual([]);
  });

  test(`full creator identifiers and repeated long titles wrap at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/creator-thread.html?long");
    const id = `thr_creator_${"full_saved_identifier_".repeat(5)}`;
    const title =
      "Release readiness review for the shared workspace permissions migration and rollback checks across existing environments "
        .repeat(3)
        .trim();
    const region = page.getByRole("region", { name: "Creation attribution" });
    await expect(region.getByText(id, { exact: true })).toBeVisible();
    await expect(region.getByText(title, { exact: true })).toBeVisible();
    const relation = region.getByRole("button", {
      exact: true,
      name: `Open creator thread ${id}: ${title}`,
    });
    await relation.focus();
    await page.keyboard.press("Enter");
    expect(await relation.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await expect(page.getByLabel("Host navigation")).toHaveText(
      JSON.stringify([{ method: "toThread", threadId: id }]),
    );
    await page.screenshot({
      fullPage: true,
      path: test.info().outputPath("creator-long-identities.png"),
    });
  });
}

test("unavailable creator metadata retains identity without claiming archival", async ({
  page,
}) => {
  await page.goto("/tests/creator-thread.html?unavailable");
  const blocked = page.getByRole("region", { name: "Blocked by" });
  const attribution = page.getByRole("region", { name: "Creation attribution" });
  await expect(
    attribution.getByText("Unavailable. Archive state unknown.", { exact: true }),
  ).toBeVisible();
  await attribution
    .getByRole("button", { exact: true, name: "Open creator thread thr_creator" })
    .click();
  await expect(page.getByLabel("Host navigation")).toHaveText(
    '[{"method":"toThread","threadId":"thr_creator"}]',
  );
  await page.getByRole("button", { exact: true, name: "Archive creator" }).click();
  await expect(blocked.getByText("No open blockers.", { exact: true })).toBeVisible();
  await expect(attribution.getByText("thr_creator", { exact: true })).toBeVisible();
  await expect(
    attribution.getByText("Unavailable. Archive state unknown.", { exact: true }),
  ).toBeVisible();
  await expect(attribution.getByText("Archived", { exact: true })).toHaveCount(0);
  await expect(attribution.getByRole("button", { name: /Remove|Detach|Unlink/u })).toHaveCount(0);
});

test("creator uses a nonblank fallback title", async ({ page }) => {
  await page.goto("/tests/creator-thread.html?fallback");
  const attribution = page.getByRole("region", { name: "Creation attribution" });
  await expect(attribution.getByText("Creator fallback title", { exact: true })).toBeVisible();
  await expect(attribution.getByText("thr_creator", { exact: true })).toBeVisible();
});

test("list subtask expansion survives reload and remains separate from the project list", async ({
  page,
}) => {
  const url = "/tests/creator-thread.html?list&relations=mixed";
  await page.goto(url);
  const child = page.getByRole("button", { name: /Open CRT-4:/u });
  const expand = page.getByRole("button", { name: "Expand subtasks of CRT-1" });
  const collapse = page.getByRole("button", { name: "Collapse subtasks of CRT-1" });
  await expect(expand).toBeVisible();
  await expect(child).toHaveCount(0);
  await expand.click();
  await expect(child).toBeVisible();
  await page.reload();
  await expect(collapse).toBeVisible();
  await expect(child).toBeVisible();

  await page.goto(`${url}&project`);
  await expect(expand).toBeVisible();
  await expect(child).toHaveCount(0);
  await page.goto(url);
  await expect(collapse).toBeVisible();
  await expect(child).toBeVisible();
});

test("board drag and keyboard moves succeed with an open creator", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.goto("/tests/creator-thread.html?board");
  const card = page.getByRole("button", { name: "Open CRT-1: Creator-thread follow-up" });
  await expect(card).toBeVisible();
  const from = (await card.boundingBox()) ?? missingValue("Expected (await card.boundingBox())");
  const to =
    (await page.locator('[data-board-column="todo"]').boundingBox()) ??
    missingValue("Expected a non-null value");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 20, { steps: 10 });
  await page.mouse.up();
  await expect(page.getByLabel("Stored task status")).toHaveText("todo");
  await card.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { exact: true, name: "Backlog" }).click();
  await expect(page.getByLabel("Stored task status")).toHaveText("backlog");
  await card.focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { exact: true, name: "Todo" }).click();
  await expect(page.getByLabel("Stored task status")).toHaveText("todo");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    page
      .locator('[data-board-column="todo"]')
      .getByRole("button", { name: "Open CRT-1: Creator-thread follow-up" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

for (const relations of ["task-only", "mixed"]) {
  for (const width of [1280, 390]) {
    test(`typed task relations ${relations} at ${width}px`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setViewportSize({ height: 900, width });
      await page.goto(`/tests/creator-thread.html?board&relations=${relations}`);
      const card =
        width === 1280
          ? page.getByRole("button", { name: "Open CRT-1: Creator-thread follow-up" })
          : page.locator('[data-task-key="CRT-1"]');
      await expect(card.getByText("Blocked by 1 task", { exact: true })).toBeVisible();
      await page.screenshot({ fullPage: true, path: test.info().outputPath("typed-counts.png") });
      if (relations === "mixed" && width === 1280) {
        const badge = card.getByText("Blocked by 1 task", { exact: true });
        const geometry = await badge.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          const matchingCard = element.closest("[data-task-key]");
          if (!matchingCard) {
            throw new Error("Blocker badge is outside the task card");
          }
          const cardRect = matchingCard.getBoundingClientRect();
          return {
            badgeBottom: rect.bottom,
            badgeLeft: rect.left,
            badgeRight: rect.right,
            badgeScrollWidth: element.scrollWidth,
            badgeTop: rect.top,
            badgeWidth: element.clientWidth,
            cardBottom: cardRect.bottom,
            cardLeft: cardRect.left,
            cardRight: cardRect.right,
            cardTop: cardRect.top,
          };
        });
        await test.info().attach("mixed-board-badge-geometry", {
          body: JSON.stringify(geometry, null, 2),
          contentType: "application/json",
        });
        console.log(`Mixed board badge ${width}px ${JSON.stringify(geometry)}`);
        expect
          .soft(geometry.badgeScrollWidth, "badge must not overflow")
          .toBeLessThanOrEqual(geometry.badgeWidth);
        expect
          .soft(geometry.badgeLeft, "badge stays inside card left")
          .toBeGreaterThanOrEqual(geometry.cardLeft);
        expect
          .soft(geometry.badgeRight, "badge stays inside card right")
          .toBeLessThanOrEqual(geometry.cardRight);
        expect
          .soft(geometry.badgeTop, "badge stays inside card top")
          .toBeGreaterThanOrEqual(geometry.cardTop);
        expect
          .soft(geometry.badgeBottom, "badge stays inside card bottom")
          .toBeLessThanOrEqual(geometry.cardBottom);
      }

      await page.goto(`/tests/creator-thread.html?relations=${relations}`);
      await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
        "Creator-thread follow-up",
      );
      const blocked = page.getByRole("region", { exact: true, name: "Blocked by" });
      const openTask = blocked.getByRole("button", {
        exact: true,
        name: "Open task CRT-2: Approve workspace access",
      });
      const resolvedTask = blocked.getByRole("button", {
        exact: true,
        name: "Open task CRT-3: Confirm rollback coverage",
      });
      await expect(openTask).toBeVisible();
      await expect(
        blocked.getByRole("heading", { name: "Resolved · 1 · not included in open blockers" }),
      ).toBeVisible();
      await expect(resolvedTask).toBeVisible();
      await expect(resolvedTask.getByText("Not an open blocker", { exact: true })).toBeVisible();
      await expect(blocked.getByRole("button", { name: /^Remove /u })).toHaveCount(2);
      const attribution = page.getByRole("region", { name: "Creation attribution" });
      const creator = attribution.getByRole("button", {
        exact: true,
        name: "Open creator thread thr_creator: Creator review thread",
      });
      if (relations === "mixed") {
        await expect(creator).toBeVisible();
        await expect(attribution.getByText("Creator review thread", { exact: true })).toBeVisible();
        await expect(
          attribution.getByRole("button", { name: /Remove|Detach|Unlink/u }),
        ).toHaveCount(0);
        await expect(
          blocked.getByRole("button", { name: /(?:Remove|Detach|Unlink).*thr_creator/u }),
        ).toHaveCount(0);
      } else {
        await expect(creator).toHaveCount(0);
        await expect(attribution).toHaveCount(0);
      }
      await page.screenshot({ fullPage: true, path: test.info().outputPath("task-relations.png") });
      await openTask.click();
      await expect(page.getByLabel("Host navigation")).toHaveText(
        '[{"method":"toPluginPanel","path":"tasks","options":{"subPath":"task/CRT-2"}}]',
      );
      await resolvedTask.focus();
      await page.keyboard.press("Enter");
      const navigation = [
        '{"method":"toPluginPanel","path":"tasks","options":{"subPath":"task/CRT-2"}}',
        '{"method":"toPluginPanel","path":"tasks","options":{"subPath":"task/CRT-3"}}',
      ];
      await expect(page.getByLabel("Host navigation")).toHaveText(`[${navigation.join(",")}]`);
      if (relations === "mixed") {
        await creator.click();
        await expect(page.getByLabel("Host navigation")).toHaveText(
          `[${navigation.join(",")},{"method":"toThread","threadId":"thr_creator"}]`,
        );
        await page.getByRole("button", { exact: true, name: "Archive creator" }).click();
        await expect(creator).toBeVisible();
        await expect(openTask).toBeVisible();
        await expect(resolvedTask).toBeVisible();
        await expect(attribution.getByText("Archived", { exact: true })).toBeVisible();
        const child = page.getByRole("button").filter({
          has: page.getByText("Verify workspace permissions before release", { exact: true }),
        });
        await expect(child.getByText("Blocked by 1 task", { exact: true })).toBeVisible();
        await expect(child.getByText("Blocks 1 task", { exact: true })).toBeVisible();
        await page.screenshot({
          fullPage: true,
          path: test.info().outputPath("archived-mixed-relations.png"),
        });
      }
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [320, 390, 1280]) {
  test(`mixed subtask remains readable without horizontal overflow at ${width}px`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/creator-thread.html?relations=mixed");
    const title = page.getByText("Verify workspace permissions before release", { exact: true });
    const row = page.getByRole("button").filter({ has: title });
    await expect(row).toBeVisible();
    await expect(row.getByText("CRT-4", { exact: true })).toBeVisible();
    await expect(row.getByText("Blocked by 1 task", { exact: true })).toBeVisible();
    await expect(row.getByText("Blocks 1 task", { exact: true })).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ fullPage: true, path: test.info().outputPath("mixed-subtask.png") });
    const geometry = await row.evaluate((element) => {
      const nextTitle = [...element.querySelectorAll("span")].find(
        (entry) => entry.textContent === "Verify workspace permissions before release",
      );
      if (!nextTitle) {
        throw new Error("Missing subtask title inside the row");
      }
      const rect = element.getBoundingClientRect();
      const titleRect = nextTitle.getBoundingClientRect();
      return {
        pageScrollWidth: document.documentElement.scrollWidth,
        pageWidth: document.documentElement.clientWidth,
        rowLeft: rect.left,
        rowRight: rect.right,
        rowScrollWidth: element.scrollWidth,
        rowWidth: element.clientWidth,
        titleHeight: titleRect.height,
        titleWidth: titleRect.width,
      };
    });
    await test.info().attach("mixed-subtask-geometry", {
      body: JSON.stringify(geometry, null, 2),
      contentType: "application/json",
    });
    console.log(`Mixed subtask ${width}px ${JSON.stringify(geometry)}`);
    expect.soft(geometry.titleWidth, "readable subtask title width").toBeGreaterThanOrEqual(80);
    expect.soft(geometry.titleHeight, "nonzero subtask title height").toBeGreaterThan(0);
    expect
      .soft(geometry.rowScrollWidth, "subtask row must not overflow")
      .toBeLessThanOrEqual(geometry.rowWidth);
    expect
      .soft(geometry.pageScrollWidth, "page must not overflow")
      .toBeLessThanOrEqual(geometry.pageWidth);
    expect.soft(geometry.rowRight, "row stays in viewport").toBeLessThanOrEqual(width);
    expect.soft(geometry.rowLeft, "row starts in viewport").toBeGreaterThanOrEqual(0);
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Host navigation")).toHaveText(
      '[{"method":"toPluginPanel","path":"tasks","options":{"subPath":"task/CRT-4"}}]',
    );
    expect(errors).toEqual([]);
  });
}
