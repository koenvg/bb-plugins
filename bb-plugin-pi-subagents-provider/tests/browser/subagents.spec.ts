import type { Locator } from "@playwright/test";
import { test, expect } from "./fixture.js";

const label =
  "delegate reviewing captured conversation attribution and repeated labels across narrow Subagents panels without changing the original source text";

const ellipsis = async function ellipsis(locator: Locator) {
  await expect(locator).toHaveCSS("text-overflow", "ellipsis");
  await expect(locator).toHaveCSS("white-space", "nowrap");
  await expect(locator).toHaveCSS("overflow-x", "hidden");
  expect(await locator.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
};

const paintedReference = async function paintedReference(locator: Locator, text: string) {
  await expect(locator).toHaveText(text);
  await expect(locator).toBeVisible();
  const facts = await locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    let unclipped =
      rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const bounds = parent.getBoundingClientRect();
      const css = getComputedStyle(parent);
      if (css.overflowX !== "visible") {
        unclipped &&= rect.left >= bounds.left && rect.right <= bounds.right;
      }
      if (css.overflowY !== "visible") {
        unclipped &&= rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      }
    }
    const previous = node.previousElementSibling?.getBoundingClientRect();
    return {
      color: style.color,
      height: rect.height,
      hit: hit === node || node.contains(hit),
      opacity: style.opacity,
      separated: !previous || previous.right <= rect.left,
      unclipped,
      visibility: style.visibility,
      width: rect.width,
    };
  });
  expect(facts.width).toBeGreaterThan(4);
  expect(facts.height).toBeGreaterThan(8);
  expect(facts.unclipped, "Reference fits viewport and every clipping ancestor").toBe(true);
  expect(facts.hit, "Reference is painted above other elements").toBe(true);
  expect(facts.separated, "Truncated label does not overlap reference").toBe(true);
  expect(facts.color).not.toBe("rgba(0, 0, 0, 0)");
  expect(facts.opacity).toBe("1");
  expect(facts.visibility).toBe("visible");
};

test("live captures preserve the reading position and focus", async ({ page }) => {
  await page.setViewportSize({ height: 520, width: 375 });
  await page.goto("/?scenario=reader");
  const agents = page.getByRole("tab", { exact: true, name: "Agents" });
  await page.getByRole("button", { name: /Review alpha captured attribution.*Entry 4/u }).click();
  const alpha = page.getByRole("tab", { exact: true, name: label });
  const reader = page.getByRole("region", { name: "Captured conversation" });
  await reader.locator(".pi-subagents-conversation > summary").click();
  const anchor = reader.locator("summary").filter({ hasText: /^Captured tool 9\s*Call/u });
  await anchor.evaluate((node) => {
    node.scrollIntoView({ block: "center" });
    (node as HTMLElement).focus({ preventScroll: true });
  });
  await expect(anchor).toBeFocused();
  const position = () => anchor.evaluate((node) => node.getBoundingClientRect().top);
  const before = await position();
  const bounds = await reader.boundingBox();
  expect(bounds).not.toBeNull();
  expect(before).toBeGreaterThan(bounds?.y ?? 0);
  expect(before).toBeLessThan((bounds?.y ?? 0) + (bounds?.height ?? 0));

  // Keep native scroll anchoring from making a missing reader snapshot pass.
  await reader.evaluate((node) => node.style.setProperty("overflow-anchor", "none"));
  await page.evaluate(() => window.postMessage("prepend captured messages", location.origin));
  await expect(reader.getByText("Newly available capture from earlier in the run.")).toBeAttached();
  await expect(anchor).toBeFocused();
  await expect.poll(async () => Math.abs((await position()) - before)).toBeLessThan(2);

  const scroll = await reader.evaluate((node) => node.scrollTop);
  expect(scroll).toBeGreaterThan(0);
  await agents.click();
  await alpha.click();
  await expect.poll(() => reader.evaluate((node) => node.scrollTop)).toBe(scroll);

  await anchor.focus();
  await page.evaluate(() => window.postMessage("evict alpha capture", location.origin));
  await expect(
    page.getByText(/This agent is outside the available captured history/u),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "Unavailable agent" })).toBeFocused();
});

