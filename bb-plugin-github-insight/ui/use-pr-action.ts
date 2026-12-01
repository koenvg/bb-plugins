import { useCallback, useSyncExternalStore } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { PrAction, RunPrActionRequest, rpcContract } from "../contract";
import { prOperations } from "./pr-operations";
import type { PrOperationState } from "./pr-operations";

const IDLE: PrOperationState = { kind: "idle" };

export const usePrAction = function usePrAction(threadId: string, headOid?: string) {
  const rpc = useRpc<typeof rpcContract>();
  const subscribe = useCallback(
    (notify: () => void) => prOperations.subscribe(threadId, notify),
    [threadId],
  );
  const snapshot = useCallback(() => prOperations.snapshot(threadId), [threadId]);
  const state = useSyncExternalStore(subscribe, snapshot);
  const run = useCallback(
    (request: Omit<RunPrActionRequest, "threadId">) =>
      prOperations.run(threadId, request, () => rpc.call("runPrAction", { threadId, ...request })),
    [rpc, threadId],
  );
  const dismiss = useCallback(() => prOperations.dismiss(threadId), [threadId]);
  const shown =
    state.kind === "error" && headOid !== undefined && state.headOid !== headOid ? IDLE : state;
  return { dismiss, run, state: shown };
};

export const usePrActionButton = function usePrActionButton(
  threadId: string,
  headOid: string,
  ownActions: ReadonlySet<PrAction>,
) {
  const { state, run } = usePrAction(threadId, headOid);
  return {
    busy: state.kind === "running",
    ownError: state.kind === "error" && ownActions.has(state.action) ? state.message : null,
    ownRunning: state.kind === "running" && ownActions.has(state.action) ? state.action : null,
    run,
  };
};
