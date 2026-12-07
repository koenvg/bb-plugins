import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnnotateController } from "../lib/controller";
import type { AnnotationsRpc } from "../lib/contract";
import { installAnnotator } from "../lib/page/annotator";
import type { AnnotatorApi, PagePin } from "../lib/page/annotator";
import { annotatorCallScript, annotatorInstallScript } from "../lib/page/script";
import type { Annotation, CreateInput } from "../lib/annotation";
import { createHiddenPins } from "../lib/hidden-pins";
import { createPillTracker } from "../lib/pill-tracker";
import { fixtureReply } from "../fixture-reply.test-support.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

type TestWindow = Window & { __bbBrowserAnnotate?: AnnotatorApi };
const win = window as TestWindow;

const evaluatePageScript = (script: string, postMessage?: (message: unknown) => void): unknown =>
  runInNewContext(script, { CSSStyleSheet, window, ...(postMessage && { bb: { postMessage } }) });
const rectOf = function rectOf(x: number, y: number, width: number, height: number) {
  return {
    bottom: y + height,
    height,
    left: x,
    right: x + width,
    toJSON: () => ({}),
    top: y,
    width,
    x,
    y,
  } as DOMRect;
};

const pointer = function pointer(type: string, x: number, y: number) {
  return new MouseEvent(type, {
    bubbles: true,
    button: 0,
    cancelable: true,
    clientX: x,
    clientY: y,
    composed: true,
  });
};

let posted: unknown[];
let api: AnnotatorApi;
let link: HTMLAnchorElement;
let hitTarget: Element | null;

const host = function host() {
  return document.querySelector("bb-browser-annotate") as HTMLElement;
};
const shadow = function shadow() {
  return requireFixtureValue(host().shadowRoot);
};
const layer = function layer() {
  return shadow().querySelector(".layer") as HTMLElement;
};
const textarea = function textarea() {
  return shadow().querySelector(".form textarea") as HTMLTextAreaElement;
};
const press = function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, composed: true, key, ...init }),
  );
};
const click = function click(x: number, y: number) {
  layer().dispatchEvent(pointer("pointermove", x, y));
  layer().dispatchEvent(pointer("pointerdown", x, y));
  layer().dispatchEvent(pointer("pointerup", x, y));
  layer().dispatchEvent(pointer("click", x, y));
};
const drag = function drag(from: [number, number], to: [number, number]) {
  layer().dispatchEvent(pointer("pointerdown", ...from));
  layer().dispatchEvent(pointer("pointermove", ...to));
  layer().dispatchEvent(pointer("pointerup", ...to));
};

