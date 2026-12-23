import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { test, expect, capture } from "./fixture";
import type { Locator } from "@playwright/test";

test.use({ launchOptions: { args: ["--blink-settings=caretBrowsingEnabled=true"] } });

declare global {
  interface Window {
    changeSelectionFile: () => void;
    selectionFixture: RenderedSlot;
    secondSelectionFixture: RenderedSlot;
  }
}

test("Preview selection appends a quote to the associated draft and preserves its content", async ({
  page,
}, info) => {
  await page.goto("/tests/selection-preview.html");
  await page.getByText("Selected prose.", { exact: true }).waitFor();
  await page.getByText("Selected prose.", { exact: true }).evaluate((element) => {
    const range = document.createRange();
    const firstChild2 = element.firstChild;
    if (firstChild2 === null) {
      throw new Error("Missing browser fixture value: element.firstChild");
    }
    range.setStart(firstChild2, 0);
    const firstChild3 = element.firstChild;
    if (firstChild3 === null) {
      throw new Error("Missing browser fixture value: element.firstChild");
    }
    range.setEnd(firstChild3, 8);
    const selection = window.getSelection();
    if (selection === null) {
      throw new Error("Missing browser fixture value: window.getSelection()");
    }
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "Add to chat" }).waitFor();
  await capture(page, info, "selection-preview");
  await page.getByRole("button", { name: "Add to chat" }).click();
  expect(
    await page.evaluate(() => {
      const { composer, rpcCalls } = window.selectionFixture.inspection;
      return {
        attachments: composer.attachmentCount,
        calls: rpcCalls.map((call) => call.method),
        focus: composer.focusCount,
        mentions: composer.draft.mentions,
        sends: composer.submits.length,
        text: composer.text,
        uploaded: composer.draft.attachments,
      };
    }),
  ).toEqual({
    attachments: 1,
    calls: ["read_document"],
    focus: 1,
    mentions: [{ from: 5, kind: "thread", label: "@owner", threadId: "owner", to: 11 }],
    sends: 0,
    text: "Keep @owner\n\n> note.md\n> workspace · host remote\n> Selected\n",
    uploaded: [{ name: "keep.txt", path: "/uploads/keep.txt", sizeBytes: 4, type: "localFile" }],
  });
});

test("Raw selection preserves indentation and blank lines without adding the next line", async ({
  page,
}) => {
  await page.goto("/tests/selection-preview.html?document=raw");
  await page.getByRole("heading", { name: "Heading" }).waitFor();
  await page.getByRole("button", { exact: true, name: "Raw" }).click();
  await page.getByLabel("Raw Markdown").evaluate((root) => {
    const spans = root.querySelectorAll("[data-source-line]");
    const range = document.createRange();
    const firstChild4 = spans[2].firstChild;
    if (firstChild4 === null) {
      throw new Error("Missing browser fixture value: spans[2]!.firstChild");
    }
    range.setStart(firstChild4, 0);
    const firstChild5 = spans[4].firstChild;
    if (firstChild5 === null) {
      throw new Error("Missing browser fixture value: spans[4]!.firstChild");
    }
    range.setEnd(firstChild5, 0);
    const selection = window.getSelection();
    if (!selection) {
      throw new Error("Missing browser fixture selection");
    }
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "Add to chat" }).click();
  expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
    "Keep @owner\n\n> note.md:3-4\n> workspace · host remote\n>   alpha **one**\n> \n> \n",
  );
});

