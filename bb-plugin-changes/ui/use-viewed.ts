import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import { messageOf } from "../core/changes";
import type { DiffTarget } from "../core/changes";
import { patchIdentity } from "../core/patch-identity";
import { canMark, viewedSummary } from "../core/viewed-files";
import { EMPTY_ENTRY, viewedFiles, viewedKey } from "../core/viewed-store";
import type { LoadedChanges, Patches } from "./use-patches";

export interface FileViewedState {
  viewed: boolean;
  collapsed: boolean;
  canToggleViewed: boolean;
  toggleViewed: () => void;
  toggleCollapsed: () => void;
}

export interface Viewed {
  counts: { viewed: number; markable: number } | null;
  error: string | null;
  of: (path: string) => FileViewedState;
}

export const useViewed = function useViewed(
  threadId: string,
  loadedTarget: DiffTarget | null,
  changes: LoadedChanges | null,
  patches: Patches,
): Viewed {
  const rpc = useRpc<typeof rpcContract>();
  const target = changes === null ? null : loadedTarget;
  const key = target === null ? null : viewedKey(threadId, target);
  const read = useCallback(() => (key === null ? EMPTY_ENTRY : viewedFiles.get(key)), [key]);
  const entry = useSyncExternalStore(viewedFiles.subscribe, read);
  const { marks } = entry;

  useEffect(() => {
    if (key === null || target === null || marks !== null) {
      return;
    }
    const request = rpc.call("getViewed", { target, threadId });
    const loaded = (async () => {
      try {
        return await request;
      } catch (error) {
        return { kind: "error" as const, message: messageOf(error) };
      }
    })();
    void loaded.then((result) => {
      if (result.kind === "ok") {
        return viewedFiles.loaded(key, result.marks);
      }
      return viewedFiles.failed(key, `Could not load viewed state: ${result.message}`);
    });
  }, [rpc, threadId, target, key, marks]);

  useEffect(() => {
    if (changes === null || marks === null) {
      return;
    }
    for (const file of changes.files) {
      if (marks[file.path] !== undefined && canMark(file)) {
        patches.load(file.path);
      }
    }
  }, [changes, marks, patches]);

  const summary = useMemo(
    () =>
      changes === null || marks === null
        ? null
        : viewedSummary(changes.files, marks, patches.currentPatch),
    [changes, marks, patches],
  );

  useEffect(() => {
    if (key === null || target === null || summary === null || summary.stale.length === 0) {
      return;
    }
    const remove = [...summary.stale];
    void viewedFiles.prune(key, remove, () =>
      rpc.call("updateViewed", { remove, set: {}, target, threadId }),
    );
  }, [rpc, threadId, target, key, summary]);

  const setViewed = function setViewed(path: string, viewed: boolean) {
    const patch = patches.currentPatch(path);
    if (key === null || target === null || marks === null || patch === null) {
      return;
    }
    const identity = viewed ? patchIdentity(patch) : null;
    void viewedFiles.setViewed(key, path, identity, () =>
      rpc.call("updateViewed", {
        remove: identity === null ? [path] : [],
        set: identity === null ? {} : { [path]: identity },
        target,
        threadId,
      }),
    );
  };

  return {
    counts: summary === null ? null : { markable: summary.markable, viewed: summary.viewed.size },
    error: entry.error,
    of(path) {
      const viewed = summary?.viewed.has(path) ?? false;
      const collapsed = entry.collapsed.get(path) ?? viewed;
      return {
        canToggleViewed: marks !== null && patches.currentPatch(path) !== null,
        collapsed,
        toggleCollapsed: () => {
          if (key !== null) {
            viewedFiles.setCollapsed(key, path, !collapsed);
          }
        },
        toggleViewed: () => setViewed(path, !viewed),
        viewed,
      };
    },
  };
};
