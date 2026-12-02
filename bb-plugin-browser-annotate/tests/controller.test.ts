import { describe, expect, it, vi } from "vitest";
import type { Annotation, CreateInput } from "../lib/annotation";
import type { AnnotationsRpc } from "../lib/contract";
import {
  createAnnotateController,
  NO_COMPOSER_MESSAGE,
  OFF_SCREEN_MESSAGE,
} from "../lib/controller";
import type { PillWriter } from "../lib/controller";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const fakePage = function fakePage() {
  const scripts: string[] = [];
  let listener: ((data: unknown) => void) | null = null;
  let installed = false;
  const page = {
    evaluate: vi.fn(
      fixtureReply((script: string): unknown => {
        scripts.push(script);
        if (script.includes("bb.postMessage")) {
          installed = true;
          return true;
        }
        if (script.includes(".teardown(")) {
          installed = false;
        }
        return installed;
      }),
    ),
    onMessage: (next: (data: unknown) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const calls = () =>
    scripts.flatMap((script) => {
      const match = /await api\.(\w+)\((.*)\);/s.exec(script);
      return match ? [`${match[1]}(${match[2]})`] : [];
    });
  return {
    calls,
    emit: (data: unknown) => listener?.(data),
    navigateAway: () => {
      installed = false;
    },
    page,
  };
};

const stored = function stored(overrides: Partial<Annotation> = {}): Annotation {
  return {
    comment: "Too much padding",
    id: "a",
    isFixed: false,
    kind: "button",
    number: 1,
    rect: { height: 40, width: 100, x: 10, y: 320 },
    threadId: "thr",
    url: "https://example.com/a",
    urlKey: "https://example.com/a",
    viewport: { height: 900, width: 1440 },
    ...overrides,
  };
};

const setup = function setup(
  options: { pills?: PillWriter | null; capture?: () => Promise<never> } = {},
) {
  const fake = fakePage();
  const annotations: Annotation[] = [];
  const api = {
    create: vi.fn(
      fixtureReply((input: CreateInput) => {
        const created = stored({
          id: `id-${input.number}`,
          number: input.number,
          rect: input.rect,
          url: input.url,
        });
        annotations.push(created);
        return { ...created, label: `${input.number} · ${input.kind}` };
      }),
    ),
    listForThread: vi.fn(() => Promise.resolve(annotations)),
    listForUrl: vi.fn(() => Promise.resolve(annotations)),
    remove: vi.fn(() => Promise.resolve({ removed: [] })),
    update: vi.fn(() => Promise.resolve({})),
  };
  const rpc = {
    call: (method: keyof typeof api, input: never) => api[method](input),
  } as unknown as AnnotationsRpc;
  const pills: PillWriter = { insert: vi.fn(), remove: vi.fn() };
  const hidden = new Set<string>();
  const order: string[] = [];
  const onModeChange = vi.fn();
  const onError = vi.fn();
  const controller = createAnnotateController({
    capture:
      options.capture ??
      fixtureReply(() => {
        order.push(`capture after ${fake.calls().at(-1)}`);
        return { base64: "AAA", height: 1800, width: 2880 };
      }),
    isHidden: (id) => hidden.has(id),
    onError,
    onModeChange,
    page: fake.page,
    pills: () => (options.pills === undefined ? pills : options.pills),
    render: vi.fn(() => Promise.resolve("JPEG")),
    rpc,
    tabId: "tab",
    threadId: "thr",
  });
  return { ...fake, annotations, api, controller, hidden, onError, onModeChange, order, pills };
};

const saveMessage = {
  comment: "Too much padding",
  isFixed: false,
  kind: "button",
  rect: { height: 40, width: 100, x: 10, y: 20 },
  scroll: { x: 0, y: 300 },
  type: "save",
  url: "https://example.com/a",
  viewport: { height: 900, width: 1440 },
};

const flush = async function flush(controller: { refreshPins: () => Promise<void> }) {
  await controller.refreshPins();
};

describe("annotate controller", () => {
  it("rejects failed operations while keeping the queue usable", async () => {
    const { controller, page, calls } = setup();
    page.evaluate.mockRejectedValueOnce(new Error("Page scripting denied"));

    await expect(controller.attach("https://example.com/a")).rejects.toThrow(
      "Page scripting denied",
    );
    await controller.attach("https://example.com/a");
    page.evaluate.mockRejectedValueOnce(new Error("Activation denied"));
    await expect(controller.setMode(true)).rejects.toThrow("Activation denied");
    await controller.setMode(true);

    expect(calls().at(-1)).toBe("setMode(true)");
  });

  it("skips watchdog ticks queued behind a failure until a manual action succeeds", async () => {
    const { controller, page, calls } = setup();
    await controller.attach("https://example.com/a");
    page.evaluate.mockClear();
    let rejectPending!: (error: Error) => void;
    const pending = new Promise<boolean>((_resolve, reject) => {
      rejectPending = reject;
    });
    page.evaluate.mockImplementationOnce(() => pending);

    const failed = expect(controller.ensureInstalled()).rejects.toThrow("Page unavailable");
    await Promise.resolve();
    expect(page.evaluate).toHaveBeenCalledTimes(1);
    const queued = [controller.ensureInstalled(), controller.ensureInstalled()];
    rejectPending(new Error("Page unavailable"));
    await failed;
    await Promise.all(queued);
    await controller.ensureInstalled();

    expect(page.evaluate).toHaveBeenCalledTimes(1);
    await controller.applyHidden();
    expect(calls().at(-1)).toBe("setPins([])");
    await controller.ensureInstalled();
    expect(calls().at(-1)).toBe("setPins([])");

    await controller.setMode(true);
    await controller.ensureInstalled();
    expect(calls().slice(-2)).toEqual(["setMode(true)", "ping()"]);

    page.evaluate.mockRejectedValueOnce(new Error("Page unavailable again"));
    await expect(controller.ensureInstalled()).rejects.toThrow("Page unavailable again");
    await controller.attach("https://example.com/b");
    await controller.ensureInstalled();
    expect(calls().slice(-3)).toEqual(["setMode(true)", "setPins([])", "ping()"]);
  });

  it.each([
    { operation: "attach", results: [undefined] },
    { operation: "attach", results: [true, false] },
    { operation: "setMode", results: [null] },
    { operation: "setMode", results: [false, true, true, true, false] },
  ])("rejects unconfirmed $operation acknowledgements $results", async ({ operation, results }) => {
    const { controller, page, onModeChange } = setup();
    for (const result of results) {
      page.evaluate.mockResolvedValueOnce(result);
    }

    const action =
      operation === "attach"
        ? controller.attach("https://example.com/a")
        : controller.setMode(true);

    await expect(action).rejects.toThrow("did not confirm");
    expect(page.evaluate).toHaveBeenCalledTimes(results.length);
    expect(onModeChange).not.toHaveBeenCalledWith(true);
  });

  it("reports failed page-message delivery once and keeps later operations usable", async () => {
    const { controller, page, emit, onError, calls } = setup({ pills: null });
    await controller.attach("https://example.com/a");
    const error = new Error("Could not display the save error");
    page.evaluate.mockRejectedValueOnce(error);

    emit(saveMessage);
    await flush(controller);

    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await controller.setMode(true);
    expect(calls().at(-1)).toBe("setMode(true)");
  });

  it("installs the picker and loads the pins of the attached URL", async () => {
    const { controller, api, calls } = setup();

    await controller.attach("https://example.com/b");

    expect(api.listForUrl).toHaveBeenCalledWith({ threadId: "thr", url: "https://example.com/b" });
    expect(calls()).toEqual(["setMode(false)", "setPins([])"]);
  });

  it("reinstalls the picker after the page navigated", async () => {
    const { controller, calls, navigateAway, page } = setup();
    await controller.attach("https://example.com/a");
    await controller.setMode(true);
    navigateAway();
    page.evaluate.mockClear();

    await controller.ensureInstalled();

    expect(
      page.evaluate.mock.calls.filter(([script]) => script.includes("bb.postMessage")),
    ).toHaveLength(1);
    expect(calls().slice(-3)).toEqual(["setMode(true)", "setPins([])", "ping()"]);
  });

  it("captures with the overlay hidden, stores the page rect, and adds a pill", async () => {
    const { controller, emit, api, pills, calls, order } = setup();
    await controller.attach("https://example.com/a");

    emit(saveMessage);
    await flush(controller);

    expect(order).toEqual(["capture after hide()"]);
    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({
        imageBase64: "JPEG",
        number: 1,
        rect: { height: 40, width: 100, x: 10, y: 320 },
      }),
    );
    expect(pills.insert).toHaveBeenCalledWith({ id: "id-1", label: "1 · button" });
    expect(calls()).toContain("saved()");
    expect(calls().indexOf("show()")).toBeGreaterThan(calls().indexOf("hide()"));
  });

  it("keeps the form open and shows the overlay again when the capture fails", async () => {
    const { controller, emit, api, pills, calls } = setup({
      capture: () => Promise.reject(new Error("Capture failed")),
    });
    await controller.attach("https://example.com/a");

    emit(saveMessage);
    await flush(controller);

    expect(calls()).toContain("show()");
    expect(calls()).toContain('saveFailed("Capture failed")');
    expect(api.create).not.toHaveBeenCalled();
    expect(pills.insert).not.toHaveBeenCalled();
  });

  it("refuses to save without a thread composer", async () => {
    const { controller, emit, api, calls } = setup({ pills: null });
    await controller.attach("https://example.com/a");

    emit(saveMessage);
    await flush(controller);

    expect(calls()).toContain(`saveFailed(${JSON.stringify(NO_COMPOSER_MESSAGE)})`);
    expect(api.create).not.toHaveBeenCalled();
  });

  it("stores an edited comment without touching the pill", async () => {
    const { controller, emit, api, pills } = setup();
    await controller.attach("https://example.com/a");

    emit({ comment: "Use 8px", id: "a", type: "update" });
    await flush(controller);

    expect(api.update).toHaveBeenCalledWith({ comment: "Use 8px", id: "a", threadId: "thr" });
    expect(pills.insert).not.toHaveBeenCalled();
    expect(pills.remove).not.toHaveBeenCalled();
  });

  it("deletes from a pin and removes the pill", async () => {
    const { controller, emit, api, pills } = setup();
    await controller.attach("https://example.com/a");

    emit({ id: "a", type: "delete" });
    await flush(controller);

    expect(api.remove).toHaveBeenCalledWith({ id: "a", threadId: "thr" });
    expect(pills.remove).toHaveBeenCalledWith("a");
  });

  it("leaves out hidden pins without asking the server again", async () => {
    const { controller, api, calls, hidden, annotations } = setup();
    annotations.push(stored({ id: "a" }), stored({ id: "b", number: 2 }));
    await controller.attach("https://example.com/a");
    vi.mocked(api.listForUrl).mockClear();

    hidden.add("a");
    await controller.applyHidden();

    expect(api.listForUrl).not.toHaveBeenCalled();
    expect(calls().at(-1)).toMatch(/^setPins\(\[\{"id":"b"/);
  });

  it("passes the BB theme to the page and keeps it after a reinstall", async () => {
    const { controller, calls, navigateAway, page } = setup();
    const theme = {
      accent: "#eee",
      accentText: "#111",
      border: "#333",
      danger: "#f55",
      font: "Inter",
      input: "#000",
      mutedText: "#999",
      ring: "#888",
      surface: "#111",
      text: "#eee",
    };
    await controller.attach("https://example.com/a");

    await controller.setTheme(theme);
    navigateAway();
    page.evaluate.mockClear();
    await controller.ensureInstalled();

    expect(calls()).toContain(`setTheme(${JSON.stringify(theme)})`);
    expect(page.evaluate.mock.calls.some(([script]) => script.includes("api.setTheme("))).toBe(
      true,
    );
  });

  it("reports Esc from the page as mode off", async () => {
    const { controller, emit, onModeChange } = setup();
    await controller.attach("https://example.com/a");
    await controller.setMode(true);
    expect(onModeChange).toHaveBeenLastCalledWith(true);

    emit({ on: false, type: "mode" });
    await flush(controller);

    expect(onModeChange).toHaveBeenLastCalledWith(false);
  });

  it("reports a save whose area scrolled off screen instead of hanging", async () => {
    const { controller, emit, api, calls } = setup();
    await controller.attach("https://example.com/a");

    emit({ ...saveMessage, rect: { height: 40, width: 100, x: 10, y: -500 } });
    await flush(controller);

    expect(api.create).not.toHaveBeenCalled();
    expect(calls()).toContain(`saveFailed(${JSON.stringify(OFF_SCREEN_MESSAGE)})`);
  });

  it("checks for the picker without changing its mode", async () => {
    const { controller, calls } = setup();
    await controller.attach("https://example.com/a");
    await controller.setMode(true);

    await controller.ensureInstalled();

    expect(calls().at(-1)).toBe("ping()");
  });

  it("ignores messages that fail validation", async () => {
    const { controller, emit, api } = setup();
    await controller.attach("https://example.com/a");

    emit({ type: "delete" });
    emit({ rect: "everything", type: "save" });
    await flush(controller);

    expect(api.remove).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });
});
