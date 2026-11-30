import { useEffect } from "react";
import { experimental_useAppPanel, useComposer } from "@get-bb/plugin-sdk/app";
import { bindNativeSubagents } from "./native-composer-navigation.js";
import { openSubagentsTab } from "./open-subagents-tab.js";
import { useSubagentsHistory } from "./use-subagents-history.js";

/** Bare SDK receiver only. It adds no DOM or layout to the native composer. */
export const NativeSubagentsContext = () => {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : undefined;
  const providerId = composer.selection?.providerId;
  const current = useSubagentsHistory(providerId === "pi-subagents" ? threadId : undefined);
  const panel = experimental_useAppPanel();
  useEffect(() => {
    if (!threadId) {
      return;
    }
    return bindNativeSubagents({
      open: (rowId) =>
        openSubagentsTab(panel, {
          params: rowId === null ? { overview: true } : { rowId },
          tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
        }),
      providerId,
      rows:
        !current.loading && !current.error && current.state?.availability === "available"
          ? current.state.rows
          : [],
      threadId,
    });
  }, [threadId, providerId, current.state, current.loading, current.error, panel]);
  return null;
};
