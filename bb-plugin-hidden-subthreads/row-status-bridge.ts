import type {
  PluginComposerThreadRowStatus,
  PluginContentScriptContext,
} from "@get-bb/plugin-sdk/app";

export type ThreadRowStatusSetter = NonNullable<
  PluginContentScriptContext["experimental_setThreadRowStatus"]
>;

export interface RowStatusBridge {
  attachSetter: (setter: ThreadRowStatusSetter) => () => void;
  update: (nextDesired: ReadonlyMap<string, PluginComposerThreadRowStatus>) => void;
}

const rowStatusEqual = (
  left: PluginComposerThreadRowStatus | undefined,
  right: PluginComposerThreadRowStatus,
): boolean =>
  left !== undefined &&
  left.icon === right.icon &&
  left.label === right.label &&
  left.tone === right.tone;

export const createRowStatusBridge = (): RowStatusBridge => {
  let activeSetter: ThreadRowStatusSetter | undefined;
  let desired: ReadonlyMap<string, PluginComposerThreadRowStatus> = new Map();
  const applied = new Map<string, PluginComposerThreadRowStatus>();

  const clearAppliedOn = (setter: ThreadRowStatusSetter): void => {
    for (const threadId of applied.keys()) {
      setter(threadId, null);
    }
    applied.clear();
  };

  const sync = (): void => {
    if (!activeSetter) {
      return;
    }

    for (const threadId of applied.keys()) {
      if (!desired.has(threadId)) {
        activeSetter(threadId, null);
        applied.delete(threadId);
      }
    }

    for (const [threadId, status] of desired) {
      if (!rowStatusEqual(applied.get(threadId), status)) {
        activeSetter(threadId, status);
        applied.set(threadId, status);
      }
    }
  };

  return {
    attachSetter(setter) {
      if (activeSetter && activeSetter !== setter) {
        clearAppliedOn(activeSetter);
      }
      activeSetter = setter;
      sync();

      let disposed = false;
      return () => {
        if (disposed) {
          return;
        }
        disposed = true;
        if (activeSetter === setter) {
          clearAppliedOn(setter);
          activeSetter = undefined;
        }
      };
    },

    update(nextDesired) {
      desired = new Map(nextDesired);
      sync();
    },
  };
};
