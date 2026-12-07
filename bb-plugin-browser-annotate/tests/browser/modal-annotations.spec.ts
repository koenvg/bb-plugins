import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { AnnotatorApi } from "../../lib/page/annotator";

interface FixtureState {
  clicks: string[];
  keys: string[];
  messages: Record<string, unknown>[];
  ariaDismissed: boolean;
  focusTrapSteals: number;
}

declare global {
  interface Window {
    __bbBrowserAnnotate?: AnnotatorApi;
    __fixture: FixtureState;
    openAriaModal: () => void;
  }
}

const installFromServer = async function installFromServer(page: Page) {
  await page.addScriptTag({ url: "/annotator.js" });
};

const centerOf = async function centerOf(page: Page, selector: string) {
  const box = await page.locator(selector).boundingBox();
  expect(box).not.toBeNull();
  if (!box) {
    throw new Error(`Missing box for ${selector}`);
  }
  return { box, x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("annotates elements inside an already-open native dialog.showModal() without firing page clicks or shifting layout", async ({
  page,
}) => {
  const beforeRect = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#native-modal");
    dialog?.showModal();
    const rect = dialog?.getBoundingClientRect();
    return rect ? { height: rect.height, width: rect.width } : null;
  });

  await installFromServer(page);
  await page.evaluate(() => window.__bbBrowserAnnotate?.setMode(true));

  const afterRect = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#native-modal");
    const rect = dialog?.getBoundingClientRect();
    const host = document.querySelector<HTMLElement>("bb-browser-annotate");
    const hostBackdropDisplay = host ? getComputedStyle(host, "::backdrop").display : null;
    return {
      height: rect?.height ?? 0,
      hostBackdropDisplay,
      width: rect?.width ?? 0,
    };
  });
  expect({ height: afterRect.height, width: afterRect.width }).toEqual(beforeRect);
  expect(afterRect.hostBackdropDisplay).toBe("none");

  const confirm = await centerOf(page, "#native-confirm");
  await page.mouse.move(confirm.x, confirm.y);
  await page.mouse.click(confirm.x, confirm.y);
  await page.keyboard.type("Make delete button red");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    dialogOpen: Boolean(document.querySelector<HTMLDialogElement>("#native-modal")?.open),
    keys: window.__fixture.keys,
    messages: window.__fixture.messages,
  }));

  expect(state.clicks).toEqual([]);
  expect(state.dialogOpen).toBe(true);
  expect(state.keys).toEqual([]);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Make delete button red",
    isFixed: true,
    kind: "button",
    type: "save",
  });
});

test("promotes the overlay when native dialog.showModal() opens after annotate mode is already on", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => window.__bbBrowserAnnotate?.setMode(true));
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
  });

  const confirm = await centerOf(page, "#native-confirm");
  await page.mouse.move(confirm.x, confirm.y);
  await page.mouse.click(confirm.x, confirm.y);
  await page.keyboard.type("Opened after mode on");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    dialogOpen: Boolean(document.querySelector<HTMLDialogElement>("#native-modal")?.open),
    messages: window.__fixture.messages,
  }));

  expect(state.clicks).toEqual([]);
  expect(state.dialogOpen).toBe(true);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Opened after mode on",
    kind: "button",
    type: "save",
  });
});

test("supports region drags around an open native modal and avoids highlighting the dialog from its backdrop", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
    window.__bbBrowserAnnotate?.setMode(true);
  });

  await page.mouse.move(30, 30);
  await page.mouse.click(30, 30);
  await page.keyboard.type("should not save");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => window.__fixture.messages)).toEqual([]);

  await page.mouse.move(30, 30);
  await page.mouse.down();
  await page.mouse.move(220, 120);
  await page.mouse.up();
  await page.keyboard.type("Backdrop contrast too light");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    dialogOpen: Boolean(document.querySelector<HTMLDialogElement>("#native-modal")?.open),
    messages: window.__fixture.messages,
  }));
  expect(state.dialogOpen).toBe(true);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Backdrop contrast too light",
    kind: "region",
    rect: { height: 90, width: 190, x: 30, y: 30 },
    type: "save",
  });
});

