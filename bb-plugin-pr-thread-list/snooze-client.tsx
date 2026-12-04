import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { experimental_useSidebarThreads } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { activeSnoozes, canSnoozeSubtree } from "./snooze-model";
import type { SnoozeControls } from "./snooze-model";
import { useSnoozes } from "./use-snoozes";
import { useNow } from "./use-now";

export interface SnoozeSnapshot {
  threads: readonly PluginSidebarThread[];
  threadsReady: boolean;
  snoozes: Readonly<Record<string, number>>;
  groups: Readonly<Record<string, string>>;
  snoozesReady: boolean;
  controls: SnoozeControls | null;
}

const STOPPED: SnoozeSnapshot = {
  controls: null,
  groups: {},
  snoozes: {},
  snoozesReady: false,
  threads: [],
  threadsReady: false,
};
const NO_CONTROLS: SnoozeControls = {
  canSnooze: () => false,
  snooze: () => Promise.resolve(),
  snoozed: new Map(),
  wake: () => Promise.resolve(),
};

/** One store per frontend registration, shared by the overlay, list, and commands. */
export const createSnoozeClient = function createSnoozeClient() {
  let snapshot = STOPPED;
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (next: SnoozeSnapshot) => {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const active = (id: string) =>
    activeSnoozes(snapshot.threads, snapshot.snoozes, Date.now(), snapshot.groups).has(id);

  return {
    getSnapshot: () => snapshot,
    start() {
      generation += 1;
      const token = generation;
      let currentControls: SnoozeControls | null = null;
      const ready = () => token === generation && snapshot.threadsReady && snapshot.snoozesReady;
      const eligible = (id: string) =>
        ready() && canSnoozeSubtree(snapshot.threads, id) && !active(id);
      publish(STOPPED);
      return {
        stop() {
          if (token === generation) {
            generation += 1;
            publish(STOPPED);
          }
        },
        update(next: SnoozeSnapshot) {
          if (token !== generation) {
            return;
          }
          currentControls = next.controls;
          publish({
            ...next,
            controls: currentControls && {
              canSnooze: eligible,
              snooze: (id, at) =>
                Promise.try(() => {
                  if (eligible(id)) {
                    return currentControls?.snooze(id, at);
                  }
                }),
              snoozed: currentControls.snoozed,
              wake: (id) =>
                Promise.try(() => {
                  if (ready() && active(id)) {
                    return currentControls?.wake(id);
                  }
                }),
            },
          });
        },
      };
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
export type SnoozeClient = ReturnType<typeof createSnoozeClient>;

export const useSnoozeControls = function useSnoozeControls(client: SnoozeClient): SnoozeControls {
  return useSyncExternalStore(client.subscribe, client.getSnapshot).controls ?? NO_CONTROLS;
};

export const SnoozeOwner = ({ client }: { client: SnoozeClient }) => {
  const {
    threads,
    status,
    experimental_archived: archived,
  } = experimental_useSidebarThreads({ experimental_lifecycles: ["active", "archived"] });
  const threadsReady =
    status === "ready" &&
    archived?.status === "ready" &&
    !archived.hasNextPage &&
    !archived.isFetchingNextPage &&
    !archived.isFetchNextPageError;
  useEffect(() => {
    if (
      status === "ready" &&
      archived?.status === "ready" &&
      archived.hasNextPage &&
      !archived.isFetchingNextPage &&
      !archived.isFetchNextPageError
    ) {
      void archived.fetchNextPage().catch(() => {
        // Archive pagination errors surface via archived.isFetchNextPageError.
      });
    }
  }, [archived, status]);
  const snoozes = useSnoozes(threads, useNow(), status === "ready");
  const owner = useRef<ReturnType<SnoozeClient["start"]> | null>(null);
  useLayoutEffect(() => {
    const lease = client.start();
    owner.current = lease;
    return () => {
      lease.stop();
      owner.current = null;
    };
  }, [client]);
  useLayoutEffect(() => {
    owner.current?.update({
      controls: snoozes,
      groups: snoozes.groups,
      snoozes: snoozes.values,
      snoozesReady: snoozes.ready,
      threads,
      threadsReady,
    });
  }, [threads, threadsReady, snoozes]);
  return null;
};
