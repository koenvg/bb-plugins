import { test, expect, capture, results } from "./fixture";

test.use({ launchOptions: { args: ["--blink-settings=caretBrowsingEnabled=true"] } });
declare global {
  interface Window {
    revealSelectionLines: (start: number | null, end: number | null) => void;
  }
}

const source = `\uFEFF# Dense\r\n${"\n".repeat(30_000)}  alpha **one**\r\n\r\n  beta \`two\`\r\n`;

test("newline-dense Raw keeps bounded DOM, exact text, inclusive reveal and repeated focus", async ({
  page,
}, info) => {
  await page.goto("/tests/selection-preview.html?document=dense");
  await page.getByRole("heading", { exact: true, name: "Dense" }).waitFor();
  const rawButton = page.getByRole("button", { exact: true, name: "Raw" });
  await rawButton.focus();
  await page.keyboard.press("Enter");
  const raw = page.getByLabel("Raw Markdown");
  expect(await raw.textContent()).toBe(source);
  expect(await raw.locator("*").count()).toBeLessThanOrEqual(132);
  await page.evaluate(() => window.revealSelectionLines(30_002, 30_003));
  const first = raw.locator('[data-source-line="30002"]');
  await expect(first).toBeFocused();
  expect(await raw.locator('[data-highlighted="true"]').allTextContents()).toEqual([
    "  alpha **one**\r\n",
    "\r\n",
  ]);
  const bounds = await first.evaluate((element) => {
    const target = element.getBoundingClientRect();
    const panel = element.closest(".markdown-reader");
    if (panel === null) {
      throw new Error('Missing browser fixture value: element.closest(".markdown-reader")');
    }
    const reader = panel.getBoundingClientRect();
    const element2 = panel.querySelector(".mr-toolbar");
    if (element2 === null) {
      throw new Error('Missing browser fixture value: panel.querySelector(".mr-toolbar")');
    }
    const toolbar = element2.getBoundingClientRect();
    return { visible: target.top >= toolbar.bottom && target.bottom <= reader.bottom };
  });
  expect(bounds).toEqual({ visible: true });
  await rawButton.focus();
  await page.evaluate(() => window.revealSelectionLines(30_002, 30_003));
  await expect(first).toBeFocused();
  expect(await raw.textContent()).toBe(source);
  expect(await raw.locator("*").count()).toBeLessThanOrEqual(132);
  expect(
    await page.evaluate(() => window.selectionFixture.inspection.rpcCalls.map((c) => c.method)),
  ).toEqual(["read_document"]);
  await results(info, {
    exactSource: (await raw.textContent()) === source,
    focusedLine: await first.getAttribute("data-source-line"),
    rawElements: await raw.locator("*").count(),
    repeatedIntent: true,
    sourceBytes: Buffer.byteLength(source),
    ...bounds,
  });
  await capture(page, info, "dense-raw-range");
  const scrollBeforeClear = await raw.evaluate((element) => {
    const ancestor = element.closest(".markdown-reader");
    if (ancestor === null) {
      throw new Error('Missing browser fixture value: element.closest(".markdown-reader")');
    }
    return {
      page: window.scrollY,
      reader: ancestor.scrollTop,
    };
  });
  await page.evaluate(() => window.revealSelectionLines(null, null));
  await expect(raw).toBeFocused();
  await expect(raw.locator('[data-highlighted="true"]')).toHaveCount(0);
  expect(
    await raw.evaluate((element) => {
      const ancestor2 = element.closest(".markdown-reader");
      if (ancestor2 === null) {
        throw new Error('Missing browser fixture value: element.closest(".markdown-reader")');
      }
      return {
        page: window.scrollY,
        reader: ancestor2.scrollTop,
      };
    }),
  ).toEqual(scrollBeforeClear);
  expect(await raw.textContent()).toBe(source);
});

