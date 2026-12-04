import { useSyncExternalStore } from "react";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import type { DiffTarget } from "../core/changes";

interface ChangesDestination {
  target: DiffTarget;
  path?: string;
}

const destinations = new Map<string, ChangesDestination>();
const listeners = new Set<() => void>();

export const openChanges = (
  panel: ExperimentalPanelController,
  threadId: string,
  target: DiffTarget,
  path?: string,
): void => {
  if (
    !panel.openTab({ tab: { availability: "action", context: { kind: "thread" }, id: "changes" } })
  ) {
    return;
  }
  destinations.set(threadId, { path, target });
  for (const notify of listeners) {
    notify();
  }
};

const subscribe = (notify: () => void): (() => void) => {
  listeners.add(notify);
  return () => listeners.delete(notify);
};

export const useChangesDestination = (threadId: string): ChangesDestination | undefined =>
  useSyncExternalStore(subscribe, () => destinations.get(threadId));

export const clearChangesDestination = (
  threadId: string,
  destination: ChangesDestination,
): void => {
  if (destinations.get(threadId) !== destination) {
    return;
  }
  destinations.delete(threadId);
  for (const notify of listeners) {
    notify();
  }
};
