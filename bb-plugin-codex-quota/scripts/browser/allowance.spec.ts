import { capture, expect, noOverflow, reportTheme, test, viewport } from "./fixtures.js";

for (const { state, light, amount, hasLongWindow } of [
  { amount: "0", hasLongWindow: false, light: false, state: "allowance-zero" },
  { amount: "40\u202f247", hasLongWindow: false, light: true, state: "allowance-weekly" },
  {
    amount:
      "12\u202f345\u202f678\u202f901\u202f234\u202f567\u202f890\u202f123\u202f456\u202f789\u202f012",
    hasLongWindow: true,
    light: false,
    state: "allowance-large",
  },
]) {
  test(`${state} aligns in ledger columns and stacks without clipping the balance`, async ({
    page,
  }, info) => {
    await viewport(page, 1280);
    await page.goto(`/calendar.html?state=${state}`);
    if (light) {
      await reportTheme(page, "light");
    }
    const account = page.getByRole("region", { name: "Codex allowance" });
    const balance = account.locator("[data-credit-balance]");
    await expect(balance).toBeVisible();
    expect(await balance.textContent()).toBe(`${amount} credits`);

    if (state === "allowance-weekly") {
      await expect(account.getByLabel("5-hour unavailable")).toHaveText("—");
      await expect(account.getByText("72%", { exact: true })).toBeVisible();
    }

    for (const width of [1280, 375]) {
      await viewport(page, width);
      await noOverflow(page);
      if (hasLongWindow) {
        const label = account.getByText("W" + "w".repeat(23), { exact: true });
        await expect(label).toBeVisible();
        expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
          true,
        );
      }
      const { lines, fits } = await balance.evaluate((element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const range = new Range();
        const rows = new Map<number, string>();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const [offset, char] of [...(node.textContent ?? "")].entries()) {
            if (!/[<\d\u202f]/.test(char)) continue;
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const { top } = range.getBoundingClientRect();
            rows.set(top, (rows.get(top) ?? "") + char);
          }
        }
        return { fits: element.scrollWidth <= element.clientWidth, lines: [...rows.values()] };
      });
      expect(fits).toBe(true);
      expect(lines.map((line) => line.trim()).join("\u202f")).toBe(amount);
      if (!hasLongWindow) {
        expect(lines).toHaveLength(1);
      }
      if (state !== "allowance-zero") {
        await capture(page, info, `${state}-${width}`);
      }
    }
  });
}

test("allowance-dual renders interleaved Codex and Antigravity rows and inline additional disclosure", async ({
  page,
}, info) => {
  for (const width of [1280, 375]) {
    await viewport(page, width);
    await page.goto("/calendar.html?state=allowance-dual");
    const codex = page.getByRole("region", { name: "Codex allowance" });
    const antigravityA = page.getByRole("region", { name: "Antigravity Host A allowance" });
    const antigravityB = page.getByRole("region", { name: "Antigravity Host B allowance" });
    await expect(codex.getByText("Host A · Host B", { exact: true })).toBeVisible();
    await expect(codex.getByText("Shared account")).toHaveCount(0);
    await expect(codex.getByText("42%", { exact: true })).toBeVisible();
    await expect(codex.getByRole("link", { name: "Open Codex Usage" })).toBeVisible();
    await expect(antigravityA.getByText("Antigravity", { exact: true })).toBeVisible();
    await expect(antigravityA.getByText("Host A", { exact: true })).toBeVisible();
    await expect(antigravityA.getByText("Google Antigravity")).toHaveCount(0);
    await expect(antigravityA.getByText("99%", { exact: true })).toBeVisible();
    await expect(antigravityA.getByText("Full", { exact: true })).toBeVisible();
    await expect(antigravityA.getByRole("link", { name: "Open Codex Usage" })).toHaveCount(0);
    await expect(antigravityB.getByText("Host B", { exact: true })).toBeVisible();
    await expect(
      antigravityB.getByText("Antigravity sign-in required", { exact: true }),
    ).toBeVisible();

    const disclosure = antigravityA.getByRole("button", { name: "Claude & GPT 84% / 92%" });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect(antigravityA.getByText("Claude and GPT models", { exact: true })).toBeVisible();
    await expect(antigravityA.getByText("84%", { exact: true })).toBeVisible();
    await expect(antigravityA.getByText("92%", { exact: true })).toBeVisible();
    await noOverflow(page);
    await capture(page, info, `allowance-dual-${width}`);
  }
});