const selectVisible = async function selectVisible(locator: Locator) {
  await locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) {
      throw new Error("Missing browser fixture selection");
    }
    selection.removeAllRanges();
    selection.addRange(range);
  });
};
for (const [label, selector, excerpt] of [
  ["table", ".mr-prose td", "Table cell"],
  ["highlighted code", ".mr-prose pre code", "const answer = 42;"],
] as const) {
  test(`Preview quotes visible ${label} without source lines`, async ({ page }) => {
    await page.goto("/tests/selection-preview.html");
    const content = page.locator(selector).first();
    await content.waitFor();
    await selectVisible(content);
    await page.getByRole("button", { name: "Add to chat" }).click();
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
      `Keep @owner\n\n> note.md\n> workspace · host remote\n> ${excerpt}\n`,
    );
  });
}
test("a partial wrapped Raw line remains a single source line", async ({ page }) => {
  await page.goto("/tests/selection-preview.html?document=raw&width=180");
  await page.getByRole("heading", { name: "Heading" }).waitFor();
  await page.getByRole("button", { exact: true, name: "Raw" }).click();
  const line = page.locator('[data-source-line="3"]');
  await line.evaluate((element) => {
    const parentElement2 = element.parentElement;
    if (parentElement2 === null) {
      throw new Error("Missing browser fixture value: element.parentElement");
    }
    parentElement2.style.fontSize = "32px";
    const range = document.createRange();
    const text = element.firstChild;
    if (!text) {
      throw new Error("Missing fixture text node");
    }
    range.setStart(text, 2);
    range.setEnd(text, 15);
    const selection = window.getSelection();
    if (!selection) {
      throw new Error("Missing browser fixture selection");
    }
    selection.removeAllRanges();
    selection.addRange(range);
    if (range.getClientRects().length < 2) {
      throw new Error("Expected a wrapped source selection");
    }
  });
  await page.getByRole("button", { name: "Add to chat" }).click();
  expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
    "Keep @owner\n\n> note.md:3-3\n> workspace · host remote\n> alpha **one**\n",
  );
});
for (const dismissal of [
  "clear",
  "Escape",
  "outside",
  "scroll",
  "view",
  "composer",
  "Refresh",
  "unmount",
] as const) {
  test(`dismisses obsolete selection on ${dismissal}`, async ({ page }) => {
    await page.goto("/tests/selection-preview.html");
    const content = page.getByText("Selected prose.", { exact: true });
    await content.waitFor();
    await selectVisible(content);
    await page.getByRole("button", { name: "Add to chat" }).waitFor();
    if (dismissal === "clear") {
      await page.evaluate(() => {
        const selection = window.getSelection();
        if (selection === null) {
          throw new Error("Missing browser fixture value: window.getSelection()");
        }
        return selection.removeAllRanges();
      });
    }
    if (dismissal === "Escape") {
      await page.keyboard.press("Escape");
    }
    if (dismissal === "outside") {
      await page.locator(".mr-filename").click();
    }
    if (dismissal === "scroll") {
      await page.locator(".markdown-reader").dispatchEvent("scroll");
    }
    if (dismissal === "view") {
      await page.getByRole("button", { exact: true, name: "Raw" }).click();
    }
    if (dismissal === "composer") {
      await page.evaluate(() =>
        window.selectionFixture.behavior.setComposerScope({
          environmentId: null,
          kind: "thread",
          projectId: "proj_1",
          threadId: "other",
        }),
      );
    }
    if (dismissal === "Refresh") {
      await page.getByRole("button", { name: "Refresh" }).click();
    }
    if (dismissal === "unmount") {
      await page.evaluate(() => window.selectionFixture.lifecycle.unmount());
    }
    await page.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
    await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
      "Keep @owner",
    );
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.submits)).toEqual(
      [],
    );
  });
}
test("failed refresh leaves copyable stale content without an action and permits Original", async ({
  page,
}) => {
  await page.goto("/tests/selection-preview.html?fail-refresh");
  const content = page.getByText("Selected prose.", { exact: true });
  await content.waitFor();
  await selectVisible(content);
  await page.getByRole("button", { name: "Add to chat" }).waitFor();
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("Refresh failed. Showing stale snapshot.").waitFor();
  await selectVisible(content);
  expect(
    await page.evaluate(() => {
      const selection = window.getSelection();
      if (selection === null) {
        throw new Error("Missing browser fixture value: window.getSelection()");
      }
      return selection.toString();
    }),
  ).toBe("Selected prose.");
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByText("Refresh failed. Showing stale snapshot.").waitFor();
  await page.getByRole("button", { name: "Open in BB preview" }).click();
  await expect(page.getByText("Original fixture")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
});
test("rejects whitespace, outline, controls and cross-document selections", async ({ page }) => {
  await page.goto("/tests/selection-preview.html?document=raw");
  await page.getByRole("heading", { name: "Heading" }).waitFor();
  await selectVisible(page.locator(".mr-filename"));
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  await page.getByRole("button", { exact: true, name: "Raw" }).click();
  await selectVisible(page.locator('[data-source-line="4"]'));
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  await page.getByRole("button", { exact: true, name: "Preview" }).click();
  await page.locator(".mr-outline-inline summary").click();
  await selectVisible(page.locator(".mr-outline-inline"));
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  await page.evaluate(() => {
    const range = document.createRange();
    const element2 = document.querySelector(".mr-filename");
    if (element2 === null) {
      throw new Error('Missing browser fixture value: document.querySelector(".mr-filename")');
    }
    const firstChild8 = element2.firstChild;
    if (firstChild8 === null) {
      throw new Error(
        'Missing browser fixture value: document.querySelector(".mr-filename")!.firstChild',
      );
    }
    range.setStart(firstChild8, 0);
    const element3 = document.querySelector(".mr-prose p");
    if (element3 === null) {
      throw new Error('Missing browser fixture value: document.querySelector(".mr-prose p")');
    }
    const firstChild9 = element3.firstChild;
    if (firstChild9 === null) {
      throw new Error(
        'Missing browser fixture value: document.querySelector(".mr-prose p")!.firstChild',
      );
    }
    range.setEnd(firstChild9, 3);
    const selection = window.getSelection();
    if (!selection) {
      throw new Error("Missing browser fixture selection");
    }
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
});
test("two readers isolate selection and destination, including after unmount", async ({ page }) => {
  await page.goto("/tests/selection-preview.html?two");
  await page.getByText("Second reader prose.", { exact: true }).waitFor();
  await selectVisible(page.getByText("Second reader prose.", { exact: true }));
  await expect(
    page.locator(".markdown-reader").first().getByRole("button", { name: "Add to chat" }),
  ).toHaveCount(0);
  await page
    .locator(".markdown-reader")
    .last()
    .getByRole("button", { name: "Add to chat" })
    .click();
  expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
    "Keep @owner",
  );
  expect(await page.evaluate(() => window.secondSelectionFixture.inspection.composer.text)).toBe(
    "> note.md\n> workspace · host remote\n> Second reader prose.\n",
  );
  await selectVisible(page.getByText("Second reader prose.", { exact: true }));
  await page.evaluate(() => window.secondSelectionFixture.lifecycle.unmount());
  await selectVisible(page.getByText("Selected prose.", { exact: true }));
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(1);
});

test("loading retained text has no action and needs a new selection after read completion", async ({
  page,
}) => {
  await page.goto("/tests/selection-preview.html?hold-refresh");
  const content = page.getByText("Selected prose.", { exact: true });
  await content.waitFor();
  await selectVisible(content);
  await page.getByRole("button", { name: "Add to chat" }).waitFor();
  await page.getByRole("button", { name: "Refresh" }).click();
  await page
    .getByText("Refreshing Markdown. Showing previous snapshot, not verified current.")
    .waitFor();
  await selectVisible(content);
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-release-read")));
  await expect(page.getByRole("status")).toHaveCount(0);
  await page.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
});

for (const activation of ["Enter", "Space"] as const) {
  test(`keyboard-created selection has visible focus and ${activation} activation`, async ({
    page,
  }) => {
    await page.goto("/tests/selection-preview.html");
    const content = page.getByText("Selected prose.", { exact: true });
    await content.waitFor();
    await content.evaluate((element) => {
      const range = document.createRange();
      const firstChild10 = element.firstChild;
      if (firstChild10 === null) {
        throw new Error("Missing browser fixture value: element.firstChild");
      }
      range.setStart(firstChild10, 0);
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
    ).toBe("Selected");
    const button = page.getByRole("button", { name: "Add to chat" });
    await button.waitFor();
    // Tab must reach the action without a shortcut or pointer activation.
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
    expect(
      await button.evaluate((element) => ({
        active: document.activeElement === element,
        outline: getComputedStyle(element).outlineStyle,
        visible: element.matches(":focus-visible"),
        width: getComputedStyle(element).outlineWidth,
      })),
    ).toEqual({ active: true, outline: "solid", visible: true, width: "2px" });
    await page.keyboard.press(activation);
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
      "Keep @owner\n\n> note.md\n> workspace · host remote\n> Selected\n",
    );
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.focusCount)).toBe(
      1,
    );
  });
}
for (const [width, theme] of [
  [390, "dark"],
  [1440, "light"],
] as const) {
  test(`selection menu stays themed and bounded at ${width}-${theme} without layout shift`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ height: 1000, width: Math.max(width, 1100) });
    await page.goto(`/tests/selection-preview.html?width=${width}&theme=${theme}`);
    const content = page.getByText("Selected prose.", { exact: true });
    await content.waitFor();
    const before = await content.boundingBox();
    await selectVisible(content);
    const button = page.getByRole("button", { name: "Add to chat" });
    await button.waitFor();
    expect(await content.boundingBox()).toEqual(before);
    const geometry = await button.evaluate((element) => {
      const parentElement3 = element.parentElement;
      if (parentElement3 === null) {
        throw new Error("Missing browser fixture value: element.parentElement");
      }
      const menu = parentElement3.getBoundingClientRect();
      const ancestor = element.closest(".markdown-reader");
      if (ancestor === null) {
        throw new Error('Missing browser fixture value: element.closest(".markdown-reader")');
      }
      const reader = ancestor.getBoundingClientRect();
      const ancestor2 = element.closest(".markdown-reader");
      if (ancestor2 === null) {
        throw new Error('Missing browser fixture value: element.closest(".markdown-reader")');
      }
      return {
        inside:
          menu.left >= reader.left &&
          menu.right <= reader.right &&
          menu.top >= reader.top &&
          menu.bottom <= reader.bottom,
        overflow: ancestor2.scrollWidth > ancestor2.clientWidth,
      };
    });
    expect(geometry).toEqual({ inside: true, overflow: false });
    const color = await button.evaluate((element) => {
      const parentElement4 = element.parentElement;
      if (parentElement4 === null) {
        throw new Error("Missing browser fixture value: element.parentElement");
      }
      return getComputedStyle(parentElement4).backgroundColor;
    });
    await capture(page, info, `selection-${width}-${theme}`);
    await page.evaluate(() => (document.documentElement.dataset.theme = "custom"));
    expect(
      await button.evaluate((element) => {
        const parentElement5 = element.parentElement;
        if (parentElement5 === null) {
          throw new Error("Missing browser fixture value: element.parentElement");
        }
        return getComputedStyle(parentElement5).backgroundColor;
      }),
    ).not.toBe(color);
    // Pointer focus changes must not discard the captured text.
    await button.click();
    expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
      "Keep @owner\n\n> note.md\n> workspace · host remote\n> Selected prose.\n",
    );
  });
}
test.describe("coarse pointer", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("retains native selection without a custom menu", async ({ page }) => {
    await page.goto("/tests/selection-preview.html");
    const content = page.getByText("Selected prose.", { exact: true });
    await content.waitFor();
    await selectVisible(content);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    expect(
      await page.evaluate(() => {
        const selection = window.getSelection();
        if (selection === null) {
          throw new Error("Missing browser fixture value: window.getSelection()");
        }
        return selection.toString();
      }),
    ).toBe("Selected prose.");
    await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  });
});

test("changing the file discards its old selection", async ({ page }) => {
  await page.goto("/tests/selection-preview.html");
  const content = page.getByText("Selected prose.", { exact: true });
  await content.waitFor();
  await selectVisible(content);
  await page.getByRole("button", { name: "Add to chat" }).waitFor();
  await page.evaluate(() => window.changeSelectionFile());
  await page.getByText("changed.md", { exact: true }).waitFor();
  await expect(page.getByRole("button", { name: "Add to chat" })).toHaveCount(0);
  expect(await page.evaluate(() => window.selectionFixture.inspection.composer.text)).toBe(
    "Keep @owner",
  );
});
