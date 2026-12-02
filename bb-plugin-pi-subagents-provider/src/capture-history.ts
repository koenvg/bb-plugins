import type { Capture } from "./subagents-contract.js";

const retainedTruncation = function retainedTruncation(
  newer: Capture,
  older: Capture,
  hasMessages: boolean,
) {
  if (!newer.truncated && !older.truncated) {
    return {};
  }
  const taskSource = newer.task === undefined ? older : newer;
  const outputSource = newer.finalOutput === undefined ? older : newer;
  const messagesSource = hasMessages ? newer : older;
  return {
    truncated: {
      finalOutput: outputSource.truncated?.finalOutput ?? false,
      messages: messagesSource.truncated?.messages ?? 0,
      task: taskSource.truncated?.task ?? false,
    },
  };
};

/** Retain accepted detail and its limits when a newer observation lacks those fields. */
export const retainCapture = function retainCapture(
  newer: Capture | undefined,
  older: Capture | undefined,
): Capture | undefined {
  if (!newer) {
    return older;
  }
  if (!older) {
    return newer;
  }
  const hasMessages =
    !!newer.messages?.length ||
    (newer.messages !== undefined && (newer.truncated?.messages ?? 0) > 0);
  return {
    ...older,
    ...newer,
    finalOutput: newer.finalOutput ?? older.finalOutput,
    messages: hasMessages ? newer.messages : older.messages,
    resolvedModel: newer.resolvedModel ?? older.resolvedModel,
    task: newer.task ?? older.task,
    ...retainedTruncation(newer, older, hasMessages),
    ...(newer.status === "captured"
      ? {}
      : {
          attemptedAt: newer.attemptedAt ?? newer.capturedAt,
          capturedAt: older.capturedAt,
        }),
  };
};