test("keeps pins editable over a native modal in annotate mode and leaves dialog controls untouched when annotate mode is off", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    window.__bbBrowserAnnotate?.setPins([
      {
        comment: "Original note",
        id: "pin-1",
        isFixed: true,
        number: 1,
        rect: { height: 40, width: 120, x: 60, y: 60 },
      },
    ]);
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
  });

  const cancel = await centerOf(page, "#native-cancel");
  await page.mouse.click(cancel.x, cancel.y);
  expect(await page.evaluate(() => window.__fixture.clicks)).toEqual(["native-cancel"]);

  await page.evaluate(() => window.__bbBrowserAnnotate?.setMode(true));
  await page.mouse.click(60, 60);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Updated over modal");
  await page.keyboard.press("Enter");

  const messages = await page.evaluate(() => window.__fixture.messages);
  expect(messages).toEqual([{ comment: "Updated over modal", id: "pin-1", type: "update" }]);
});

test("does not alter :not(:last-child) or :last-child modal styling when annotate mode is off or during screenshot hide()", async ({
  page,
}) => {
  const baseline = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#spaced-modal");
    dialog?.showModal();
    const last = document.querySelector<HTMLElement>("#spaced-last");
    return {
      height: dialog?.getBoundingClientRect().height ?? 0,
      lastBorder: last ? getComputedStyle(last).borderBottomWidth : "",
      lastChildId: dialog?.lastElementChild?.id ?? "",
    };
  });

  await installFromServer(page);
  await page.evaluate(() => {
    window.__bbBrowserAnnotate?.ping();
    window.__bbBrowserAnnotate?.setPins([
      {
        comment: "Background pin",
        id: "pin-bg",
        isFixed: true,
        number: 1,
        rect: { height: 30, width: 80, x: 40, y: 40 },
      },
    ]);
  });

  const whileOff = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#spaced-modal");
    const last = document.querySelector<HTMLElement>("#spaced-last");
    return {
      height: dialog?.getBoundingClientRect().height ?? 0,
      lastBorder: last ? getComputedStyle(last).borderBottomWidth : "",
      lastChildId: dialog?.lastElementChild?.id ?? "",
    };
  });
  expect(whileOff).toEqual(baseline);

  await page.evaluate(async () => {
    window.__bbBrowserAnnotate?.setMode(true);
    await window.__bbBrowserAnnotate?.hide();
  });

  const duringCapture = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#spaced-modal");
    const last = document.querySelector<HTMLElement>("#spaced-last");
    return {
      height: dialog?.getBoundingClientRect().height ?? 0,
      lastBorder: last ? getComputedStyle(last).borderBottomWidth : "",
      lastChildId: dialog?.lastElementChild?.id ?? "",
    };
  });
  expect(duringCapture).toEqual(baseline);

  await page.evaluate(() => {
    window.__bbBrowserAnnotate?.show();
    window.__bbBrowserAnnotate?.setMode(false);
  });

  const afterModeOff = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLDialogElement>("#spaced-modal");
    const last = document.querySelector<HTMLElement>("#spaced-last");
    return {
      height: dialog?.getBoundingClientRect().height ?? 0,
      lastBorder: last ? getComputedStyle(last).borderBottomWidth : "",
      lastChildId: dialog?.lastElementChild?.id ?? "",
    };
  });
  expect(afterModeOff).toEqual(baseline);
});

test("keeps the native modal open when pressing Escape to dismiss the comment form or exit annotate mode", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
    window.__bbBrowserAnnotate?.setMode(true);
  });

  const confirm = await centerOf(page, "#native-confirm");
  await page.mouse.click(confirm.x, confirm.y);
  await page.keyboard.press("Escape");

  expect(
    await page.evaluate(() => ({
      dialogOpen: Boolean(document.querySelector<HTMLDialogElement>("#native-modal")?.open),
      messages: window.__fixture.messages,
    })),
  ).toEqual({ dialogOpen: true, messages: [] });

  await page.keyboard.press("Escape");
  expect(
    await page.evaluate(() => ({
      dialogOpen: Boolean(document.querySelector<HTMLDialogElement>("#native-modal")?.open),
      messages: window.__fixture.messages,
    })),
  ).toEqual({ dialogOpen: true, messages: [{ on: false, type: "mode" }] });
});

