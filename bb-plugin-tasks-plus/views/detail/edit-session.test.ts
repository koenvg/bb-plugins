import { fail as missingValue } from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createTaskEditSession } from "./edit-session.js";
import type { SaveOutcome, TaskEditPatch } from "./edit-session.js";
import { createSafeTaskTransition } from "./safe-transition.js";

const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

describe("task edits and safe transitions", () => {
  it("never exposes the old saved title when retiring a draft with a server confirmation", async () => {
    const reply = deferred<SaveOutcome<{ title: string }>>();
    const edit = createTaskEditSession("A", { save: () => reply.promise });
    const titles: string[] = [];
    edit.subscribe(() => {
      const { draft, confirmation } = edit.getSnapshot();
      titles.push(draft.title ?? confirmation?.title ?? "Old saved title");
    });
    edit.stage({ title: "Draft title" });
    const saving = edit.flush();
    reply.resolve({ confirmation: { title: "Server title" }, ok: true });
    expect(await saving).toEqual({ ok: true });
    expect(titles).not.toContain("Old saved title");
    expect(titles.at(-1)).toBe("Server title");
    expect(edit.getSnapshot().draft).toEqual({});
  });
  it("serializes every field and commits only the latest destination after newer edits save", async () => {
    const attempts: {
      taskId: string;
      patch: TaskEditPatch;
      reply: ReturnType<typeof deferred<SaveOutcome>>;
    }[] = [];
    const edit = createTaskEditSession("A", {
      save: (taskId, patch) => {
        const reply = deferred<SaveOutcome>();
        attempts.push({ patch, reply, taskId });
        return reply.promise;
      },
    });
    const transition = createSafeTaskTransition();
    transition.register(edit);
    const committed: string[] = [];
    edit.stage({ description: "first" }, 800);
    const switching = transition.request(() => committed.push("B"));
    edit.stage({ description: "second", priority: "high", title: "latest title" }, 800);
    const latest = transition.request(() => committed.push("C"));
    expect(attempts).toHaveLength(1);
    expect(committed).toEqual([]);
    (attempts[0] ?? missingValue("Expected attempts[0]")).reply.resolve({ ok: true });
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1]).toMatchObject({
      patch: {
        description: "second",
        priority: "high",
        title: "latest title",
      },
      taskId: "A",
    });
    expect(committed).toEqual([]);
    (attempts[1] ?? missingValue("Expected attempts[1]")).reply.resolve({ ok: true });
    expect(await switching).toBe(true);
    expect(await latest).toBe(true);
    expect(committed).toEqual(["C"]);
  });

  it("retains the latest rejected draft and destination until an explicit retry", async () => {
    const reply = deferred<SaveOutcome>();
    const save = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValue({ ok: true });
    const edit = createTaskEditSession("A", { save });
    const transition = createSafeTaskTransition();
    transition.register(edit);
    const commit = vi.fn();
    edit.stage({ title: "old" });
    const result = transition.request(commit);
    edit.stage({ title: "new" }, 800);
    reply.resolve({ errorMessage: "Rejected", ok: false });
    expect(await result).toBe(false);
    expect(edit.getSnapshot()).toMatchObject({
      draft: { title: "new" },
      error: "Rejected",
      pending: true,
    });
    expect(commit).not.toHaveBeenCalled();
    expect(await transition.retry()).toBe(true);
    expect(save).toHaveBeenLastCalledWith("A", { title: "new" });
    expect(commit).toHaveBeenCalledOnce();
  });

  it("commits clean navigation synchronously without a confirmation and cancels pending navigation on disposal", async () => {
    const transition = createSafeTaskTransition();
    const commit = vi.fn();
    void transition.request(commit);
    expect(commit).toHaveBeenCalledOnce();
    const reply = deferred<SaveOutcome>();
    const edit = createTaskEditSession("A", { save: () => reply.promise });
    transition.register(edit);
    edit.stage({ description: "draft" });
    const pending = transition.request(commit);
    transition.cancel();
    reply.resolve({ ok: true });
    expect(await pending).toBe(false);
    expect(commit).toHaveBeenCalledOnce();
  });
});
