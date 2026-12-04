import { useCallback, useId, useMemo, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { MarkdownDocument, createDocumentModel } from "@bb-plugins/markdown-document";
import type { DocumentView, DestinationPolicy } from "@bb-plugins/markdown-document";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import "@bb-plugins/markdown-document/style.css";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import type { Attachment } from "../../shared/contract";
import { hasOpenOverlay } from "../../shell/shortcuts";
import {
  attachmentDownloadUrl,
  attachmentPreviewUrl,
  MAX_ATTACHMENT_PREVIEW_BYTES,
  hasBinaryTextControls,
} from "../../shared/attachments";
import "./attachment-preview.css";

type PreviewSnapshot = Readonly<{
  attachmentId: string;
  fileName: string;
  byteSize: number;
  text: string;
}>;
type PreviewFault = "missing" | "denied" | "unsupported" | "too-large" | "failed";
type Resource =
  | { kind: "loading" }
  | { kind: "ready"; snapshot: PreviewSnapshot }
  | { kind: "failure"; fault: PreviewFault };
interface Ticket {
  sequence: number;
  attachmentId: string;
  taskId: string;
  controller: AbortController;
}
interface FocusSession {
  token: number;
  trigger: HTMLElement;
}
type PreviewState =
  | { kind: "closed"; focusToken?: number }
  | {
      kind: "open";
      taskId: string;
      subject: Attachment;
      sequence: number;
      session: FocusSession;
      view: DocumentView;
      resource: Resource;
    };

const messages: Record<PreviewFault, string> = {
  denied: "You do not have access to this preview. You can try again or use Download.",
  failed: "The preview could not load. Try again or use Download.",
  missing: "This attachment is no longer available. You can try again or use Download.",
  "too-large": "Preview is limited to 1 MiB. Use Download for the original file.",
  unsupported:
    "This attachment cannot be shown as UTF-8 Markdown. Use Download for the original file.",
};

const decodePreview = function decodePreview(
  subject: Attachment,
  bytes: Uint8Array,
): PreviewSnapshot {
  const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!json || typeof json !== "object") {
    throw new Error("invalid snapshot");
  }
  const data = json as Record<string, unknown>;
  if (
    data.attachmentId !== subject.id ||
    data.fileName !== subject.fileName ||
    new TextEncoder().encode(subject.fileName).byteLength > 180 ||
    typeof data.text !== "string" ||
    typeof data.byteSize !== "number" ||
    !Number.isSafeInteger(data.byteSize) ||
    data.byteSize < 0 ||
    data.byteSize > MAX_ATTACHMENT_PREVIEW_BYTES ||
    new TextEncoder().encode(data.text).byteLength !== data.byteSize ||
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      new TextEncoder().encode(data.text),
    ) !== data.text ||
    hasBinaryTextControls(data.text)
  ) {
    throw new Error("invalid snapshot");
  }
  return Object.freeze({
    attachmentId: subject.id,
    byteSize: data.byteSize,
    fileName: subject.fileName,
    text: data.text,
  });
};

const loadPreview = async function loadPreview(
  subject: Attachment,
  signal: AbortSignal,
): Promise<Resource> {
  try {
    const response = await fetch(attachmentPreviewUrl(subject.id), { signal });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        fault: (() => {
          if (response.status === 404) {
            return "missing";
          }
          if (response.status === 401 || response.status === 403) {
            return "denied";
          }
          if (response.status === 413) {
            return "too-large";
          }
          if (response.status === 415) {
            return "unsupported";
          }
          return "failed";
        })(),
        kind: "failure",
      };
    }
    const limit = MAX_ATTACHMENT_PREVIEW_BYTES * 6 + 4096;
    if (Number(response.headers.get("content-length")) > limit || !response.body) {
      await response.body?.cancel();
      throw new Error("invalid body");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      const runStep = async () => {
        const { value, done } = await reader.read();
        if (done) {
          return { kind: "break" } as const;
        }
        size += value.byteLength;
        if (size > limit || signal.aborted) {
          await reader.cancel();
          throw new Error("bounded body");
        }
        chunks.push(value);
      };
      for await (const stepResult of (async function* readPreviewChunks() {
        while (true) {
          yield runStep();
        }
      })()) {
        if (stepResult?.kind === "break") {
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "ready", snapshot: decodePreview(subject, bytes) };
  } catch {
    return { fault: "failed", kind: "failure" };
  }
};

