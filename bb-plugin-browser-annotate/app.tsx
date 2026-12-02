import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { definePluginApp, useComposers, useRealtime, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { CHANGED_CHANNEL } from "./lib/annotation";
import type { rpcContract } from "./lib/contract";
import { createAnnotateController } from "./lib/controller";
import type { AnnotateController } from "./lib/controller";
import { createHiddenPins } from "./lib/hidden-pins";
import type { HiddenPins } from "./lib/hidden-pins";
import { createPillTracker } from "./lib/pill-tracker";
import { renderAnnotatedJpeg } from "./lib/render";
import {
  annotationIdsInDraft,
  createTabCapturer,
  findThreadComposer,
  insertAnnotationPill,
  registerBrowserToolbarAction,
  registerHeadlessOverlay,
  removeAnnotationPill,
} from "./lib/sdk-adapter";
import type { BrowserTabProps } from "./lib/sdk-adapter";
import { useHostTheme } from "./lib/theme";

const INSTALL_CHECK_MS = 1000;

type ThreadComposer = PluginComposerApi & { scope: { kind: "thread"; threadId: string } };

const isThreadComposer = function isThreadComposer(
  composer: PluginComposerApi,
): composer is ThreadComposer {
  return composer.scope.kind === "thread";
};

const useLatest = function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
};

const createControllerSlot = function createControllerSlot() {
  let controller: AnnotateController | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => controller,
    publish(next: AnnotateController | null) {
      if (controller === next) {
        return;
      }
      controller = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export const AnnotateControl = ({
  threadId,
  tabId,
  url,
  page,
  hiddenPins,
}: BrowserTabProps & { hiddenPins: HiddenPins }) => {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const capturer = useMemo(() => createTabCapturer(sdk), [sdk]);
  const composers = useComposers();
  const composer = useLatest(findThreadComposer(composers, threadId));
  const [on, setOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const reportError = useCallback((cause: unknown, replaceCurrent = false) => {
    let message;
    if (cause instanceof Error) {
      ({ message } = cause);
    } else if (typeof cause === "string") {
      message = cause;
    } else {
      message = "";
    }
    const nextError = message.trim() || "Browser Annotate could not run on this page.";
    setError((current) => (replaceCurrent ? nextError : (current ?? nextError)));
  }, []);
  const controllerSlot = useMemo(() => createControllerSlot(), []);
  const controller = useSyncExternalStore(controllerSlot.subscribe, controllerSlot.getSnapshot);

  useEffect(() => {
    if (!page) {
      return;
    }
    const created = createAnnotateController({
      capture: (tab) => capturer.capture(tab),
      isHidden: (id) => hiddenPins.has(id),
      onError: reportError,
      onModeChange: setOn,
      page,
      pills: () => {
        const { current } = composer;
        return (
          current && {
            insert: (pill) => insertAnnotationPill(current, pill),
            remove: (id) => removeAnnotationPill(current, id),
          }
        );
      },
      render: renderAnnotatedJpeg,
      rpc,
      tabId,
      threadId,
    });
    controllerSlot.publish(created);
    return () => {
      created.dispose();
      controllerSlot.publish(null);
      setOn(false);
    };
  }, [threadId, tabId, page, rpc, capturer, composer, hiddenPins, reportError, controllerSlot]);

  useEffect(() => {
    if (!controller || error) {
      return;
    }
    const timer = setInterval(() => {
      controller.ensureInstalled().catch(reportError);
    }, INSTALL_CHECK_MS);
    return () => clearInterval(timer);
  }, [controller, error, reportError]);

  useEffect(() => {
    if (!controller) {
      return;
    }
    return hiddenPins.subscribe(() => {
      controller.applyHidden().catch(reportError);
    });
  }, [controller, hiddenPins, reportError]);

  useEffect(() => {
    void controller?.attach(url).then(() => setError(null), reportError);
  }, [controller, url, reportError]);

  const theme = useHostTheme();
  useEffect(() => {
    void controller?.setTheme(theme).catch(reportError);
  }, [controller, theme, reportError]);

  useRealtime(CHANGED_CHANNEL, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) {
      void controller?.refreshPins().catch(reportError);
    }
  });

  if (!page) {
    return null;
  }

  const setMode = async (next: boolean) => {
    if (!controller || pending) {
      return;
    }
    setPending(true);
    await (async () => controller.setMode(next))()
      .then(() => setError(null))
      .catch((error: unknown) => reportError(error, true))
      .finally(() => setPending(false));
  };

  return (
    <div className="relative inline-flex">
      <button
        type="button"
        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground disabled:cursor-wait disabled:opacity-50 hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-pressed:bg-state-active aria-pressed:text-foreground"
        aria-pressed={on}
        aria-busy={pending}
        disabled={!controller || pending}
        aria-label={on ? "Stop annotating" : "Annotate page"}
        title={on ? "Stop annotating (Esc)" : "Annotate page"}
        onClick={() => {
          setMode(!on);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && on) {
            event.preventDefault();
            void setMode(false);
          }
        }}
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
      {error && (
        <div
          role="alert"
          className="absolute right-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-popover p-3 text-xs text-popover-foreground break-words"
        >
          Browser Annotate could not complete the action. {error} Use the annotation button to try
          again.
        </div>
      )}
    </div>
  );
};

export const PillSync = ({ hiddenPins }: { hiddenPins: HiddenPins }) => {
  const rpc = useRpc<typeof rpcContract>();
  const tracker = useMemo(
    () =>
      createPillTracker({
        clearResolved: (threadId) => rpc.call("clearResolved", { threadId }),
        hide: (id) => hiddenPins.hide(id),
        remove: (threadId, id) => rpc.call("remove", { id, threadId }),
        show: (id) => hiddenPins.show(id),
      }),
    [rpc, hiddenPins],
  );
  const threadComposers = useComposers().filter(isThreadComposer);
  const drafts = threadComposers.map((composer) => ({
    ids: annotationIdsInDraft(composer.draft),
    isSubmitting: composer.isSubmitting,
    threadId: composer.scope.threadId,
  }));
  const draftKey = JSON.stringify(drafts);
  const composerKey = threadComposers.map((composer) => composer.key).join("\u0000");
  const observed = useRef("");
  const submissions = useRef<{ key: string; unsubscribe: () => void } | null>(null);

  useEffect(
    () => () => {
      tracker.dispose();
      observed.current = "";
      submissions.current?.unsubscribe();
      submissions.current = null;
    },
    [tracker],
  );
  useEffect(() => {
    if (observed.current !== draftKey) {
      observed.current = draftKey;
      for (const { threadId, ids, isSubmitting } of drafts) {
        tracker.observe(threadId, ids, isSubmitting);
      }
    }
    if (submissions.current?.key === composerKey) {
      return;
    }
    submissions.current?.unsubscribe();
    const unsubscribes = threadComposers.map((composer) =>
      composer.onSubmitted(() => tracker.submitted(composer.scope.threadId)),
    );
    submissions.current = {
      key: composerKey,
      unsubscribe: () => {
        for (const unsubscribe of unsubscribes) {
          unsubscribe();
        }
      },
    };
  });

  return null;
};

export default definePluginApp((app) => {
  const hiddenPins = createHiddenPins();
  registerBrowserToolbarAction(app, {
    component: (props) => <AnnotateControl {...props} hiddenPins={hiddenPins} />,
    id: "annotate",
    title: "Annotate page",
  });
  registerHeadlessOverlay(app, {
    component: () => <PillSync hiddenPins={hiddenPins} />,
    id: "pill-sync",
  });
});
