import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "./api";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";
import { registerMentions } from "./mentions";
import { displayName } from "./shared/display-name";

export const wordCount = function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/u).length : 0;
};

export const reportPolicy = function reportPolicy(prompt: string): string {
  return prompt.split("## Report-back contract\n\n")[1]?.split("\n\n## ")[0]?.trim() ?? "";
};

// These optional measurements use the same public fixtures as the regression tests.
export const measureContext = function measureContext(
  kind: string,
  context: string,
  authored: string,
): void {
  if (process.env.TASK_CONTEXT_MEASURE === "1") {
    console.info(
      JSON.stringify({ authoredWords: wordCount(authored), kind, totalWords: wordCount(context) }),
    );
  }
};

export const mentionWrapper = function mentionWrapper(
  context: string,
  fixture: ReturnType<typeof createAgentContextFixture>,
): string {
  const { task, project, subtask, label, thread, taskAttachment, retainedAttachment } = fixture;
  const values = [
    task.key,
    task.title,
    task.description,
    task.description.trim(),
    project.name,
    displayName(task.status),
    displayName(task.priority),
    task.dueDate ?? missingValue("Missing fixture value"),
    label.name,
    subtask.key,
    subtask.title,
    displayName(subtask.status),
    thread.threadId,
    thread.title,
    displayName(thread.liveStatus),
    ...[taskAttachment, retainedAttachment].flatMap((a) => [a.id, a.fileName]),
  ];
  // Remove long values first so short values cannot alter a description.
  let remainder = context;
  for (const value of values.toSorted((a, b) => b.length - a.length)) {
    remainder = remainder.replaceAll(value, "");
  }
  return remainder;
};

export const createAgentContextFixture = function createAgentContextFixture() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: () => Promise.try(() => makeThreadResponse({ id: "thr_context", status: "starting" })),
        spawn: () => Promise.resolve({ id: "thr_context" }),
      },
    },
  });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Tasks", version: "0.1.2" });
  registerDelegation(bb, store);
  registerMentions(bb, store);
  const [provider] = harness.registrations.mentionProviders;
  if (!provider) {
    throw new Error("task mention provider was not registered");
  }

  const project = store.tasks.createProject({
    color: "blue",
    linkedBbProjectId: "proj_context",
    name: "Context fixture",
    prefix: "CTX",
  });
  const description = `\n    Keep this scope restriction and [spec](https://example.test/spec).\n\n${"Complete user requirement. ".repeat(
    100,
  )}Do not deploy.\n`;
  const task = store.tasks.createTask({
    description,
    dueDate: "2026-10-20",
    priority: "urgent",
    projectId: project.id,
    status: "todo",
    title: "Assigned context",
  });
  const subtask = store.tasks.createTask({
    parentTaskId: task.id,
    projectId: project.id,
    status: "in_review",
    title: "Subtask sentinel",
  });
  const blocker = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Blocker sentinel",
  });
  store.tasks.addTaskDependency(blocker.id, task.id);
  const label = store.tasks.createLabel({
    color: "blue",
    name: "Label sentinel",
    projectId: project.id,
  });
  store.tasks.addTaskLabel(task.id, label.id);
  const taskAttachment = store.tasks.createAttachment({
    blobPath: "blobs/task-sentinel.md",
    fileName: "task-sentinel.md",
    isImage: false,
    mime: "text/markdown",
    sizeBytes: 0,
    taskId: task.id,
  });
  const retainedAttachment = store.tasks.createAttachment({
    blobPath: "blobs/retained-sentinel.md",
    fileName: "retained-sentinel.md",
    isImage: false,
    mime: "text/markdown",
    sizeBytes: 0,
    taskId: task.id,
  });
  const thread = store.tasks.upsertTaskThread({
    liveStatus: "idle",
    presetName: "Attached",
    taskId: task.id,
    threadId: "thr_prior_sentinel",
    title: "Prior thread sentinel",
  });
  const presetInstructions = `\n${"Preserve preset restriction. ".repeat(50)}No unrelated changes.\n`;
  const extraInstructions = `\n${"Preserve explicit restriction. ".repeat(50)}Run the relevant checks.\n`;
  const preset = store.tasks.createPreset({
    baseBranch: null,
    builtin: false,
    environmentKind: "project-default",
    instructions: presetInstructions,
    machineId: null,
    modelId: "claude-sonnet-5",
    name: "Fixture worker",
    permissionMode: "full",
    providerId: "claude-code",
    reasoningLevel: "high",
    serviceTier: "fast",
  });
  return {
    bb,
    blocker,
    extraInstructions,
    harness,
    label,
    preset,
    presetInstructions,
    project,
    provider,
    retainedAttachment,
    store,
    subtask,
    task,
    taskAttachment,
    thread,
  };
};
