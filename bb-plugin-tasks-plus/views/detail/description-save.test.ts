import { describe, expect, it } from "vitest";
import { createDescriptionSaver } from "./description-save.js";
import type { DescriptionSaveOutcome } from "./description-save.js";

const manualTimer = function manualTimer() {
  let queued: (() => void) | undefined;
  return {
    fire() {
      const run = queued;
      queued = undefined;
      run?.();
    },
    schedule(run: () => void) {
      queued = run;
      return () => {
        if (queued === run) {
          queued = undefined;
        }
      };
    },
  };
};

const setup = function setup(
  save: (taskId: string, markdown: string) => Promise<DescriptionSaveOutcome>,
) {
  const timer = manualTimer();
  const errors: string[] = [];
  const saver = createDescriptionSaver({
    delayMs: 800,
    onError: (message) => errors.push(message),
    save,
    schedule: timer.schedule,
  });
  return { errors, saver, timer };
};

const flushMicrotasks = () =>
  (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      setTimeout(() => {
        resolve(undefined);
      }, 0);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();

describe("createDescriptionSaver", () => {
  it("flush waits for confirmation and retains a server-rejected draft for retry", async () => {
    let confirm!: (outcome: DescriptionSaveOutcome) => void;
    const { saver } = setup(() =>
      (() => {
        const { promise, resolve } = Promise.withResolvers<DescriptionSaveOutcome>();
        confirm = resolve;
        return promise;
      })(),
    );
    saver.onChange("task-1", "latest draft");
    const pending = saver.flush("task-1");
    expect(pending).toBeInstanceOf(Promise);
    confirm({ errorMessage: "Rejected", ok: false });
    expect(await pending).toEqual({ errorMessage: "Rejected", ok: false });
    expect(saver.hasPending()).toBe(true);
    const retry = saver.flush("task-1");
    confirm({ ok: true });
    expect(await retry).toEqual({ ok: true });
    expect(saver.hasPending()).toBe(false);
  });
  it("clears the pending draft only after the server confirms the save", async () => {
    const calls: string[] = [];
    const { timer, errors, saver } = setup((_taskId, markdown) =>
      Promise.try(() => {
        calls.push(markdown);
        return { ok: true };
      }),
    );

    saver.onChange("task-1", "draft v1");
    expect(saver.hasPending()).toBe(true);
    timer.fire();
    await flushMicrotasks();
    expect(calls).toEqual(["draft v1"]);
    expect(saver.hasPending()).toBe(false);
    expect(errors).toEqual([]);
    saver.flush("task-1");
    await flushMicrotasks();
    expect(calls).toEqual(["draft v1"]);
  });

  it("keeps the draft after a transport failure so the unmount flush retries", async () => {
    const calls: string[] = [];
    let fail = true;
    const { timer, errors, saver } = setup((_taskId, markdown) =>
      Promise.try(() => {
        calls.push(markdown);
        if (fail) {
          throw new Error("network down");
        }
        return { ok: true };
      }),
    );

    saver.onChange("task-1", "draft v1");
    timer.fire();
    await flushMicrotasks();
    expect(errors).toEqual(["network down"]);
    expect(saver.hasPending()).toBe(true);

    fail = false;
    saver.flush("task-1");
    await flushMicrotasks();
    expect(calls).toEqual(["draft v1", "draft v1"]);
    expect(saver.hasPending()).toBe(false);
  });

  it("does not clear a newer draft typed while a save is in flight", async () => {
    const calls: string[] = [];
    let release: (() => void) | undefined;
    const { timer, saver } = setup(async (_taskId, markdown) => {
      calls.push(markdown);
      await (() => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        release = () => {
          resolve(undefined);
        };
        return promise;
      })();
      return { ok: true };
    });

    saver.onChange("task-1", "draft v1");
    timer.fire();
    await flushMicrotasks();
    saver.onChange("task-1", "draft v2");
    release?.();
    await flushMicrotasks();
    expect(saver.hasPending()).toBe(true);
    timer.fire();
    release?.();
    await flushMicrotasks();
    expect(calls).toEqual(["draft v1", "draft v2"]);
  });

  it("only flushes drafts belonging to the flushed task", async () => {
    const calls: [string, string][] = [];
    const { saver } = setup((taskId, markdown) =>
      Promise.try(() => {
        calls.push([taskId, markdown]);
        return { ok: true };
      }),
    );
    saver.onChange("task-2", "other task draft");
    saver.flush("task-1");
    await flushMicrotasks();
    expect(calls).toEqual([]);
    expect(saver.hasPending()).toBe(true);
  });
});
