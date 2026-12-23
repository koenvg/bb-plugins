import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";

import { createStore } from "../api";
import { registerMentions } from ".";
import {
  createAgentContextFixture,
  measureContext,
  mentionWrapper,
  wordCount,
} from "../agent-context-test-support";

const setup = function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
  const store = createStore(bb);
  registerMentions(bb, store);
  const [provider] = harness.registrations.mentionProviders;
  if (!provider) {
    throw new Error("task mention provider was not registered");
  }
  return { bb, harness, provider, store };
};

describe("@task mention provider", () => {
  it("searches partial keys and title words, ranks the composer's linked project first, and caps results", async () => {
    const { bb, harness, provider, store } = setup();
    try {
      const linked = store.tasks.createProject({
        color: "blue",
        linkedBbProjectId: "proj_linked",
        name: "Linked project",
        prefix: "TSK",
      });
      const other = store.tasks.createProject({
        color: "red",
        name: "Other project",
        prefix: "OPS",
      });
      const linkedTask = store.tasks.createTask({
        projectId: linked.id,
        status: "in_progress",
        title: "Ship keyboard navigation",
      });
      const otherTask = store.tasks.createTask({
        projectId: other.id,
        status: "todo",
        title: "Ship keyboard shortcuts",
      });
      bb.storage
        .database()
        .prepare<[string, string]>("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .run("2026-07-15T18:00:00.000Z", linkedTask.id);
      bb.storage
        .database()
        .prepare<[string, string]>("UPDATE tasks SET updated_at = ? WHERE id = ?")
        .run("2026-07-15T19:00:00.000Z", otherTask.id);

      expect(
        await provider.search({
          experimental_signal: new AbortController().signal,
          projectId: null,
          query: "tsk-1",
          threadId: null,
          trigger: "@",
        }),
      ).toEqual([
        expect.objectContaining({
          id: linkedTask.id,
          subtitle: "Linked project · In Progress",
          title: "TSK-1 · Ship keyboard navigation",
        }),
      ]);
      expect(
        await provider.search({
          experimental_signal: new AbortController().signal,
          projectId: null,
          query: "1",
          threadId: null,
          trigger: "@",
        }),
      ).toHaveLength(2);

      const recentTitleMatches = await provider.search({
        experimental_signal: new AbortController().signal,
        projectId: null,
        query: "keyboard",
        threadId: null,
        trigger: "@",
      });
      expect(recentTitleMatches.map((item) => item.id)).toEqual([otherTask.id, linkedTask.id]);

      const linkedTitleMatches = await provider.search({
        experimental_signal: new AbortController().signal,
        projectId: "proj_linked",
        query: "keyboard",
        threadId: "thr_composer",
        trigger: "@",
      });
      expect(linkedTitleMatches.map((item) => item.id)).toEqual([linkedTask.id, otherTask.id]);

      for (let index = 0; index < 12; index += 1) {
        store.tasks.createTask({
          projectId: other.id,
          title: `Recent task ${index}`,
        });
      }
      expect(
        await provider.search({
          experimental_signal: new AbortController().signal,
          projectId: null,
          query: "",
          threadId: null,
          trigger: "@",
        }),
      ).toHaveLength(10);
    } finally {
      await harness.dispose();
    }
  });

  it("resolves neutral context without fetching history or assigning task work", async () => {
    const fixture = createAgentContextFixture();
    const { harness, provider, store, task } = fixture;
    const reads = [
      vi.spyOn(store.tasks, "getProject"),
      vi.spyOn(store.tasks, "listLabelsForTask"),
      vi.spyOn(store.tasks, "listSubtasks"),
      vi.spyOn(store.tasks, "listTaskThreads"),
    ];
    try {
      const { context } = await provider.resolve(task.id);
      const wrapper = mentionWrapper(context, fixture);
      measureContext("mention", context, wrapper);
      expect(context).toContain(`# ${task.key} · ${task.title}`);
      expect(context).toContain(task.description);
      expect
        .soft(context.includes(`bb tasks show ${task.key} --json`), "current detail pointer")
        .toBe(true);
      expect.soft(wordCount(wrapper), "authored wrapper budget").toBeLessThanOrEqual(60);
      for (const excluded of [
        "Task details",
        "Sub-tasks",
        "Attachments",
        "Last 5 comments",
        "Attached threads",
        "Action contract",
        "Subtask sentinel",
        "Label sentinel",
        "task-sentinel.md",
        "retained-sentinel.md",
        "Comment sentinel",
        "thr_prior_sentinel",
        "bb tasks attach",
        "bb tasks comment",
        "bb tasks update",
      ]) {
        expect.soft(context.includes(excluded), `no ${excluded} context`).toBe(false);
      }
      for (const read of reads) {
        expect.soft(read).not.toHaveBeenCalled();
      }
    } finally {
      for (const read of reads) {
        read.mockRestore();
      }
      await harness.dispose();
    }
  });

  it("rejects an unknown task id", async () => {
    const { harness, provider } = setup();
    try {
      expect(() => provider.resolve("missing-task-id")).toThrow("Task not found: missing-task-id");
    } finally {
      await harness.dispose();
    }
  });
});