const attachmentNavigation = function attachmentNavigation(body: RefObject<HTMLElement | null>) {
  return {
    container: body,
    reveal(target: HTMLElement) {
      const container = body.current;
      if (!container) {
        return;
      }
      container.scrollTop +=
        target.getBoundingClientRect().top - container.getBoundingClientRect().top - 16;
      target.focus({ preventScroll: true });
    },
  };
};

const AttachmentDocument = ({
  snapshot,
  view,
  destinations,
  body,
}: {
  snapshot: PreviewSnapshot;
  view: DocumentView;
  destinations: DestinationPolicy;
  body: RefObject<HTMLElement | null>;
}) => {
  const namespace = useId();
  const model = useMemo(() => createDocumentModel(snapshot.text, namespace), [snapshot, namespace]);
  const navigation = useMemo(() => attachmentNavigation(body), [body]);
  return (
    <MarkdownDocument
      model={model}
      view={view}
      destinations={destinations}
      navigation={navigation}
      outline
    />
  );
};
const usable = function usable(element: HTMLElement | null): element is HTMLElement {
  if (
    element === null ||
    !element.isConnected ||
    element.matches(":disabled") ||
    element.closest('[hidden], [inert], [aria-hidden="true"]') !== null
  ) {
    return false;
  }
  for (
    let current: HTMLElement | null = element;
    current !== null;
    current = current.parentElement
  ) {
    const style = getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
  }
  return true;
};

