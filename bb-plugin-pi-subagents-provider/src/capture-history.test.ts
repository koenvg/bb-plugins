import { expect, it } from "vitest";
import { retainCapture } from "./capture-history.js";
import type { Capture } from "./subagents-contract.js";

const older: Capture = {
  capturedAt: 1,
  finalOutput: "answer",
  messages: [{ kind: "text", role: "assistant", text: "accepted" }],
  status: "captured",
  task: "task",
  truncated: { finalOutput: true, messages: 3, task: true },
};

it("retains accepted content and capture time through failure without mutating either input", () => {
  const newer: Capture = { capturedAt: 2, reason: "No reply", status: "timeout" };
  const oldCopy = structuredClone(older);
  const newCopy = structuredClone(newer);
  expect(retainCapture(newer, older)).toMatchObject({
    ...older,
    attemptedAt: 2,
    capturedAt: 1,
    reason: "No reply",
    status: "timeout",
  });
  expect(older).toEqual(oldCopy);
  expect(newer).toEqual(newCopy);
});

it("treats explicit budget omissions as authoritative while preserving the legacy empty-array fallback", () => {
  const omitted: Capture = {
    capturedAt: 2,
    finalOutput: "",
    messages: [],
    status: "captured",
    task: "",
    truncated: { finalOutput: true, messages: 1, task: true },
  };
  expect(retainCapture(omitted, older)).toEqual(omitted);
  expect(retainCapture(omitted, retainCapture(omitted, older))).toEqual(omitted);
  const absent: Capture = {
    capturedAt: 2,
    messages: [],
    status: "captured",
    truncated: { finalOutput: false, messages: 0, task: false },
  };
  expect(retainCapture(absent, older)).toMatchObject({
    capturedAt: 2,
    finalOutput: "answer",
    messages: older.messages,
    task: "task",
    truncated: older.truncated,
  });
});
