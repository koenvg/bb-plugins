import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { parsePatchFiles, processFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { rpcContract } from "../contract";
import {
  ContextError,
  contextFailure,
  textRevisions,
  validateContext,
  validateText,
} from "../core/text-context";
import type { ContextFailure, Snapshot } from "../core/text-context";

export type ContextState =
  | {
      kind: "idle";
    }
  | {
      kind: "loading";
      snapshot: Snapshot;
      requestId: number;
    }
  | {
      kind: "ready";
      snapshot: Snapshot;
      diff: FileDiffMetadata;
    }
  | {
      kind: "failed";
      snapshot: Snapshot;
      error: ContextFailure;
    };
const IDLE: ContextState = { kind: "idle" };
const expandContext = function expandContext(
  captured: Snapshot,
  texts: ReturnType<typeof validateContext>,
  cacheKey: string,
): FileDiffMetadata {
  let original: FileDiffMetadata[];
  let diff: FileDiffMetadata | undefined;
  try {
    original = parsePatchFiles(captured.patch, { throwOnError: true }).flatMap(
      (entry) => entry.files,
    );
    diff = processFile(captured.patch, {
      cacheKey,
      newFile: { contents: texts.new, name: captured.file.path },
      oldFile: { contents: texts.old, name: captured.file.previousPath ?? captured.file.path },
      throwOnError: true,
    });
  } catch {
    throw new ContextError("unsupported", "Context could not be displayed. Refresh changes.");
  }
  if (
    original.length !== 1 ||
    !diff ||
    diff.isPartial !== false ||
    diff.name !== captured.file.path ||
    diff.name !== original[0].name ||
    diff.prevName !== original[0].prevName ||
    diff.type !== original[0].type ||
    diff.hunks.map((hunk) => hunk.hunkSpecs).join("") !==
      original[0].hunks.map((hunk) => hunk.hunkSpecs).join("") ||
    diff.additionLines.join("") !== texts.new ||
    diff.deletionLines.join("") !== texts.old
  ) {
    throw new ContextError("unsupported", "Context could not be displayed. Refresh changes.");
  }
  return diff;
};
interface Session {
  key: string;
  state: ContextState;
  requestId: number;
}
export const useFileContext = function useFileContext(snapshot: Snapshot | null) {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const key = snapshot === null ? null : JSON.stringify(snapshot);
  const session = useRef<Session | null>(null);
  const [published, setPublished] = useState<{
    key: string;
    state: ContextState;
  } | null>(null);
  if (published !== null && published.key !== key) {
    setPublished(null);
  }
  useLayoutEffect(() => {
    if (session.current?.key !== key) {
      session.current = key === null ? null : { key, requestId: 0, state: IDLE };
    }
  }, [key]);
  useEffect(
    () => () => {
      session.current = null;
    },
    [],
  );
  const activate = useCallback(async () => {
    const source = session.current;
    const captured = snapshot;
    if (
      !captured ||
      !source ||
      source.key !== key ||
      source.state.kind === "loading" ||
      source.state.kind === "ready" ||
      (source.state.kind === "failed" && source.state.error.code !== "read")
    ) {
      return;
    }
    source.requestId += 1;
    const { requestId } = source;
    const current = () => session.current === source && source.requestId === requestId;
    const publish = (state: ContextState) => {
      if (!current()) {
        return;
      }
      source.state = state;
      setPublished({ key: source.key, state });
    };
    publish({ kind: "loading", requestId, snapshot: captured });
    try {
      const result = await rpc.call("getTextContext", {
        basis: captured.basis,
        file: captured.file,
        patch: captured.patch,
        threadId: captured.threadId,
      });
      if (!current()) {
        return;
      }
      const texts = validateContext(captured, result);
      const diff = expandContext(
        captured,
        texts,
        `context-${id}-${captured.generation}-${requestId}`,
      );
      publish({ diff, kind: "ready", snapshot: captured });
    } catch (error) {
      publish({ error: contextFailure(error), kind: "failed", snapshot: captured });
    }
  }, [id, key, rpc, snapshot]);
  return {
    activate,
    state: published?.key === key ? published.state : IDLE,
  };
};
export const contextEligibility = function contextEligibility(
  snapshot: Snapshot | null,
  diff: FileDiffMetadata | null,
): string | null {
  if (!snapshot || !diff?.isPartial || diff.hunks.length === 0) {
    return "";
  }
  try {
    textRevisions(snapshot.basis, snapshot.file);
    validateText(snapshot.patch, new TextEncoder().encode(snapshot.patch).length);
    return null;
  } catch (error) {
    return contextFailure(error).message;
  }
};
const expansionLabel = function expansionLabel(data: DOMStringMap): string {
  if (Object.hasOwn(data, "expandAllButton")) {
    return "Expand all unchanged lines";
  }
  if (Object.hasOwn(data, "expandDown")) {
    return "Expand unchanged lines above";
  }
  if (Object.hasOwn(data, "expandUp")) {
    return "Expand unchanged lines below";
  }
  return "Expand unchanged lines";
};
const activateContextControl = function activateContextControl(
  this: HTMLElement,
  event: KeyboardEvent,
): void {
  if (event.key !== "Enter" && event.key !== " ") {
    return;
  }
  event.preventDefault();
  if (event.repeat) {
    return;
  }
  const root = this.getRootNode();
  if (!(root instanceof ShadowRoot)) {
    return;
  }
  const buttons = root.querySelectorAll<HTMLElement>("[data-expand-button]");
  const index = Array.prototype.indexOf.call(buttons, this);
  this.click();
  const controls = root.querySelectorAll<HTMLElement>("[data-expand-button]");
  controls[Math.min(index, controls.length - 1)]?.focus();
};
// BB's diff renderer exposes pointer-only div buttons. Keep its native expansion behavior.
export const prepareContextControls = function prepareContextControls(node: HTMLElement): void {
  const root = node.shadowRoot;
  if (!root) {
    return;
  }
  const buttons = root.querySelectorAll<HTMLElement>("[data-expand-button]");
  for (let index = 0; index < buttons.length; index += 1) {
    const button = buttons.item(index);
    button.tabIndex = 0;
    button.setAttribute("aria-label", expansionLabel(button.dataset));
    button.addEventListener("keydown", activateContextControl);
  }
};