const createPreviewStore = function createPreviewStore() {
  let snapshot: PreviewState = { kind: "closed" };
  const listeners = new Set<() => void>();
  return {
    publish(next: PreviewState) {
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    },
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};

export const useAttachmentPreview = function useAttachmentPreview({
  taskId,
  confirmedAttachments,
  fallbackRef,
}: {
  taskId: string;
  confirmedAttachments: readonly Attachment[] | undefined;
  fallbackRef: RefObject<HTMLElement | null>;
}) {
  const navigate = useBbNavigate();
  const destinations = useMemo(
    () => ({
      kind: "attachment" as const,
      localFragments: true,
      openExternal: navigate.openUrl,
      remoteImages: true,
    }),
    [navigate.openUrl],
  );
  const preview = useMemo(() => createPreviewStore(), []);
  const state = useSyncExternalStore(preview.subscribe, preview.read);
  const runtime = useRef({
    closedSession: null as FocusSession | null,
    focusToken: 0,
    mounted: false,
    sequence: 0,
    session: null as FocusSession | null,
    taskId,
    ticket: null as Ticket | null,
  });
  const panel = useRef<HTMLDivElement>(null);
  const documentBody = useRef<HTMLElement>(null);
  const invalidate = useCallback(() => {
    const owner = runtime.current;
    const previous = owner.ticket;
    owner.ticket = null;
    owner.sequence += 1;
    previous?.controller.abort();
  }, []);
  const close = useCallback(() => {
    invalidate();
    const owner = runtime.current;
    owner.closedSession = owner.session;
    owner.session = null;
    preview.publish({ focusToken: owner.closedSession?.token, kind: "closed" });
  }, [invalidate, preview]);
  useLayoutEffect(() => {
    const owner = runtime.current;
    owner.mounted = true;
    owner.taskId = taskId;
    return () => {
      owner.mounted = false;
      owner.session = null;
      owner.closedSession = null;
      invalidate();
    };
  }, [taskId, invalidate]);
  useLayoutEffect(() => {
    if (preview.read() !== state) {
      return;
    }
    if (
      state.kind === "open" &&
      (state.taskId !== taskId ||
        (confirmedAttachments !== undefined &&
          !confirmedAttachments.some((attachment) => attachment.id === state.subject.id)))
    ) {
      close();
    }
  }, [taskId, confirmedAttachments, state, close, preview]);

  const start = (subject: Attachment, session: FocusSession) => {
    invalidate();
    const owner = runtime.current;
    const ticket: Ticket = {
      attachmentId: subject.id,
      controller: new AbortController(),
      sequence: owner.sequence,
      taskId,
    };
    owner.ticket = ticket;
    preview.publish({
      kind: "open",
      resource: { kind: "loading" },
      sequence: ticket.sequence,
      session,
      subject,
      taskId,
      view: "preview",
    });
    void loadPreview(subject, ticket.controller.signal).then((resource) => {
      const { current } = runtime;
      if (!current.mounted || current.ticket !== ticket || current.taskId !== ticket.taskId) {
        return null;
      }
      const value = preview.read();
      if (value.kind !== "open" || value.sequence !== ticket.sequence) {
        return null;
      }
      preview.publish({ ...value, resource });
      return null;
    });
  };
  const open = (subject: Attachment, trigger: HTMLElement) => {
    const owner = runtime.current;
    const session = { token: (owner.focusToken += 1), trigger };
    owner.session = session;
    owner.closedSession = null;
    start(subject, session);
  };
  const removed = (id: string) => {
    if (runtime.current.ticket?.attachmentId === id) {
      close();
    }
  };
  const focusToken = state.kind === "open" ? state.session.token : state.focusToken;
  const restoreFocus = () => {
    const owner = runtime.current;
    const session = owner.closedSession;
    if (!owner.mounted || owner.session || !session || session.token !== focusToken) {
      return;
    }
    queueMicrotask(() => {
      if (!owner.mounted || owner.session || owner.closedSession !== session) {
        return;
      }
      if (hasOpenOverlay(panel.current)) {
        return;
      }
      const target = usable(session.trigger) ? session.trigger : fallbackRef.current;
      if (usable(target)) {
        target.focus({ preventScroll: true });
      }
      owner.closedSession = null;
    });
  };
  const active = state.kind === "open" ? state : null;
  const setView = (view: DocumentView) => {
    const current = preview.read();
    if (current.kind === "open" && current.view !== view) {
      preview.publish({ ...current, view });
    }
  };
  return {
    dialog: (
      <Dialog
        open={active !== null}
        onOpenChange={(value) => {
          if (!value) {
            close();
          }
        }}
      >
        <DialogContent
          ref={panel}
          className="attachment-preview"
          hideCloseButton
          onCloseAutoFocus={(event) => event.preventDefault()}
          onAfterCloseAutoFocus={restoreFocus}
        >
          <header className="attachment-preview-header">
            <DialogTitle className="attachment-preview-title">
              {active?.subject.fileName ?? "Attachment preview"}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Read-only Markdown attachment. Download keeps the original file.
            </DialogDescription>
            <div className="attachment-preview-toolbar" aria-label="Document controls">
              <fieldset className="attachment-preview-views" aria-label="Document view">
                <Button
                  variant="ghost"
                  aria-pressed={active?.view === "preview"}
                  onClick={() => setView("preview")}
                >
                  Preview
                </Button>
                <Button
                  variant="ghost"
                  aria-pressed={active?.view === "raw"}
                  onClick={() => setView("raw")}
                >
                  Raw
                </Button>
              </fieldset>
              <Button variant="outline" asChild>
                <a
                  href={attachmentDownloadUrl(active?.subject.id ?? "")}
                  download={active?.subject.fileName}
                >
                  Download
                </a>
              </Button>
              <Button variant="outline" onClick={close}>
                Close
              </Button>
            </div>
          </header>
          <section
            className="attachment-preview-body"
            ref={documentBody}
            aria-label="Document"
            aria-busy={active?.resource.kind === "loading"}
          >
            {active?.resource.kind === "loading" ? (
              <output className="block">Loading Markdown preview…</output>
            ) : null}
            {active?.resource.kind === "failure" ? (
              <output className="block">
                <p>{messages[active.resource.fault]}</p>
                {["failed", "missing", "denied"].includes(active.resource.fault) ? (
                  <Button variant="outline" onClick={() => start(active.subject, active.session)}>
                    Retry
                  </Button>
                ) : null}
              </output>
            ) : null}
            {(() => {
              if (active?.resource.kind === "ready") {
                if (active.resource.snapshot.text === "" && active.view === "preview") {
                  return (
                    <output className="block">
                      This file is empty. Download keeps the original file.
                    </output>
                  );
                }
                return (
                  <AttachmentDocument
                    snapshot={active.resource.snapshot}
                    view={active.view}
                    destinations={destinations}
                    body={documentBody}
                  />
                );
              }
              return null;
            })()}
          </section>
        </DialogContent>
      </Dialog>
    ),
    open,
    removed,
  };
};
