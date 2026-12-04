import { createTaskEditSession } from "./edit-session.js";
import type { TaskEditSession } from "./edit-session.js";

export interface DescriptionSaveOutcome {
  ok: boolean;
  errorMessage?: string;
}
interface DescriptionSaverOptions {
  save: (taskId: string, markdown: string) => Promise<DescriptionSaveOutcome>;
  onError: (message: string) => void;
  delayMs: number;
  schedule?: (run: () => void, delayMs: number) => () => void;
}
export interface DescriptionSaver {
  onChange: (taskId: string, markdown: string) => void;
  flush: (taskId: string) => Promise<DescriptionSaveOutcome>;
  hasPending: () => boolean;
}

/** Description-only adapter. Detail uses the same queue for all autosaved fields. */
export const createDescriptionSaver = function createDescriptionSaver(
  options: DescriptionSaverOptions,
): DescriptionSaver {
  const sessions = new Map<string, TaskEditSession>();
  return {
    flush: (taskId) => sessions.get(taskId)?.flush() ?? Promise.resolve({ ok: true }),
    hasPending: () => [...sessions.values()].some((session) => session.getSnapshot().pending),
    onChange(taskId, markdown) {
      let session = sessions.get(taskId);
      if (!session) {
        session = createTaskEditSession(taskId, {
          ...options,
          save: async (id, patch) => {
            if (patch.description === undefined) {
              throw new Error("Missing description to save");
            }
            const result = await options.save(id, patch.description);
            return result.ok
              ? { ok: true }
              : {
                  errorMessage: result.errorMessage ?? "Could not save description.",
                  ok: false,
                };
          },
        });
        sessions.set(taskId, session);
      }
      session.stage({ description: markdown }, options.delayMs);
    },
  };
};