for (const scenario of ["reader", "reader-layout"]) {
  test(`live captures preserve the unfocused midpoint in ${scenario}`, async ({ page }) => {
    await page.setViewportSize({ height: 520, width: 375 });
    await page.goto(`/?scenario=${scenario}`);
    await page.getByRole("button", { name: /Review alpha captured attribution.*Entry 4/u }).click();
    const tab = page.getByRole("tab", { exact: true, name: label });
    const reader = page.getByRole("region", { name: "Captured conversation" });
    await reader.locator(".pi-subagents-conversation > summary").click();
    await tab.focus();
    const anchor = await reader.evaluateHandle((node) => {
      node.style.setProperty("overflow-anchor", "none");
      const rect = node.getBoundingClientRect();
      const middle = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
      const summary = Array.from(node.querySelectorAll("summary")).find((item) =>
        item.textContent.startsWith("Captured tool 9"),
      );
      if (!summary) {
        throw new Error("Missing test anchor");
      }
      const bounds = summary.getBoundingClientRect();
      node.scrollTop += bounds.top + bounds.height / 2 - middle;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, middle);
      if (!node.scrollTop || !hit || !summary.contains(hit)) {
        throw new Error("Summary missed reader midpoint");
      }
      return hit;
    });
    const before = await anchor.evaluate((node) => node.getBoundingClientRect().top);
    await expect(tab).toBeFocused();
    await page.evaluate(() => window.postMessage("prepend captured messages", location.origin));
    await expect(
      reader.getByText("Newly available capture from earlier in the run."),
    ).toBeAttached();
    if (scenario === "reader-layout") {
      await expect(page.getByText("Host header expanded")).toBeVisible();
    }
    await expect(tab).toBeFocused();
    await expect
      .poll(() =>
        anchor.evaluate(
          (node, top) =>
            node.isConnected ? Math.abs(node.getBoundingClientRect().top - top) : Infinity,
          before,
        ),
      )
      .toBeLessThan(2);
  });
}

