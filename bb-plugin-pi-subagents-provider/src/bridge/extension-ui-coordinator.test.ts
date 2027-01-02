import { fail as missingValue } from "node:assert/strict";
import { PLUGIN_INTERACTION_MAX_TITLE_LENGTH } from "@get-bb/plugin-sdk/provider-bridge";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { afterEach, expect, it, vi } from "vitest";
import type {
  InteractionUiRequest,
  PiExtensionUiResponseFields,
} from "../extension-ui-contract.js";
import { createExtensionUiCoordinator } from "./extension-ui.js";

const forward = function forward(
  title: string,
  extra: {
    onSend?: (request: InteractionUiRequest) => void;
    request?: Record<string, unknown>;
    timeout?: number;
  } = {},
) {
  const sent: InteractionUiRequest[] = [];
  const responses: PiExtensionUiResponseFields[] = [];
  const cancelled: string[] = [];
  const warnings: { deltas: ThreadDelta[]; threadId: string }[] = [];
  const scope = {};
  const coordinator = createExtensionUiCoordinator({
    sendInteractionRequest: (request) => {
      extra.onSend?.(request);
      sent.push(request);
    },
    sendRequestCancelled: (requestId) => cancelled.push(requestId),
    sendThreadDeltas: (threadId, deltas) => warnings.push({ deltas, threadId }),
  });
  coordinator.handle({
    providerThreadId: "pi_ui",
    request: extra.request ?? {
      id: "ui-1",
      method: "select",
      options: ["Allow", "Deny"],
      title,
      ...(extra.timeout === undefined ? {} : { timeout: extra.timeout }),
    },
    respond: (_id, fields) => responses.push(fields),
    scope,
    threadId: "thr_ui",
  });
  return { cancelled, coordinator, responses, scope, sent, warnings };
};

afterEach(() => {
  vi.useRealTimers();
});

it.each([160, 161, 200, 201, 4096])(
  "forwards a %i-character title within core's limit and keeps the full title for the card (#4264)",
  (length) => {
    const title = "x".repeat(length);
    const { sent, responses } = forward(title);

    expect(responses).toEqual([]);
    expect(sent).toHaveLength(1);
    const { payload } = (sent[0] ?? missingValue("Expected sent[0]")).params;
    expect(payload.title.length).toBeLessThanOrEqual(PLUGIN_INTERACTION_MAX_TITLE_LENGTH);
    if (length <= PLUGIN_INTERACTION_MAX_TITLE_LENGTH) {
      expect(payload.title).toBe(title);
      expect(payload.data.fullTitle).toBeUndefined();
    } else {
      expect(payload.title).toBe(`${"x".repeat(159)}…`);
      expect(payload.data.fullTitle).toBe(title);
    }
  },
);

it("withdraws the card when Pi's dialog timeout elapses", () => {
  vi.useFakeTimers();
  const { cancelled, coordinator, sent, responses } = forward("Continue?", {
    timeout: 5000,
  });
  const interactionId = (sent[0] ?? missingValue("Expected sent[0]")).id;

  vi.advanceTimersByTime(4999);
  expect(cancelled).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(cancelled).toEqual([interactionId]);
  expect(responses).toEqual([]);
  expect(
    coordinator.handleRuntimeResponse({
      id: interactionId,
      result: { kind: "request_answer", value: "Allow" },
    }),
  ).toBe(false);
});

it("keeps an answered card from being withdrawn by its timeout", () => {
  vi.useFakeTimers();
  const { cancelled, coordinator, sent, responses } = forward("Continue?", {
    timeout: 5000,
  });
  const interactionId = (sent[0] ?? missingValue("Expected sent[0]")).id;

  expect(
    coordinator.handleRuntimeResponse({
      id: interactionId,
      result: { kind: "request_answer", value: "Allow" },
    }),
  ).toBe(true);
  vi.advanceTimersByTime(10_000);
  expect(cancelled).toEqual([]);
  expect(responses).toEqual([{ value: "Allow" }]);
});

it("withdraws the card when the Pi session closes", () => {
  const { cancelled, coordinator, scope, sent, responses } = forward("Continue?");
  const interactionId = (sent[0] ?? missingValue("Expected sent[0]")).id;

  coordinator.cancelPendingForScope(scope);

  expect(cancelled).toEqual([interactionId]);
  expect(responses).toEqual([{ cancelled: true }]);
});