test("tracks nested native modals opened in reverse DOM order and recovers when a modal closes or is removed", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    window.__bbBrowserAnnotate?.setMode(true);
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
    document.querySelector<HTMLDialogElement>("#nested-modal")?.showModal();
  });

  const nestedConfirm = await centerOf(page, "#nested-confirm");
  await page.mouse.click(nestedConfirm.x, nestedConfirm.y);
  await page.keyboard.type("Nested modal button");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.__bbBrowserAnnotate?.saved());

  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#nested-modal")?.close();
  });
  const nativeConfirm = await centerOf(page, "#native-confirm");
  await page.mouse.click(nativeConfirm.x, nativeConfirm.y);
  await page.keyboard.type("Parent modal button");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.__bbBrowserAnnotate?.saved());

  await page.evaluate(() => {
    document.querySelector("#native-modal")?.remove();
  });
  const bgButton = await centerOf(page, "#bg-button");
  await page.mouse.click(bgButton.x, bgButton.y);
  await page.keyboard.type("Background after removal");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    comments: window.__fixture.messages.map((message) => message.comment),
  }));
  expect(state.clicks).toEqual([]);
  expect(state.comments).toEqual([
    "Nested modal button",
    "Parent modal button",
    "Background after removal",
  ]);
});

test("annotates elements inside an aria-modal backdrop dialog without triggering its focus trap or outside-click dismiss", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    window.openAriaModal();
    window.__bbBrowserAnnotate?.setMode(true);
  });

  const ariaConfirm = await centerOf(page, "#aria-confirm");
  await page.mouse.click(ariaConfirm.x, ariaConfirm.y);
  await page.keyboard.type("Fix ARIA spacing");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    ariaDismissed: window.__fixture.ariaDismissed,
    clicks: window.__fixture.clicks,
    focusTrapSteals: window.__fixture.focusTrapSteals,
    messages: window.__fixture.messages,
  }));
  expect(state.ariaDismissed).toBe(false);
  expect(state.clicks).toEqual([]);
  expect(state.focusTrapSteals).toBe(0);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Fix ARIA spacing",
    isFixed: true,
    kind: "button",
    type: "save",
  });
});

test("stays above a page popover opened after annotate mode is active", async ({ page }) => {
  await installFromServer(page);
  await page.evaluate(() => {
    window.__bbBrowserAnnotate?.setMode(true);
    document.querySelector<HTMLElement>("#page-popover")?.showPopover();
  });

  const action = await centerOf(page, "#popover-action");
  await page.mouse.click(action.x, action.y);
  await page.keyboard.type("Popover button label");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    messages: window.__fixture.messages,
  }));
  expect(state.clicks).toEqual([]);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Popover button label",
    kind: "button",
    type: "save",
  });
});

test("hides for capture and stays interactive above a native modal after show()", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#native-modal")?.showModal();
    window.__bbBrowserAnnotate?.setMode(true);
  });

  await page.evaluate(async () => {
    await window.__bbBrowserAnnotate?.hide();
  });
  expect(
    await page.evaluate(
      () => document.querySelector<HTMLElement>("bb-browser-annotate")?.style.visibility,
    ),
  ).toBe("hidden");

  await page.evaluate(() => window.__bbBrowserAnnotate?.show());
  const confirm = await centerOf(page, "#native-confirm");
  await page.mouse.click(confirm.x, confirm.y);
  await page.keyboard.type("After capture");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    messages: window.__fixture.messages,
  }));
  expect(state.clicks).toEqual([]);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({ comment: "After capture", type: "save" });
});

test("annotates elements inside a native modal dialog hosted in an open shadow root", async ({
  page,
}) => {
  await installFromServer(page);
  await page.evaluate(() => {
    const host = document.querySelector("#shadow-modal-host");
    const dialog = host?.shadowRoot?.querySelector<HTMLDialogElement>("#shadow-modal");
    dialog?.showModal();
    window.__bbBrowserAnnotate?.setMode(true);
  });

  const target = await page.evaluate(() => {
    const host = document.querySelector("#shadow-modal-host");
    const button = host?.shadowRoot?.querySelector("#shadow-confirm");
    const rect = button?.getBoundingClientRect();
    return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
  });
  expect(target).not.toBeNull();
  if (!target) {
    throw new Error("Missing shadow modal button box");
  }
  await page.mouse.move(target.x, target.y);
  await page.mouse.click(target.x, target.y);
  await page.keyboard.type("Inside shadow dialog");
  await page.keyboard.press("Enter");

  const state = await page.evaluate(() => ({
    clicks: window.__fixture.clicks,
    messages: window.__fixture.messages,
  }));
  expect(state.clicks).toEqual([]);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({
    comment: "Inside shadow dialog",
    isFixed: true,
    kind: "button",
    type: "save",
  });
});