beforeEach(() => {
  document.body.innerHTML = '<a href="#next" id="link">Next</a>';
  link = document.querySelector("#link") as HTMLAnchorElement;
  link.getBoundingClientRect = () => rectOf(100, 200, 80, 30);
  hitTarget = link;
  document.elementFromPoint = vi.fn(() => hitTarget);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((onFrame) => {
    onFrame(0);
    return 1;
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  Object.defineProperty(window, "scrollY", { configurable: true, value: 0, writable: true });
  posted = [];
  api = installAnnotator(win, (message) => posted.push(message), "open");
  api.setMode(true);
});

afterEach(() => {
  win.__bbBrowserAnnotate?.teardown();
  vi.restoreAllMocks();
});

const findStyleRule = function findStyleRule(rules: CSSRuleList, selector: string): CSSStyleRule {
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules.item(index);
    if (rule instanceof CSSStyleRule && rule.selectorText === selector) {
      return rule;
    }
  }
  throw new Error(`Missing fixture CSS rule: ${selector}`);
};

describe("annotate mode", () => {
  it("keeps clicks away from the page", () => {
    const pageClick = vi.fn();
    link.addEventListener("click", pageClick);
    document.addEventListener("click", pageClick);

    click(120, 210);

    expect(pageClick).not.toHaveBeenCalled();
    expect(location.hash).toBe("");
  });

  it("leaves one host when installed twice", () => {
    installAnnotator(win, () => {}, "open");

    expect(document.querySelectorAll("bb-browser-annotate")).toHaveLength(1);
  });

  it("turns off with Esc and tells the plugin", () => {
    press(document.body, "Escape");

    expect(layer()).toBeNull();
    expect(posted).toEqual([{ on: false, type: "mode" }]);
  });

  it("provides overlay styles without inline style elements", () => {
    expect(shadow().querySelector("style")).toBeNull();
    const { 0: sheet } = shadow().adoptedStyleSheets;
    const rule = findStyleRule(sheet.cssRules, ".layer");
    expect(rule.style.getPropertyValue("pointer-events")).toBe("auto");
    expect(rule.style.getPropertyValue("position")).toBe("fixed");
  });

  it("applies the BB theme and keeps defaults for missing tokens", () => {
    api.setTheme({
      accent: "#e4e4e7",
      accentText: "#0b0b0c",
      border: "#27272a",
      danger: "",
      font: "Inter",
      input: "#0b0b0c",
      mutedText: "",
      ring: "#71717a",
      surface: "#0b0b0c",
      text: "#f4f4f5",
    });

    expect(host().style.getPropertyValue("--bba-surface")).toBe("#0b0b0c");
    expect(host().style.getPropertyValue("--bba-mutedText")).toBe("");
    const css = Array.from(shadow().adoptedStyleSheets[0].cssRules, (rule) => rule.cssText).join(
      "\n",
    );
    expect(css).not.toMatch(/#ff00ff|255,\s*0,\s*255/iu);
  });

  it("removes everything on teardown", () => {
    api.teardown();

    expect(host()).toBeNull();
    expect(win.__bbBrowserAnnotate).toBeUndefined();
  });
});

describe("hover and selection", () => {
  it("outlines the hovered element in white with a dark shadow and a size label", () => {
    layer().dispatchEvent(pointer("pointermove", 120, 210));

    const highlight = shadow().querySelector(".highlight") as HTMLElement;
    expect(highlight.style.left).toBe("100px");
    expect(highlight.style.width).toBe("80px");
    const rule = findStyleRule(shadow().adoptedStyleSheets[0].cssRules, ".highlight");
    expect(rule.style.getPropertyValue("border")).toBe("2px solid rgb(255, 255, 255)");
    expect(rule.style.getPropertyValue("box-shadow")).toContain("0 0 0 1px rgba(0,0,0,.85)");
    expect(requireFixtureValue(shadow().querySelector(".tag")).textContent).toBe("a 80×30");
  });

  it("selects the element box on click and saves it with the comment", () => {
    click(120, 210);
    textarea().value = "Too much padding";
    press(textarea(), "Enter");

    expect(posted).toEqual([
      {
        comment: "Too much padding",
        isFixed: false,
        kind: "a",
        rect: { height: 30, width: 80, x: 100, y: 200 },
        scroll: { x: 0, y: 0 },
        type: "save",
        url: location.href,
        viewport: { height: 900, width: 1440 },
      },
    ]);
  });

  it("selects a region on a drag of 6 px or more", () => {
    drag([300, 300], [500, 400]);
    textarea().value = "Wrong color";
    press(textarea(), "Enter");

    expect(posted[0]).toMatchObject({
      kind: "region",
      rect: { height: 100, width: 200, x: 300, y: 300 },
    });
  });

  it("treats a drag under 6 px as a click", () => {
    layer().dispatchEvent(pointer("pointermove", 120, 210));
    drag([120, 210], [124, 213]);
    textarea().value = "x";
    press(textarea(), "Enter");

    expect(posted[0]).toMatchObject({ kind: "a", rect: { height: 30, width: 80, x: 100, y: 200 } });
  });

  it("clips a region to the viewport", () => {
    drag([1400, 850], [1600, 1000]);
    textarea().value = "x";
    press(textarea(), "Enter");

    expect(posted[0]).toMatchObject({ rect: { height: 50, width: 40, x: 1400, y: 850 } });
  });
});
describe("submission capture lifecycle", () => {
  it("removes sent pins without a reload and excludes them from the next capture", async () => {
    const url = "https://example.com/page";
    const annotations: Annotation[] = [
      {
        comment: "First capture",
        id: "a",
        isFixed: true,
        kind: "button",
        number: 1,
        rect: { height: 30, width: 80, x: 100, y: 200 },
        threadId: "thr",
        url,
        urlKey: url,
        viewport: { height: 900, width: 1440 },
      },
    ];
    const hidden = createHiddenPins();
    let listener: ((data: unknown) => void) | undefined;
    const captured: { visibility: string; pins: string[] }[] = [];
    const controller = createAnnotateController({
      capture: fixtureReply(() => {
        captured.push({
          pins: [...shadow().querySelectorAll(".pin")].map((pin) => pin.textContent),
          visibility: host().style.visibility,
        });
        return { base64: "capture", height: 900, width: 1440 };
      }),
      isHidden: hidden.has,
      onError: (error) => {
        throw error;
      },
      onModeChange: () => {},
      page: {
        evaluate: fixtureReply((script: string) => {
          if (script === annotatorInstallScript()) {
            installAnnotator(win, (data) => listener?.(data), "open");
            return true;
          }
          return evaluatePageScript(script);
        }),
        onMessage: (next) => {
          listener = next;
          return () => {};
        },
      },
      pills: () => ({ insert: () => {}, remove: () => {} }),
      render: () => Promise.resolve("JPEG"),
      rpc: {
        call: fixtureReply((method: string, input: CreateInput) => {
          if (method === "create") {
            const created = { ...input, id: "b", label: "2 · a", urlKey: url };
            annotations.push(created);
            return created;
          }
          return annotations;
        }),
      } as unknown as AnnotationsRpc,
      tabId: "tab",
      threadId: "thr",
    });
    const unsubscribe = hidden.subscribe(() => {
      controller.applyHidden();
    });
    const tracker = createPillTracker({
      clearResolved: () => Promise.resolve({ removed: [] }),
      hide: hidden.hide,
      remove: () => Promise.reject(new Error("Must not delete a queued capture")),
      show: hidden.show,
    });
    try {
      await controller.attach(url);
      await controller.setMode(true);
      expect([...shadow().querySelectorAll(".pin")].map((pin) => pin.textContent)).toEqual(["1"]);
      tracker.observe("thr", ["a"]);
      tracker.observe("thr", []);
      tracker.submitted("thr");
      await Promise.resolve();
      await controller.ensureInstalled();
      expect([...shadow().querySelectorAll(".pin")]).toEqual([]);

      click(120, 210);
      textarea().value = "Second capture";
      press(textarea(), "Enter");
      await controller.ensureInstalled();

      expect(captured).toEqual([{ pins: [], visibility: "hidden" }]);
      expect([...shadow().querySelectorAll(".pin")].map((pin) => pin.textContent)).toEqual(["2"]);
      expect(annotations[0].comment).toBe("First capture");
    } finally {
      tracker.dispose();
      unsubscribe();
      controller.dispose();
    }
  });
});

describe("comment entry", () => {
  beforeEach(() => click(120, 210));

  it("preserves the selected area, comment and pins after a failed command and manual reactivation", async () => {
    const evaluate = vi.fn(
      fixtureReply((script: string) =>
        evaluatePageScript(script, (message) => posted.push(message)),
      ),
    );
    const controller = createAnnotateController({
      capture: vi.fn(),
      isHidden: () => false,
      onError: vi.fn(),
      onModeChange: vi.fn(),
      page: { evaluate, onMessage: () => () => {} },
      pills: () => null,
      render: vi.fn(),
      rpc: { call: vi.fn() } as unknown as AnnotationsRpc,
      tabId: "tab",
      threadId: "thr",
    });
    api.setPins([
      {
        comment: "Saved pin",
        id: "a",
        isFixed: true,
        number: 1,
        rect: { height: 50, width: 40, x: 20, y: 30 },
      },
    ]);
    textarea().value = "Keep this draft";
    const originalHost = host();
    const originalForm = textarea();
    await controller.setMode(true);
    evaluate.mockRejectedValueOnce(new Error("Page command blocked"));

    await expect(controller.setMode(false)).rejects.toThrow("Page command blocked");
    await controller.setMode(true);

    expect(host()).toBe(originalHost);
    expect(textarea()).toBe(originalForm);
    expect(textarea().value).toBe("Keep this draft");
    expect(requireFixtureValue(shadow().querySelector(".pin")).textContent).toBe("1");
    press(textarea(), "Enter");
    expect(posted).toEqual([
      {
        comment: "Keep this draft",
        isFixed: false,
        kind: "a",
        rect: { height: 30, width: 80, x: 100, y: 200 },
        scroll: { x: 0, y: 0 },
        type: "save",
        url: location.href,
        viewport: { height: 900, width: 1440 },
      },
    ]);
    controller.dispose();
  });

  it("does not save a blank comment", () => {
    textarea().value = "   ";
    press(textarea(), "Enter");

    expect(posted).toEqual([]);
    expect(textarea()).not.toBeNull();
  });

  it("adds a new line with Shift+Enter", () => {
    textarea().value = "line";
    press(textarea(), "Enter", { shiftKey: true });

    expect(posted).toEqual([]);
  });

  it("cancels with Esc and stays in annotate mode", () => {
    press(textarea(), "Escape");

    expect(textarea()).toBeNull();
    expect(layer()).not.toBeNull();
    expect(posted).toEqual([]);
  });

  it("dismisses an open form with Esc even when focus has left the host", () => {
    const pageKeys = vi.fn();
    document.addEventListener("keydown", pageKeys, true);
    link.focus();

    press(link, "Escape");

    expect(textarea()).toBeNull();
    expect(layer()).not.toBeNull();
    expect(pageKeys).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
    document.removeEventListener("keydown", pageKeys, true);
  });

  it("blocks capture-phase document focus traps when focusing the comment form", () => {
    link.focus();
    const trap = vi.fn();
    document.addEventListener("focusin", trap, true);
    document.addEventListener("focusout", trap, true);

    textarea().focus();

    expect(trap).not.toHaveBeenCalled();
    document.removeEventListener("focusin", trap, true);
    document.removeEventListener("focusout", trap, true);
  });

  it("limits comments to 4000 characters", () => {
    expect(textarea().maxLength).toBe(4000);
  });

  it("keeps the form open with an error when saving fails, and closes it when saved", () => {
    textarea().value = "x";
    press(textarea(), "Enter");
    expect(textarea().disabled).toBe(true);

    api.saveFailed("Screenshot failed");
    expect(textarea().disabled).toBe(false);
    expect(requireFixtureValue(shadow().querySelector(".error")).textContent).toBe(
      "Screenshot failed",
    );

    press(textarea(), "Enter");
    api.saved();
    expect(textarea()).toBeNull();
    expect(layer()).not.toBeNull();
  });

  it("keeps typing in the form away from page key handlers", () => {
    const pageKeys = vi.fn();
    document.addEventListener("keydown", pageKeys, true);
    window.addEventListener("keydown", pageKeys);
    textarea().value = "Too much padding";

    press(textarea(), "s");
    press(textarea(), "Enter");

    expect(pageKeys).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    document.removeEventListener("keydown", pageKeys, true);
    window.removeEventListener("keydown", pageKeys);
  });

  it("does not close a pin edit form when an earlier save finishes", () => {
    textarea().value = "x";
    press(textarea(), "Enter");
    api.setPins([
      {
        comment: "Old",
        id: "a",
        isFixed: true,
        number: 1,
        rect: { height: 10, width: 10, x: 0, y: 0 },
      },
    ]);
    requireFixtureValue(shadow().querySelector<HTMLElement>(".pin")).click();

    api.saved();

    expect(textarea().value).toBe("Old");
  });

  it("hides the overlay for a capture and shows it again", async () => {
    await api.hide();
    expect(host().style.visibility).toBe("hidden");

    api.show();
    expect(host().style.visibility).toBe("visible");
  });
});

const badges = () => [...shadow().querySelectorAll<HTMLElement>(".pin")];
describe("pins", () => {
  const pins: PagePin[] = [
    {
      comment: "Too much padding",
      id: "a",
      isFixed: false,
      number: 1,
      rect: { height: 30, width: 80, x: 100, y: 600 },
    },
    {
      comment: "Header",
      id: "b",
      isFixed: true,
      number: 2,
      rect: { height: 60, width: 1440, x: 0, y: 0 },
    },
  ];

  beforeEach(() => api.setPins(pins));

  it("draws numbered pins that move on scroll, except fixed ones", () => {
    expect(badges().map((badge) => [badge.textContent, badge.style.top])).toEqual([
      ["1", "589px"],
      ["2", "-11px"],
    ]);

    Object.defineProperty(window, "scrollY", { configurable: true, value: 300 });
    window.dispatchEvent(new Event("scroll"));

    expect(badges().map((badge) => badge.style.top)).toEqual(["289px", "-11px"]);
  });

  it("edits a comment from its pin", () => {
    badges()[0].click();
    expect(textarea().value).toBe("Too much padding");
    textarea().value = "Use 8px";
    press(textarea(), "Enter");

    expect(posted).toEqual([{ comment: "Use 8px", id: "a", type: "update" }]);
    expect(textarea()).toBeNull();
  });

  it("deletes from its pin", () => {
    badges()[1].click();
    (shadow().querySelector("button.danger") as HTMLButtonElement).click();

    expect(posted).toEqual([{ id: "b", type: "delete" }]);
  });

  it("keeps pins clickable when annotate mode is off", () => {
    api.setMode(false);
    badges()[0].click();

    expect(textarea()).not.toBeNull();
  });
});

describe("serialized script", () => {
  it("installs from the evaluated string without access to module bindings", async () => {
    api.teardown();
    const postMessage = vi.fn();
    const run = (script: string) => evaluatePageScript(script, postMessage);

    expect(run(annotatorInstallScript())).toBe(true);
    expect(await run(annotatorCallScript("setMode", true))).toBe(true);
    press(document.body, "Escape");

    expect(postMessage).toHaveBeenCalledWith({ on: false, type: "mode" });
  });

  it("reports when the annotator is not installed", async () => {
    api.teardown();

    expect(await evaluatePageScript(annotatorCallScript("show"))).toBe(false);
  });
});
