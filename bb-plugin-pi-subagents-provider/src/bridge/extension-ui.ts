import {
  PLUGIN_INTERACTION_MAX_TITLE_LENGTH,
  experimental_unansweredInteractionWarning,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type {
  ThreadDelta,
  UnansweredInteractionCause,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import { z } from "zod";
import {
  PI_EXTENSION_UI_KIND,
  piExtensionUiPayloadDataSchema,
  piExtensionUiRequestSchema,
  piExtensionUiResolutionSchema,
  resolveExtensionUiResponseFields,
} from "../extension-ui-contract.js";
import type {
  InteractionUiRequest,
  PiExtensionUiRequest,
  PiExtensionUiResponseFields,
  RuntimeInteractionUiResponse,
} from "../extension-ui-contract.js";

const notificationSchema = z.object({
  message: z.string().regex(/\S/u),
  notifyType: z.enum(["info", "warning", "error"]).default("info"),
});

const IGNORED_METHODS = new Set(["setStatus", "setWidget", "setTitle", "set_editor_text"]);

interface PendingExtensionUiRequest {
  scope: object;
  threadId: string;
  request: PiExtensionUiRequest;
  expiry: ReturnType<typeof setTimeout> | null;
  respond: (requestId: string | number, fields: PiExtensionUiResponseFields) => void;
}

export interface ExtensionUiCoordinatorOptions {
  sendInteractionRequest: (request: InteractionUiRequest) => void;
  sendThreadDeltas: (threadId: string, deltas: ThreadDelta[]) => void;
  sendRequestCancelled: (interactionId: string) => void;
}

export interface HandleExtensionUiRequestArgs {
  scope: object;
  request: Record<string, unknown>;
  threadId: string;
  providerThreadId: string;
  respond: (requestId: string | number, fields: PiExtensionUiResponseFields) => void;
}

export interface ExtensionUiCoordinator {
  handle: (args: HandleExtensionUiRequestArgs) => void;
  handleRuntimeResponse: (response: RuntimeInteractionUiResponse) => boolean;
  cancelPendingForScope: (scope: object) => void;
}

const rawMethod = function rawMethod(request: Record<string, unknown>): unknown {
  return request.method;
};

const rawId = function rawId(request: Record<string, unknown>): string | number | null {
  const { id } = request;
  return typeof id === "string" || typeof id === "number" ? id : null;
};

const cardTitle = function cardTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length <= PLUGIN_INTERACTION_MAX_TITLE_LENGTH) {
    return trimmed;
  }
  let shortened = "";
  for (const codePoint of trimmed) {
    if (shortened.length + codePoint.length > PLUGIN_INTERACTION_MAX_TITLE_LENGTH - 1) {
      break;
    }
    shortened += codePoint;
  }
  return `${shortened.trimEnd()}…`;
};

const firstIssue = function firstIssue(error: z.ZodError): string {
  const [issue] = error.issues;
  if (issue === undefined) {
    return "the dialog request is invalid";
  }
  const path = issue.path.join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
};

