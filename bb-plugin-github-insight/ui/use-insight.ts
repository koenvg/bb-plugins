import { useCallback, useEffect } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { InsightResult, rpcContract } from "../contract";
import { INSIGHT_UPDATED_CHANNEL, mentionsThread } from "../core/insight-updated";
import { insightSnapshot, rememberInsight } from "./pr-availability";
import { useThreadResult } from "./use-thread-result";
import type { LoadMode } from "./use-thread-result";

export const useInsight = function useInsight(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const fetchInsight = useCallback(
    (id: string, mode: LoadMode) =>
      rpc.call(mode === "refresh" ? "refresh" : "getInsight", { threadId: id }),
    [rpc],
  );
  const { refresh: refreshResult, ...state } = useThreadResult(
    threadId,
    fetchInsight,
    insightSnapshot,
  );

  const preserveLastGood = useCallback(
    (result: InsightResult | null): InsightResult | null => {
      const previous = insightSnapshot(threadId);
      return result?.kind === "error" && previous !== null
        ? { ...previous, error: result.message }
        : result;
    },
    [threadId],
  );
  const result = preserveLastGood(state.result);
  const refresh = useCallback(
    async () => preserveLastGood(await refreshResult()),
    [refreshResult, preserveLastGood],
  );

  useEffect(() => {
    if (result !== null) {
      rememberInsight(threadId, result);
    }
  }, [threadId, result]);

  useRealtime(INSIGHT_UPDATED_CHANNEL, (payload) => {
    if (mentionsThread(payload, threadId)) {
      state.reload();
    }
  });

  return { ...state, refresh, result };
};