for (const requested of [false, true]) {
  test(`dense Raw selection cites inclusive lines with a reveal request ${requested}`, async ({
    page,
  }, info) => {
    await page.goto("/tests/selection-preview.html?document=dense");
    await page.getByRole("heading", { exact: true, name: "Dense" }).waitFor();
    await page.getByRole("button", { exact: true, name: "Raw" }).click();
    if (requested) {
      await page.evaluate(() => window.revealSelectionLines(30_002, 30_003));
      await expect(page.locator('[data-source-line="30002"]')).toBeFocused();
      await page.evaluate(() => {
        const {
          promise: pendingPromise,
          resolve,
          reject: fail,
        } = Promise.withResolvers<undefined>();
        try {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
        } catch (error) {
          fail(error);
        }
        return pendingPromise;
      });
    }
    const raw = page.getByLabel("Raw Markdown");
    await raw.evaluate((root) => {
      const text = root.textContent;
      const boundary = (offset: number): [Node, number] => {
        let remaining = offset;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          const nodeText = node.textContent;
          if (nodeText === null) {
            throw new Error("Missing fixture text");
          }
          if (remaining <= nodeText.length) {
            return [node, remaining];
          }
          remaining -= nodeText.length;
          node = walker.nextNode();
        }
        throw new Error("Selection offset outside source");
      };
      const range = document.createRange();
      range.setStart(...boundary(text.indexOf("alpha")));
      range.setEnd(...boundary(text.indexOf("  beta")));
      const selection = window.getSelection();
      if (!selection) {
        throw new Error("Missing browser fixture selection");
      }
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const button = page.getByRole("button", { name: "Add to chat" });
    await button.click();
    const composer = await page.evaluate(() => {
      const value = window.selectionFixture.inspection.composer;
      return {
        attachments: value.attachmentCount,
        focus: value.focusCount,
        mentions: value.draft.mentions,
        sends: value.submits.length,
        text: value.text,
      };
    });
    expect(composer).toEqual({
      attachments: 1,
      focus: 1,
      mentions: [{ from: 5, kind: "thread", label: "@owner", threadId: "owner", to: 11 }],
      sends: 0,
      text: "Keep @owner\n\n> note.md:30002-30003\n> workspace · host remote\n> alpha **one**\n> \n> \n",
    });
    expect(await raw.textContent()).toBe(source);
    await results(info, { requested, ...composer });
  });
}

for (const activation of ["Enter", "Space"] as const) {
  test(`grouped Raw supports keyboard selection and ${activation} insertion`, async ({ page }) => {
    await page.goto("/tests/selection-preview.html?document=dense");
    await page.getByRole("heading", { exact: true, name: "Dense" }).waitFor();
    await page.getByRole("button", { exact: true, name: "Raw" }).click();
    const raw = page.getByLabel("Raw Markdown");
    const tabToRaw = async function tabToRaw(remaining: number): Promise<void> {
      if (remaining === 0) {
        return;
      }
      await page.keyboard.press("Tab");
      if (await raw.evaluate((element) => document.activeElement === element)) {
        return;
      }
      await tabToRaw(remaining - 1);
    };
    await tabToRaw(6);
    await expect(raw).toBeFocused();
    await page.getByLabel("Raw Markdown").evaluate((root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.textContent?.includes("alpha")) {
        node = walker.nextNode();
      }
      if (!node) {
        throw new Error("Missing source text");
      }
      const range = document.createRange();
      const text = node.textContent;
      if (text === null) {
        throw new Error("Missing browser fixture value: node.textContent");
      }
      range.setStart(node, text.indexOf("alpha"));
      range.collapse(true);
      const selection = window.getSelection();
      if (!selection) {
        throw new Error("Missing browser fixture selection");
      }
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.down("Shift");
    await Array.fromAsync(Array.from({ length: 8 }), async () => {
      await page.keyboard.press("ArrowRight");
    });
    await page.keyboard.up("Shift");
    expect(
      await page.evaluate(() => {
        const selection = window.getSelection();
        if (selection === null) {
          throw new Error("Missing browser fixture value: window.getSelection()");
        }
        return selection.toString();
      }),
    ).toBe("alpha **");
    const button = page.getByRole("button", { name: "Add to chat" });
    await button.waitFor();
    const tabToButton = async function tabToButton(remaining: number): Promise<void> {
      if (
        remaining === 0 ||
        (await button.evaluate((element) => document.activeElement === element))
      ) {
        return;
      }
      await page.keyboard.press("Tab");
      await tabToButton(remaining - 1);
    };
    await tabToButton(10);
    await expect(button).toBeFocused();
    expect(await button.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press(activation);
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
      "Keep @owner\n\n> note.md:30002-30002\n> workspace · host remote\n> alpha **\n",
    );
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.focusCount)).toBe(
      1,
    );
    expect(
      await page.evaluate(() => window.selectionFixture.inspection.composer.submits.length),
    ).toBe(0);
  });
}

for (const ending of ["lf", "crlf"] as const) {
  test(`${ending} source rows remain stable through range splits and clearing`, async ({
    page,
  }, info) => {
    await page.goto(`/tests/selection-preview.html?document=rows&ending=${ending}`);
    await page.getByRole("heading", { exact: true, name: "Rows" }).waitFor();
    await page.getByRole("button", { exact: true, name: "Raw" }).click();
    const raw = page.getByLabel("Raw Markdown");
    const rawSource = [
      "# Rows",
      ...Array.from({ length: 300 }, (_, i) => `line ${i + 1}`),
      "",
    ].join(ending === "crlf" ? "\r\n" : "\n");
    const rows = () =>
      raw.evaluate((element) => {
        element.style.lineHeight = "20px";
        const style = getComputedStyle(element);
        const edges = [
          style.paddingTop,
          style.paddingBottom,
          style.borderTopWidth,
          style.borderBottomWidth,
        ].reduce(
          (sum, value) =>
            sum +
            Number(value.match(/^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u)?.[0]),
          0,
        );
        return (element.getBoundingClientRect().height - edges) / 20;
      });
    expect(await raw.textContent()).toBe(rawSource);
    expect(await rows()).toBe(302);
    expect(await raw.locator("*").count()).toBeLessThanOrEqual(132);
    await page.evaluate(() => window.revealSelectionLines(2, 4));
    await expect(raw.locator('[data-source-line="2"]')).toBeFocused();
    expect(await rows()).toBe(302);
    expect(await raw.textContent()).toBe(rawSource);
    await page.evaluate(() => window.revealSelectionLines(null, null));
    await expect(raw).toBeFocused();
    expect(await rows()).toBe(302);
    expect(await raw.textContent()).toBe(rawSource);
    await results(info, { ending, exactSource: true, focusRetained: true, rows: await rows() });
  });
}
