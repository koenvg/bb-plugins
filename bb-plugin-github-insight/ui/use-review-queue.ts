import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ReviewQueueResult, ReviewQueueView, rpcContract } from "../contract";
import { readReviewQueueUpdate, REVIEW_QUEUE_UPDATED_CHANNEL } from "../core/review-queue-updated";
import { messageOf } from "./error-message";

export interface ReviewQueueState {
  view: ReviewQueueView | null;
  error: string | null;
  refreshing: boolean;
  refresh: () => void;
}

export const useReviewQueue = function useReviewQueue(): ReviewQueueState {
  const rpc = useRpc<typeof rpcContract>();
  const [view, setView] = useState<ReviewQueueView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const latestResult = useRef(0);
  const invalidate = useCallback(() => (latestResult.current += 1), []);

  const apply = useCallback((result: ReviewQueueResult) => {
    if (result.kind === "loading") {
      return;
    }
    if (result.kind === "ok") {
      const { kind: _, ...loaded } = result;
      setView(loaded);
      setLoadError(null);
    } else {
      if (result.lastGood !== null) {
        setView(result.lastGood);
      }
      setLoadError(result.message);
    }
  }, []);

  const track = useCallback(
    async (call: () => Promise<ReviewQueueResult>) => {
      const request = invalidate();
      try {
        const result = await call();
        if (request === latestResult.current) {
          apply(result);
        }
      } catch (error: unknown) {
        if (request === latestResult.current) {
          setLoadError(messageOf(error));
        }
      }
    },
    [apply, invalidate],
  );

  useEffect(() => {
    const load = async () => {
      await track(() => rpc.call("getReviewQueue", {}));
    };
    void load();
    return () => {
      invalidate();
    };
  }, [rpc, track, invalidate]);

  useRealtime(REVIEW_QUEUE_UPDATED_CHANNEL, (payload) => {
    const update = readReviewQueueUpdate(payload);
    if (update === null) {
      return;
    }
    invalidate();
    apply(update);
  });

  const refresh = useCallback(() => {
    setRefreshing(true);
    void track(() => rpc.call("refreshReviewQueue", {})).finally(() => setRefreshing(false));
  }, [rpc, track]);

  return { error: loadError, refresh, refreshing, view };
};