it("emits a provider warning when a dialog cannot be shown or fails to forward", () => {
  const unshowable = forward("Pick", {
    request: { id: "ui-bad", method: "select", title: "Pick" },
  });
  expect(unshowable.sent).toEqual([]);
  expect(unshowable.responses).toEqual([{ cancelled: true }]);
  expect(unshowable.warnings).toMatchObject([
    {
      deltas: [
        {
          details: expect.stringContaining("select requests require a non-empty options list"),
          kind: "provider.warning",
          summary: "bb answered the agent without you",
        },
      ],
      threadId: "thr_ui",
    },
  ]);

  const failedSend = forward("Continue?", {
    onSend: () => {
      throw new Error("bridge disconnected");
    },
  });
  expect(failedSend.responses).toEqual([{ cancelled: true }]);
  expect(failedSend.warnings).toMatchObject([
    {
      deltas: [
        {
          details: expect.stringContaining("bridge disconnected"),
          kind: "provider.warning",
          summary: "bb answered the agent without you",
        },
      ],
      threadId: "thr_ui",
    },
  ]);
});

it("emits a provider warning for runtime error, unreadable resolution, and unmappable answers", () => {
  const runtimeError = forward("Continue?");
  const runtimeId = (runtimeError.sent[0] ?? missingValue("Expected sent[0]")).id;
  expect(
    runtimeError.coordinator.handleRuntimeResponse({
      error: { message: "runtime stopped waiting" },
      id: runtimeId,
    }),
  ).toBe(true);
  expect(runtimeError.responses).toEqual([{ cancelled: true }]);
  expect(runtimeError.warnings).toMatchObject([
    {
      deltas: [
        {
          details: expect.stringContaining("runtime stopped waiting"),
          kind: "provider.warning",
          summary: "bb answered the agent without you",
        },
      ],
      threadId: "thr_ui",
    },
  ]);

  const unreadable = forward("Continue?");
  const unreadableId = (unreadable.sent[0] ?? missingValue("Expected sent[0]")).id;
  expect(
    unreadable.coordinator.handleRuntimeResponse({
      id: unreadableId,
      result: { kind: "unexpected" },
    }),
  ).toBe(true);
  expect(unreadable.responses).toEqual([{ cancelled: true }]);
  expect(unreadable.warnings).toMatchObject([
    {
      deltas: [
        {
          kind: "provider.warning",
          summary: "bb answered the agent without you",
        },
      ],
      threadId: "thr_ui",
    },
  ]);

  const unmappable = forward("Continue?");
  const unmappableId = (unmappable.sent[0] ?? missingValue("Expected sent[0]")).id;
  expect(
    unmappable.coordinator.handleRuntimeResponse({
      id: unmappableId,
      result: { kind: "request_answer", value: "NotAnOption" },
    }),
  ).toBe(true);
  expect(unmappable.responses).toEqual([{ cancelled: true }]);
  expect(unmappable.warnings).toMatchObject([
    {
      deltas: [
        {
          details: expect.stringContaining("not one of the dialog's options"),
          kind: "provider.warning",
          summary: "bb answered the agent without you",
        },
      ],
      threadId: "thr_ui",
    },
  ]);
});

const notify = function notify(fields: Record<string, unknown>) {
  const sendThreadDeltas = vi.fn();
  const sendInteractionRequest = vi.fn();
  const respond = vi.fn();
  const coordinator = createExtensionUiCoordinator({
    sendInteractionRequest,
    sendRequestCancelled: vi.fn(),
    sendThreadDeltas,
  });
  const scope = {};
  coordinator.handle({
    providerThreadId: "pi_ui",
    request: {
      id: "ui-1",
      method: "notify",
      type: "extension_ui_request",
      ...fields,
    },
    respond,
    scope,
    threadId: "thr_ui",
  });
  coordinator.cancelPendingForScope(scope);
  expect(sendInteractionRequest).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
  return sendThreadDeltas;
};

it.each(["info", "warning", "error", undefined])(
  "publishes a notification without a turn or dialog (level: %s)",
  (notifyType) => {
    const message = "Index is stale.\nRun the refresh command.";
    const send = notify({ message, notifyType });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("thr_ui", [
      {
        category: "general",
        details: message,
        kind: "provider.warning",
        summary: `Pi ${notifyType ?? "info"}: Index is stale.`,
        vouchedTurn: false,
      },
    ]);
  },
);

it.each([{}, { message: "  " }, { message: 42 }, { message: "Bad level", notifyType: "other" }])(
  "ignores an invalid notification without replying: %j",
  (fields) => {
    expect(notify(fields)).not.toHaveBeenCalled();
  },
);
