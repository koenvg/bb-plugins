import {
  definePluginApp,
  experimental_useSidebarThreads,
  type PluginComposerThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo } from "react";
import { resolveParentSidebarRowStatuses } from "./model";
import { createRowStatusBridge, type RowStatusBridge } from "./row-status-bridge";
import { HiddenSubthreadsBanner } from "./subthreads-card";

const EMPTY_ROW_STATUSES: ReadonlyMap<string, PluginComposerThreadRowStatus> = new Map();

const HiddenSubthreadsObserver = ({ bridge }: { bridge: RowStatusBridge }) => {
  const { threads } = experimental_useSidebarThreads();
  const rowStatuses = useMemo(() => resolveParentSidebarRowStatuses(threads), [threads]);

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
