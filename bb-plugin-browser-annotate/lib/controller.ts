import type { Annotation } from "./annotation";
import type { AnnotationsRpc } from "./contract";
import { planCrop } from "./geometry";
import type { CropPlan } from "./geometry";
import type { AnnotatorApi, PagePin, PageTheme } from "./page/annotator";
import { parsePageMessage } from "./page/messages";
import type { SaveMessage } from "./page/messages";
import { annotatorCallScript, annotatorInstallScript } from "./page/script";
import type { PageScripting, TabCapture } from "./sdk-adapter";

export interface PillWriter {
  insert: (pill: { id: string; label: string }) => void;
  remove: (id: string) => void;
}
export interface ControllerDeps {
  threadId: string;
  tabId: string;
  page: PageScripting;
  rpc: AnnotationsRpc;
  capture: (tab: { threadId: string; tabId: string }) => Promise<TabCapture>;
  render: (capture: TabCapture, plan: CropPlan, number: number) => Promise<string>;
  pills: () => PillWriter | null;
  isHidden: (id: string) => boolean;
  onModeChange: (on: boolean) => void;
  onError: (error: unknown) => void;
}
export const NO_COMPOSER_MESSAGE = "Open this thread's chat to add annotations.";
export const OFF_SCREEN_MESSAGE =
  "The marked area is not on screen. Scroll back to it and save again.";
const toPin = function toPin({ id, number, comment, rect, isFixed }: Annotation): PagePin {
  // Keep the field order in the serialized setPins command.
  return Object.fromEntries([
    ["id", id],
    ["number", number],
    ["comment", comment],
    ["rect", rect],
    ["isFixed", isFixed],
  ]) as PagePin;
};
const errorMessage = function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "The annotation could not be saved.";
};
const confirm = function confirm(result: unknown) {
  if (result !== true) {
    throw new Error("Browser Annotate did not confirm the page command completed.");
  }
};
export const createAnnotateController = function createAnnotateController(deps: ControllerDeps) {
  const { threadId, tabId, page, rpc } = deps;
  let url = "";
  let modeOn = false;
  let theme: PageTheme | null = null;
  let loadedPins: PagePin[] = [];
  let disposed = false;
  let checksPaused = false;
  let queue: Promise<void> = Promise.resolve();
  const visible = function visible(): PagePin[] {
    return loadedPins.filter((pin) => !deps.isHidden(pin.id));
  };
  const pins = async function pins(): Promise<PagePin[]> {
    if (url) {
      const annotations = await rpc.call("listForUrl", { threadId, url });
      loadedPins = annotations.map(toPin);
    } else {
      loadedPins = [];
    }
    return visible();
  };
  const install = async function install() {
    confirm(await page.evaluate(annotatorInstallScript()));
    if (theme) {
      confirm(await page.evaluate(annotatorCallScript("setTheme", theme)));
    }
    confirm(await page.evaluate(annotatorCallScript("setMode", modeOn)));
    confirm(await page.evaluate(annotatorCallScript("setPins", await pins())));
  };
  const call = async function call<M extends keyof AnnotatorApi>(
    method: M,
    ...args: Parameters<AnnotatorApi[M]>
  ) {
    const result = await page.evaluate(annotatorCallScript(method, ...args));
    if (result !== false) {
      return confirm(result);
    }
    if (checksPaused && method !== "setMode") {
      throw new Error("Browser Annotate is not installed on this page.");
    }
    await install();
    confirm(await page.evaluate(annotatorCallScript(method, ...args)));
  };
  const refreshPins = async function refreshPins() {
    await call("setPins", await pins());
  };
  const nextNumber = async function nextNumber(): Promise<number> {
    const existing = await rpc.call("listForThread", { threadId });
    let highest = 0;
    for (const annotation of existing) {
      highest = Math.max(highest, annotation.number);
    }
    return highest + 1;
  };
  const save = async function save(message: SaveMessage) {
    const pills = deps.pills();
    if (!pills) {
      await call("saveFailed", NO_COMPOSER_MESSAGE);
      return;
    }
    try {
      const number = await nextNumber();
      let capture: TabCapture;
      await call("hide");
      try {
        capture = await deps.capture({ tabId, threadId });
      } finally {
        await call("show");
      }
      const plan = planCrop(message.rect, message.viewport, capture);
      const imageBase64 = await deps.render(capture, plan, number);
      const rect = message.isFixed
        ? message.rect
        : {
            ...message.rect,
            x: message.rect.x + message.scroll.x,
            y: message.rect.y + message.scroll.y,
          };
      const created = await rpc.call("create", {
        comment: message.comment,
        imageBase64,
        isFixed: message.isFixed,
        kind: message.kind,
        number,
        rect,
        threadId,
        url: message.url,
        viewport: message.viewport,
      });
      pills.insert({ id: created.id, label: created.label });
      await call("saved");
      await refreshPins();
    } catch (error) {
      await call("saveFailed", errorMessage(error));
    }
  };
  const handle = async function handle(data: unknown) {
    const message = parsePageMessage(data);
    if (!message) {
      if (
        (
          data as {
            type?: unknown;
          } | null
        )?.type === "save"
      ) {
        await call("saveFailed", OFF_SCREEN_MESSAGE);
      }
      return;
    }
    if (message.type === "save") {
      return save(message);
    }
    if (message.type === "update") {
      try {
        await rpc.call("update", { comment: message.comment, id: message.id, threadId });
      } finally {
        await refreshPins();
      }
      return;
    }
    if (message.type === "delete") {
      await rpc.call("remove", { id: message.id, threadId });
      deps.pills()?.remove(message.id);
      return refreshPins();
    }
    if (message.type === "mode") {
      modeOn = message.on;
      deps.onModeChange(message.on);
    }
  };
  const enqueue = function enqueue(task: () => Promise<void>): Promise<void> {
    const result = queue.then(() => (disposed ? undefined : task()));
    queue = result.catch(() => {
      checksPaused = true;
    });
    return result;
  };
  const unsubscribe = page.onMessage((data) => {
    void (async () => {
      try {
        await enqueue(() => handle(data));
      } catch (error) {
        if (!disposed) {
          deps.onError(error);
        }
      }
    })();
  });
  return {
    applyHidden() {
      return enqueue(() => call("setPins", visible()));
    },
    attach(nextUrl: string) {
      url = nextUrl;
      return enqueue(async () => {
        deps.onModeChange(false);
        await install();
        checksPaused = false;
        if (!disposed) {
          deps.onModeChange(modeOn);
        }
      });
    },
    dispose() {
      disposed = true;
      unsubscribe();
      void page.evaluate(annotatorCallScript("teardown")).catch(() => {
        // Best-effort teardown when the page is already gone.
      });
    },
    ensureInstalled() {
      return enqueue(async () => {
        if (!checksPaused) {
          await call("ping");
        }
      });
    },
    refreshPins() {
      return enqueue(refreshPins);
    },
    setMode(on: boolean) {
      return enqueue(async () => {
        await call("setMode", on);
        if (disposed) {
          return;
        }
        modeOn = on;
        checksPaused = false;
        deps.onModeChange(on);
      });
    },
    setTheme(next: PageTheme) {
      theme = next;
      return enqueue(() => call("setTheme", next));
    },
  };
};
export type AnnotateController = ReturnType<typeof createAnnotateController>;