export const createExtensionUiCoordinator = function createExtensionUiCoordinator(
  options: ExtensionUiCoordinatorOptions,
): ExtensionUiCoordinator {
  const pending = new Map<string, PendingExtensionUiRequest>();
  let nextRequestId = 0;

  const cancelWithoutUser = function cancelWithoutUser(args: {
    threadId: string;
    requestId: string | number;
    respond: PendingExtensionUiRequest["respond"];
    cause: UnansweredInteractionCause;
  }): void {
    options.sendThreadDeltas(args.threadId, [
      experimental_unansweredInteractionWarning({
        answer: { kind: "value", value: "cancelled" },
        cause: args.cause,
      }),
    ]);
    args.respond(args.requestId, { cancelled: true });
  };

  const take = (interactionId: string): PendingExtensionUiRequest | null => {
    const entry = pending.get(interactionId);
    if (!entry) {
      return null;
    }
    pending.delete(interactionId);
    if (entry.expiry !== null) {
      clearTimeout(entry.expiry);
    }
    return entry;
  };

  const withdraw = (interactionId: string): PendingExtensionUiRequest | null => {
    const entry = take(interactionId);
    if (entry) {
      options.sendRequestCancelled(interactionId);
    }
    return entry;
  };

  return {
    cancelPendingForScope(scope) {
      const entries = [...pending];
      for (const [interactionId, entry] of entries) {
        if (entry.scope !== scope) {
          continue;
        }
        withdraw(interactionId);
        entry.respond(entry.request.id, { cancelled: true });
      }
    },

    handle(args) {
      const method = rawMethod(args.request);
      if (method === "notify") {
        const notice = notificationSchema.safeParse(args.request);
        if (!notice.success) {
          return;
        }
        const { message, notifyType } = notice.data;
        const [firstLine = ""] = message.trim().split(/[\r\n]/u, 1);
        options.sendThreadDeltas(args.threadId, [
          {
            category: "general",
            details: message,
            kind: "provider.warning",
            summary: cardTitle(`Pi ${notifyType}: ${firstLine}`),
            vouchedTurn: false,
          },
        ]);
        return;
      }
      if (IGNORED_METHODS.has(String(method))) {
        return;
      }
      const parsed = piExtensionUiRequestSchema.safeParse(args.request);
      if (!parsed.success) {
        const id = rawId(args.request);
        if (id !== null) {
          cancelWithoutUser({
            cause: {
              detail: firstIssue(parsed.error),
              kind: "unshowable-request",
            },
            requestId: id,
            respond: args.respond,
            threadId: args.threadId,
          });
        }
        return;
      }
      const request: PiExtensionUiRequest = parsed.data;
      const title = cardTitle(request.title);
      const data = piExtensionUiPayloadDataSchema.parse({
        requestId: String(request.id),
        ...(title === request.title.trim() ? {} : { fullTitle: request.title }),
        method: request.method,
        ...(request.options ? { options: request.options } : {}),
        ...(request.message === undefined ? {} : { message: request.message }),
        ...(request.placeholder === undefined ? {} : { placeholder: request.placeholder }),
        ...(request.prefill === undefined ? {} : { prefill: request.prefill }),
      });
      nextRequestId += 1;
      const interactionId = `pi-ui-${nextRequestId}`;
      pending.set(interactionId, {
        expiry:
          request.timeout === undefined
            ? null
            : setTimeout(() => withdraw(interactionId), request.timeout),
        request,
        respond: args.respond,
        scope: args.scope,
        threadId: args.threadId,
      });
      try {
        options.sendInteractionRequest({
          id: interactionId,
          jsonrpc: "2.0",
          method: "interaction/request",
          params: {
            payload: {
              data,
              kind: PI_EXTENSION_UI_KIND,
              title,
            },
            providerThreadId: args.providerThreadId,
            threadId: args.threadId,
            turnId: null,
          },
        });
      } catch (error) {
        take(interactionId);
        cancelWithoutUser({
          cause: {
            kind: "runtime-error",
            message: error instanceof Error ? error.message : String(error),
          },
          requestId: request.id,
          respond: args.respond,
          threadId: args.threadId,
        });
      }
    },

    handleRuntimeResponse(response) {
      const entry = take(String(response.id));
      if (!entry) {
        return false;
      }
      const unanswered = {
        requestId: entry.request.id,
        respond: entry.respond,
        threadId: entry.threadId,
      };
      if (response.error !== undefined) {
        cancelWithoutUser({
          ...unanswered,
          cause: {
            kind: "runtime-error",
            message: response.error.message ?? "the interaction failed",
          },
        });
        return true;
      }
      const parsed = piExtensionUiResolutionSchema.safeParse(response.result);
      if (!parsed.success) {
        cancelWithoutUser({
          ...unanswered,
          cause: { kind: "unreadable-resolution" },
        });
        return true;
      }
      const fields = resolveExtensionUiResponseFields(entry.request, parsed.data);
      if ("unmappable" in fields) {
        cancelWithoutUser({
          ...unanswered,
          cause: { detail: fields.unmappable, kind: "unmappable-answer" },
        });
        return true;
      }
      entry.respond(entry.request.id, fields);
      return true;
    },
  };
};
