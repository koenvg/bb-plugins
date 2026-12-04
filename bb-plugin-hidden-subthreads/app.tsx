import { definePluginApp } from "@get-bb/plugin-sdk/app";
import type { PluginComposerThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo } from "react";
import { createRowStatusBridge } from "./row-status-bridge";
import type { RowStatusBridge } from "./row-status-bridge";
import { HiddenSubthreadsBanner } from "./subthreads-card";
import { useHiddenSubthreadsByParent } from "./use-hidden-subthreads";

const EMPTY_ROW_STATUSES: ReadonlyMap<string, PluginComposerThreadRowStatus> = new Map();

const HiddenSubthreadsObserver = ({ bridge }: { bridge: RowStatusBridge }) => {
  const byParent = useHiddenSubthreadsByParent();
  const rowStatuses = useMemo(() => {
    const statuses = new Map<string, PluginComposerThreadRowStatus>();
    for (const [parentId, rollup] of Object.entries(byParent)) {
      if (rollup.sidebarRowStatus !== null) {
        statuses.set(parentId, rollup.sidebarRowStatus);
      }
    }
    return statuses;
  }, [byParent]);

  useEffect(() => {
    bridge.update(rowStatuses);
  }, [bridge, rowStatuses]);

  useEffect(() => () => bridge.update(EMPTY_ROW_STATUSES), [bridge]);

  return null;
};

export default definePluginApp((app) => {
  const bridge = createRowStatusBridge();

  app.contentScripts.register({
    id: "parent-row-status",
    mount({ experimental_setThreadRowStatus, signal }) {
      if (signal.aborted || !experimental_setThreadRowStatus) {
        return;
      }
      const dispose = bridge.attachSetter(experimental_setThreadRowStatus);
      const onAbort = () => {
        dispose();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        signal.removeEventListener("abort", onAbort);
        dispose();
      };
    },
  });

  const OverlayObserver = () => <HiddenSubthreadsObserver bridge={bridge} />;

  app.slots.experimental_appOverlay({
    component: OverlayObserver,
    id: "hidden-subthreads-observer",
  });

  app.composer.customize({
    banners: [
      {
        chrome: "bare",
        component: HiddenSubthreadsBanner,
        id: "hidden-subthreads-card",
      },
    ],
    id: "hidden-subthreads",
    scopes: ["thread"],
  });
});
