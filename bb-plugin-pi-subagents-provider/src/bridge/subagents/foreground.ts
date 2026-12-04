import { describeObservedActivity } from "../../observed-activity.js";
import { z } from "zod";
import { boundedValue } from "../../subagents-contract.js";
import type { ViewRow } from "../../subagents-contract.js";
import type { ViewOwner } from "./view-store.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const executionState = function executionState(
  row: Record<string, unknown>,
  progress: Record<string, unknown>,
  final: boolean,
): ViewRow["state"] {
  if (row.detached === true || progress.status === "detached") {
    return "detached";
  }
  if (row.interrupted === true) {
    return "unknown";
  }
  if (row.stopped === true || row.timedOut === true) {
    return "stopped";
  }
  if (
    progress.status === "failed" ||
    (final && (row.error || (typeof row.exitCode === "number" && row.exitCode !== 0)))
  ) {
    return "failed";
  }
  if (progress.status === "completed" || (final && row.exitCode === 0)) {
    return "complete";
  }
  if (final) {
    return "unknown";
  }
  return progress.status === "pending" ? "queued" : "running";
};
const identity = z.object({
  mode: z.string(),
  results: z
    .array(
      z.object({ agent: z.string().max(160), index: z.number().int().nonnegative() }).passthrough(),
    )
    .max(64),
  runId: z.string().regex(/^[A-Za-z0-9_.:/-]{1,160}$/u),
});
const readAssistantModel = function readAssistantModel(m: Record<string, unknown>, now: number) {
  if (
    m.role === "assistant" &&
    typeof m.provider === "string" &&
    m.provider.length &&
    m.provider.length <= 160 &&
    typeof m.model === "string" &&
    m.model.length &&
    m.model.length <= 256
  ) {
    return { capturedAt: now, model: m.model, provider: m.provider };
  }
};

const readName = (value: unknown) => text(value, 160) || undefined;

const readCapturedMessages = function readCapturedMessages(raw: unknown, now: number) {
  const messages: NonNullable<ViewRow["capture"]>["messages"] = [];
  let resolvedModel: NonNullable<ViewRow["capture"]>["resolvedModel"];
  const rawMessages = Array.isArray(raw) ? raw : [];
  for (const message of rawMessages) {
    const m = record(message);
    resolvedModel = readAssistantModel(m, now) ?? resolvedModel;
    const role = text(m.role, 80) ?? "unknown";
    let parts: readonly unknown[] = [];
    if (typeof m.content === "string") {
      parts = [{ text: m.content, type: "text" }];
    } else if (Array.isArray(m.content)) {
      parts = m.content;
    }
    for (const part of parts) {
      const p = record(part);
      if (p.type === "toolCall") {
        const input = p.arguments === undefined ? "" : JSON.stringify(p.arguments);
        messages.push({
          kind: "toolCall",
          name: readName(p.name),
          role,
          text: input.slice(0, 1000),
          textTruncated: input.length > 1000,
        });
      } else if (p.type === "text" && typeof p.text === "string" && p.text.length) {
        messages.push({
          kind: m.role === "toolResult" ? "toolResult" : "text",
          role,
          text: p.text.slice(0, 1000),
          textTruncated: p.text.length > 1000 || p.textTruncated === true,
          ...(m.role === "toolResult"
            ? {
                name: readName(m.toolName),
                ...(typeof m.isError === "boolean" ? { isError: m.isError } : {}),
              }
            : {}),
        });
      }
    }
  }
  return { messages, resolvedModel };
};

export const foregroundRows = function foregroundRows(
  owner: ViewOwner,
  details: unknown,
  final: boolean,
  now: number,
): ViewRow[] {
  if (!boundedValue(details, 128 * 1024)) {
    return [];
  }
  const parsed = identity.safeParse(details);
  if (
    !parsed.success ||
    parsed.data.mode === "management" ||
    record(details).background === true ||
    record(details).asyncId !== undefined
  ) {
    return [];
  }
  const d = parsed.data;
  if (new Set(d.results.map((r) => r.index)).size !== d.results.length) {
    return [];
  }
  return d.results.map((r) => {
    const summary = record(r.progressSummary);
    const rootProgress = Array.isArray(record(details).progress)
      ? (record(details).progress as unknown[])
      : [];
    const ownProgress = r.progress ?? rootProgress.find((p) => record(p).index === r.index);
    const progress = ownProgress ? record(ownProgress) : summary;
    const state = executionState(r, progress, final);
    const { messages, resolvedModel } = readCapturedMessages(r.messages, now);
    const output = text(r.finalOutput, 8000);
    const task = text(r.task, 2000);
    const recent = Array.isArray(progress.recentOutput)
      ? (progress.recentOutput.filter((x) => typeof x === "string") as string[])
      : [];
    const usedRecent = !messages.length;
    if (usedRecent) {
      for (const value of recent.slice(-10)) {
        messages.push({
          kind: "text",
          role: "assistant",
          text: value.slice(0, 1000),
          textTruncated: value.length > 1000,
        });
      }
    }
    return {
      activity: describeObservedActivity({
        activityState: text(progress.activityState ?? summary.activityState, 160),
        currentTool: text(progress.currentTool ?? summary.currentTool, 160),
      }),
      capture: {
        capturedAt: now,
        finalOutput: output,
        messages: messages.slice(-20),
        resolvedModel,
        status: "captured",
        task,
        truncated: {
          finalOutput: typeof r.finalOutput === "string" && r.finalOutput.length > 8000,
          messages: usedRecent
            ? Math.max(0, recent.length - 10)
            : Math.max(0, messages.length - 20),
          task: typeof r.task === "string" && r.task.length > 2000,
        },
      },
      durationMs: count(progress.durationMs) ?? count(summary.durationMs),
      generation: owner.generation,
      id: JSON.stringify([owner.sessionId, "foreground", d.runId, r.index]),
      incomplete: state === "unknown" || state === "detached",
      index: r.index,
      kind: "subagent",
      label: r.agent,
      observedAt: now,
      runId: d.runId,
      sessionId: owner.sessionId,
      source: "foreground",
      state,
    };
  });
};