for (const size of [
  { name: "wide", narrow: false, path: "/", width: 1280 },
  { name: "360px panel in wide viewport", narrow: true, path: "/?layout=panel", width: 1280 },
  { name: "375px viewport", narrow: true, path: "/", width: 375 },
]) {
  test(`repeated labels keep captured identity at ${size.name}`, async ({ page }, info) => {
    await page.setViewportSize({ height: 900, width: size.width });
    await page.goto(size.path);
    const agents = page.getByRole("tab", { exact: true, name: "Agents" });
    const overview = page.getByRole("tabpanel", { exact: true, name: "Agents" });
    const betaRow = overview.getByRole("button", {
      name: /Review beta captured attribution.*Entry 3/u,
    });
    const alphaRow = overview.getByRole("button", {
      name: /Review alpha captured attribution.*Entry 4/u,
    });
    await expect(agents).toHaveAttribute("aria-selected", "true");
    await expect(agents).toHaveAccessibleDescription(
      "4 observed entries in available history. Not an active-worker count.",
    );
    await expect(agents.locator(".pi-subagents-tab-count")).toHaveText("4");
    await expect(overview.getByRole("button")).toHaveCount(4);
    await expect(
      page.getByText("Read-only · Captured observations, not a live feed.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("status").filter({ hasText: "2 entries omitted by the capture budget." }),
    ).toBeVisible();
    await expect(
      page.getByRole("status").filter({
        hasText:
          "Available history is bounded to the newest 64 extension-state events. Older observations may be absent.",
      }),
    ).toBeVisible();
    if (size.path.includes("panel")) {
      expect(
        await page.locator("#root").evaluate((node) => node.getBoundingClientRect().width),
      ).toBe(360);
    }

    await Array.fromAsync(
      [
        [betaRow, "Entry 3"],
        [alphaRow, "Entry 4"],
      ] as const,
      async ([row, entry]) => {
        await expect(row.locator(".pi-subagents-label")).toHaveText(label);
        await expect(row.locator(".pi-subagents-label")).toHaveAttribute("title", label);
        await paintedReference(row.locator(".pi-subagents-reference"), entry);
        if (size.narrow) {
          await ellipsis(row.locator(".pi-subagents-label"));
          await ellipsis(row.locator(".pi-subagents-purpose"));
        }
      },
    );
    if (size.narrow) {
      await page.screenshot({ path: info.outputPath("narrow-overview.png") });
    }

    await betaRow.click();
    let betaTab = page.getByRole("tab", { exact: true, name: label });
    await expect(betaTab).toHaveAttribute("aria-selected", "true");
    await agents.click();
    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await expect(alphaRow).toBeFocused();
    await page.keyboard.press("Enter");
    const alphaTab = page.getByRole("tab", { exact: true, name: `${label} Entry 4` });
    betaTab = page.getByRole("tab", { exact: true, name: `${label} Entry 3` });
    await expect(page.getByRole("tab")).toHaveCount(3);
    await expect(alphaTab).toBeFocused();
    await expect(alphaTab).toHaveAttribute("aria-selected", "true");
    await paintedReference(alphaTab.locator(".pi-subagents-tab-reference"), "4");
    await expect(alphaTab.locator(".pi-subagents-tab-label")).toHaveText(label);
    await ellipsis(alphaTab.locator(".pi-subagents-tab-label"));

    const alphaPanel = page.getByRole("tabpanel", { exact: true, name: `${label} Entry 4` });
    await expect(alphaPanel.getByRole("heading", { exact: true, name: label })).toBeVisible();
    await alphaPanel.locator(".pi-subagents-task > summary").click();
    await expect(alphaPanel.locator(".pi-subagents-task .pi-subagents-prose")).toBeVisible();
    expect(await alphaPanel.locator(".pi-subagents-task .pi-subagents-prose").textContent()).toBe(
      "Review alpha captured attribution and confirm that the repeated label selects only the intended conversation.\n\nKeep alpha task line two exactly as captured.",
    );
    await alphaPanel.locator(".pi-subagents-conversation > summary").click();
    await expect(
      alphaPanel.getByText("ALPHA transcript sentinel. Attribution belongs to alpha.", {
        exact: true,
      }),
    ).toBeVisible();
    await alphaPanel.locator(".pi-subagents-capture > summary").click();
    const transcript = alphaPanel.getByRole("region", { name: "Captured conversation" });
    await alphaPanel.getByRole("button", { exact: true, name: "Final output" }).focus();
    await page.keyboard.press("Tab");
    await expect(transcript).toBeFocused();
    if (size.width === 375) {
      await page.setViewportSize({ height: 420, width: size.width });
      await page.keyboard.press("PageDown");
      await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      await page.setViewportSize({ height: 900, width: size.width });
    }
    await expect(
      alphaPanel.getByText("Run captured-alpha-run · background · subagent", { exact: true }),
    ).toBeVisible();
    await expect(
      alphaPanel.getByText("1 transcript entries omitted.", { exact: true }),
    ).toBeVisible();
    await alphaPanel.getByRole("button", { exact: true, name: "Final output" }).click();
    await expect(alphaPanel.getByRole("region", { name: "Final output" })).toBeFocused();
    await expect(alphaPanel.locator(".pi-subagents-output .pi-subagents-prose")).toHaveText(
      "ALPHA final-output sentinel. Only the alpha review is complete.",
    );

    await alphaTab.click();
    await page.keyboard.press("ArrowLeft");
    await expect(betaTab).toBeFocused();
    await expect(betaTab).toHaveAttribute("aria-selected", "true");
    await paintedReference(betaTab.locator(".pi-subagents-tab-reference"), "3");
    await expect(betaTab.locator(".pi-subagents-tab-label")).toHaveText(label);
    await ellipsis(betaTab.locator(".pi-subagents-tab-label"));
    const betaPanel = page.getByRole("tabpanel", { exact: true, name: `${label} Entry 3` });
    await betaPanel.locator(".pi-subagents-task > summary").click();
    await expect(betaPanel.locator(".pi-subagents-task .pi-subagents-prose")).toBeVisible();
    expect(await betaPanel.locator(".pi-subagents-task .pi-subagents-prose").textContent()).toBe(
      "Review beta captured attribution and confirm that the repeated label selects only the intended conversation.\n\nKeep beta task line two exactly as captured.",
    );
    await betaPanel.locator(".pi-subagents-conversation > summary").click();
    await expect(
      betaPanel.getByText("BETA transcript sentinel. Attribution belongs to beta.", {
        exact: true,
      }),
    ).toBeVisible();
    await betaPanel.locator(".pi-subagents-capture > summary").click();
    await expect(
      betaPanel.getByText("Run captured-beta-run · background · subagent", { exact: true }),
    ).toBeVisible();
    await expect(
      betaPanel.getByText("3 transcript entries omitted.", { exact: true }),
    ).toBeVisible();
    await betaPanel.getByRole("button", { exact: true, name: "Final output" }).click();
    await expect(betaPanel.getByRole("region", { name: "Final output" })).toBeFocused();
    await expect(betaPanel.locator(".pi-subagents-output .pi-subagents-prose")).toHaveText(
      "BETA final-output sentinel. Only the beta review is complete.",
    );

    const retainedPanelId = await betaPanel.getAttribute("id");
    await betaTab.click();
    await page.keyboard.press("ArrowRight");
    await expect(alphaTab).toBeFocused();
    await expect(alphaPanel).toBeVisible();
    if (size.narrow) {
      await page.screenshot({ path: info.outputPath("narrow-selected-alpha.png") });
    }
    const closedPanelId = await alphaPanel.getAttribute("id");
    const closeAlpha = page.getByRole("button", {
      exact: true,
      name: `Close ${label} Entry 4 tab`,
    });
    await expect(closeAlpha).toHaveAttribute("title", "Close view only. Does not stop the run.");
    await closeAlpha.click();
    await expect(page.locator(`[id="${closedPanelId}"]`)).toHaveCount(0);
    await expect(page.locator(`[id="${retainedPanelId}"]`)).toBeVisible();
    const remainingTab = page.getByRole("tab", { exact: true, name: label });
    const remainingPanel = page.getByRole("tabpanel", { exact: true, name: label });
    await expect(remainingTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab")).toHaveCount(2);
    await expect(remainingPanel.locator(".pi-subagents-output .pi-subagents-prose")).toHaveText(
      "BETA final-output sentinel. Only the beta review is complete.",
    );
    await expect(
      remainingPanel.getByText("Run captured-beta-run · background · subagent", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { exact: true, name: `Close ${label} tab` }),
    ).toBeAttached();
    await agents.click();
    await expect(overview).toBeVisible();
    await expect(agents.locator(".pi-subagents-tab-count")).toHaveText("4");
    await expect(overview.getByRole("button")).toHaveCount(4);
    await expect(betaRow).toHaveAttribute("data-open", "true");
    await expect(alphaRow).toHaveAttribute("data-open", "false");
    await expect(betaRow.getByLabel("Execution state: complete")).toBeVisible();
    await expect(alphaRow.getByLabel("Execution state: complete")).toBeVisible();
    await alphaRow.click();
    await expect(page.getByRole("tab")).toHaveCount(3);
    await expect(alphaTab).toHaveAttribute("aria-selected", "true");
    await expect(alphaPanel.locator(".pi-subagents-output .pi-subagents-prose")).toHaveText(
      "ALPHA final-output sentinel. Only the alpha review is complete.",
    );
  });
}

for (const layout of ["wide", "panel"]) {
  test(`reported activity stays visible and separate from execution in the ${layout} layout`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ height: 900, width: 1280 });
    await page.goto(`/?scenario=activity${layout === "panel" ? "&layout=panel" : ""}`);
    const overview = page.getByRole("navigation", { name: "Observed children" });
    const observation = "Last observed activity: Needs attention · Reported tool: bash";
    const attention = overview.getByRole("button", {
      name: /Review captured activity.*Entry 1 running Last observed activity: Needs attention/u,
    });
    await expect(attention.locator(".pi-subagents-activity")).toHaveText(observation);
    await expect(attention.locator(".pi-subagents-activity")).toBeVisible();
    await expect(attention.getByLabel("Execution state: running")).toBeVisible();
    const tool = overview.getByRole("button", { name: /Long-running verification/u });
    const longTool = `Last observed activity: "active_long_running" · Reported tool: synthetic_verification_tool_${"long_name_".repeat(
      12,
    )}`;
    await expect(tool.locator(".pi-subagents-activity")).toHaveText(longTool);
    await expect(tool.locator(".pi-subagents-activity")).toBeVisible();
    await expect(tool.locator(".pi-subagents-activity")).toHaveCSS("overflow-wrap", "anywhere");
    expect(
      await tool
        .locator(".pi-subagents-activity")
        .evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await expect(
      overview
        .getByRole("button", { name: /Package-paused review/u })
        .getByLabel("Execution state: paused"),
    ).toBeVisible();
    await expect(
      overview
        .getByRole("button", { name: /Legacy activity record/u })
        .locator(".pi-subagents-activity"),
    ).toHaveText("waiting");
    await expect(
      overview
        .getByRole("button", { name: /Reported waiting token/u })
        .locator(".pi-subagents-activity"),
    ).toHaveText('Last observed activity: "waiting" · Reported tool: bg_wait');
    await expect(
      overview
        .getByRole("button", { name: /Review captured activity.*Entry 7/u })
        .getByLabel("Execution state: running"),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath("activity-overview.png") });
    await attention.click();
    const detail = page.getByRole("article", { name: "Child detail" });
    await expect(detail.locator("header .pi-subagents-activity")).toHaveText(observation);
    await expect(detail.locator("header .pi-subagents-activity")).toBeVisible();
    await expect(detail.getByLabel("Execution state: running")).toBeVisible();
    await expect(detail.locator(".pi-subagents-capture .pi-subagents-activity")).toHaveCount(0);
    await page.getByRole("tab", { exact: true, name: "Agents" }).click();
    await overview.getByRole("button", { name: /Completed review/u }).click();
    const terminal = page.getByRole("article", { name: "Child detail" });
    await expect(terminal.getByLabel("Execution state: complete")).toBeVisible();
    await expect(terminal.locator("header .pi-subagents-activity")).toHaveText(
      "Last observed activity: Needs attention · Reported tool: read",
    );
    await expect(terminal.locator("header .pi-subagents-activity")).toBeVisible();
    await terminal.getByRole("button", { exact: true, name: "Final output" }).click();
    await expect(terminal.getByRole("region", { name: "Final output" })).toBeFocused();
    await expect(terminal.locator(".pi-subagents-output .pi-subagents-prose")).toHaveText(
      "SYNTHETIC retained final answer. Attention does not erase this result.",
    );
    await page.screenshot({ path: info.outputPath("activity-terminal.png") });
  });
}
