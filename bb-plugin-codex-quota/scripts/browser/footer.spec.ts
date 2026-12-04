import {
  test,
  expect,
  sizes,
  viewport,
  noOverflow,
  capture,
  jsonEvidence,
  runInOrder,
} from "./fixtures.js";

const cases = [
  ["fresh", "fresh", "63%", "63%", "verified"],
  ["aged", "stale · Observation at least 5 minutes old", "63%", "63%", "verified"],
  ["expired", "unavailable · Observation expired", "—", "Unavailable", "verified"],
  ["network", "stale · Allowance refresh failed", "63%", "63%", "verified"],
  ["auth", "unavailable · Pi Codex sign-in required", "—", "Unavailable", "unknown"],
  [
    "credentials",
    "unavailable · Pi Codex sign-in could not be read",
    "—",
    "Unavailable",
    "unknown",
  ],
  ["offline", "unavailable · Machine offline", "—", "Unavailable", "verified"],
] as const;
for (const width of sizes) {
  for (const [scenario, observation, allowance, retained, identity] of cases) {
    test(`footer ${scenario} hover and keyboard at ${width}px`, async ({ page }, info) => {
      await viewport(page, width);
      await page.goto(`/footer.html?state=${scenario}`);
      await expect(page).toHaveTitle("Quota footer fixture");
      const button = page.getByRole("button", { exact: true, name: "Quota" });
      const badge = button.locator("[data-codex-quota-badge] > [title]");
      await expect(badge).toHaveText(allowance);
      const detail = observation.replace(" · ", "; ");
      await expect(button).toHaveAccessibleDescription(new RegExp(`MacBook; ${detail};`, "u"));
      if (identity === "unknown") {
        await expect(button).toHaveAccessibleDescription(/account identity unverified/u);
      }
      await button.hover();
      const tooltip = page.getByRole("tooltip");
      if (scenario === "fresh") {
        await expect(tooltip.getByText(retained, { exact: true })).toBeVisible();
        await expect(tooltip).not.toContainText(/\bok\b|refresh failed/u);
      } else {
        await expect(tooltip.getByText(observation, { exact: true })).toBeVisible();
      }
      if (retained === "Unavailable") {
        await expect(tooltip.getByLabel("Unavailable")).toHaveText("—");
        await expect(tooltip).not.toContainText("63%");
      } else {
        await expect(tooltip.getByText(retained, { exact: true })).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(tooltip).toHaveCount(0);
      await page.mouse.move(width - 1, 1);
      await page.getByRole("link", { exact: true, name: "Settings" }).focus();
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await expect(
        tooltip.getByText(scenario === "fresh" ? retained : observation, { exact: true }),
      ).toBeVisible();
      await expect(button).toHaveAccessibleDescription(new RegExp(`MacBook; ${detail};`, "u"));
      const layout = await tooltip.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const paragraphs = element.querySelectorAll("p");
        let overflowing = false;
        for (let index = 0; index < paragraphs.length; index += 1) {
          const paragraph = paragraphs.item(index);
          overflowing ||= paragraph.scrollWidth > paragraph.clientWidth;
        }
        return {
          bottom: box.bottom,
          left: box.left,
          overflowing,
          right: box.right,
          top: box.top,
          viewport: { height: innerHeight, width: innerWidth },
        };
      });
      expect(layout.left).toBeGreaterThanOrEqual(0);
      expect(layout.right).toBeLessThanOrEqual(width);
      expect(layout.top).toBeGreaterThanOrEqual(0);
      expect(layout.bottom).toBeLessThanOrEqual(layout.viewport.height);
      expect(layout.overflowing).toBe(false);
      await noOverflow(page);
      await jsonEvidence(info, "footer-facts.json", {
        accessible: await button.ariaSnapshot(),
        allowance,
        description: await button.getAttribute("aria-describedby"),
        identity,
        layout,
        limits: [
          "Synthetic host/RPC/clock and native DOM fixture. Not installed BB or screen-reader speech acceptance.",
        ],
        observation,
        retained,
        scenario,
        tooltip: await tooltip.ariaSnapshot(),
      });
      await capture(page, info, `footer-${scenario}-${width}`);
    });
  }

  for (const [scenario, badgeText, tooltipChecks] of [
    ["dual", "63%·72%", ["Codex", "Antigravity", "63%", "72%"]],
    [
      "dual-degraded",
      "12%·—",
      ["Codex", "Antigravity", "12%", "unavailable · Antigravity sign-in required"],
    ],
  ] as const) {
    test(`footer ${scenario} inline readout and tooltip at ${width}px`, async ({ page }, info) => {
      await viewport(page, width);
      await page.goto(`/footer.html?state=${scenario}`);
      const button = page.getByRole("button", { exact: true, name: "Quota" });
      const badge = button.locator("[data-codex-quota-badge] > [title]");
      await expect(badge).toHaveText(badgeText);
      await expect(button.locator("[data-codex-quota-badge]")).toHaveAttribute(
        "data-bb-plugin",
        "codex-quota",
      );
      await runInOrder(["codex", "antigravity"] as const, async (provider) => {
        const icon = badge.locator(`[data-provider-icon="${provider}"]`);
        await expect(icon).toBeVisible();
        const box = await icon.boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(12);
        expect(box?.width ?? 0).toBeLessThanOrEqual(16);
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(12);
        expect(box?.height ?? 0).toBeLessThanOrEqual(16);
      });
      const fit = await button.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const badgeBox = el
          .querySelector("[data-codex-quota-badge] > [title]")
          ?.getBoundingClientRect();
        return {
          contained:
            badgeBox !== undefined &&
            badgeBox.top >= box.top - 1 &&
            badgeBox.bottom <= box.bottom + 1 &&
            badgeBox.right <= box.right + 1,
          overflowX: el.scrollWidth > el.clientWidth,
        };
      });
      expect(fit.contained).toBe(true);
      expect(fit.overflowX).toBe(false);
      await button.hover();
      const tooltip = page.getByRole("tooltip");
      await runInOrder(tooltipChecks, async (expectedText) => {
        await expect(tooltip.getByText(expectedText, { exact: true })).toBeVisible();
      });
      if (scenario === "dual") {
        const weeklyCell = tooltip.getByText("72%", { exact: true }).locator("..");
        await expect(weeklyCell).toBeVisible();
        await expect(weeklyCell).toContainText("7d ·");
        await expect(tooltip).not.toContainText("99%");
      }
      await expect(tooltip.getByText("MacBook", { exact: true })).toHaveCount(2);
      await expect(tooltip.getByText("Shared account")).toHaveCount(0);
      await expect(tooltip.getByText("Google Antigravity")).toHaveCount(0);
      await noOverflow(page);
      await capture(page, info, `footer-${scenario}-${width}`);
    });
  }
}
