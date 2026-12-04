import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import type { ChangesResult, DiffTarget } from "../core/changes";
import { messageOf } from "../core/changes";

export interface ChangesState {
  result: ChangesResult | null;
  loadedTarget: DiffTarget | null;
  loading: boolean;
  generation: number;
  refresh: () => void;
}
export const useChanges = function useChanges(threadId: string, target: DiffTarget): ChangesState {
  const rpc = useRpc<typeof rpcContract>();
  const [loaded, setLoaded] = useState<{
    result: ChangesResult;
    target: DiffTarget;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const latestRequest = useRef(0);
  const [generation, setGeneration] = useState(0);
  const load = useCallback(async () => {
    latestRequest.current += 1;
    const request = latestRequest.current;
    setGeneration(request);
    setLoading(true);
    const next = await rpc
      .call("getChanges", { target, threadId })
      .catch((error: unknown): ChangesResult => ({ kind: "error", message: messageOf(error) }));
    if (request !== latestRequest.current) {
      return;
    }
    setLoaded({ result: next, target });
    setLoading(false);
  }, [rpc, threadId, target]);
  useEffect(() => {
    void load();
    return () => {
      latestRequest.current += 1;
    };
  }, [load]);
  return {
    generation,
    loadedTarget: loaded?.target ?? null,
    loading,
    refresh: () => {
      load();
    },
    result: loaded?.result ?? null,
  };
};
