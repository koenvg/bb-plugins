import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { ProjectChoice, ProjectState } from "./rpc";
import { useProjectSettings } from "./use-project-settings";
import { PromptContent } from "./prompt-content";

type Confirmation = "discard" | "reset" | "reload";

const focusableControls = function focusableControls(dialog: HTMLDialogElement): HTMLElement[] {
  const controls: HTMLElement[] = [];
  const nodes = dialog.querySelectorAll<HTMLElement>(
    'button:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]',
  );
  for (let index = 0; index < nodes.length; index += 1) {
    const control = nodes.item(index);
    if (
      control &&
      control.tabIndex >= 0 &&
      !control.matches(":disabled") &&
      !control.closest("[hidden]") &&
      control.getClientRects().length > 0
    ) {
      controls.push(control);
    }
  }
  return controls;
};

const Editor = ({
  settings,
  busy,
  projectName,
  onReload,
}: {
  settings: ReturnType<typeof useProjectSettings>;
  busy: boolean;
  projectName: string;
  onReload: () => void;
}) => {
  const {
    state,
    draft,
    dirty,
    changed,
    conflict,
    reading,
    readError,
    pending,
    writeError,
    saved,
    connection,
    refresh,
    edit,
  } = settings;
  return (
    <>
      {connection !== "connected" && (
        <output className="block">
          Settings updates are not connected. Use Reload saved settings to check for missed changes.
        </output>
      )}
      {changed && (
        <p role={conflict ? "alert" : "status"}>
          {conflict
            ? "Prompt conflict. Save or Reset did not change the saved prompt."
            : "Saved settings changed."}{" "}
          Your draft is kept. Copy it before Reload if you need it.
        </p>
      )}
      {state && (
        <div className="cleanup-recovery">
          <button type="button" disabled={busy} onClick={onReload}>
            Reload saved settings
          </button>
          {reading && <output className="block">Refreshing saved settings…</output>}
        </div>
      )}
      {!state && !readError && <output className="block">Loading project settings…</output>}
      {readError && (
        <div>
          <p role="alert">
            Could not {state ? "refresh" : "load"} project settings: {readError}{" "}
            {state ? "Last saved guidance is shown. The draft is kept." : "Guidance is unknown."}
          </p>
          <button type="button" disabled={busy} onClick={() => refresh()}>
            Retry project
          </button>
        </div>
      )}
      {state && <PromptContent draft={draft} disabled={busy} dirty={dirty} onChange={edit} />}
      {pending && <output className="block">Saving for {projectName}…</output>}
      {saved && <output className="block">{saved}</output>}
      {writeError && (
        <p role="alert">
          Could not save: {writeError} The saved state and any draft are kept. Try again.
        </p>
      )}
    </>
  );
};

/** One fixed project and one native modal lifetime. Confirmations replace its editor view. */
export const PromptDialog = ({
  project,
  trigger,
  writeLock,
  onPending,
  onConfirmed,
  onClose,
}: {
  project: ProjectChoice;
  trigger: HTMLButtonElement;
  writeLock: RefObject<boolean>;
  onPending: (pending: boolean) => void;
  onConfirmed: (state: ProjectState) => void;
  onClose: () => void;
}) => {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const settings = useProjectSettings(project.id, writeLock, confirmation === "reset");
  const { state, draft, dirty, conflict, reloading, pending, refresh, invalidPrompt } = settings;
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const safeAction = useRef<HTMLButtonElement>(null);
  const confirmationOrigin = useRef<HTMLElement | null>(null);
  const resetExpected = useRef<{ prompt: string | null } | undefined>(undefined);
  const alive = useRef(false);
  const closing = useRef(false);
  const busy = pending || reloading;

  useEffect(() => {
    const modal = dialog.current;
    if (!modal) {
      throw new Error("Prompt dialog is not mounted.");
    }
    alive.current = true;
    modal.showModal();
    title.current?.focus();
    return () => {
      alive.current = false;
      modal.close();
      queueMicrotask(() => {
        if (modal.open) {
          return;
        }
        if (trigger.isConnected && !trigger.disabled) {
          trigger.focus();
        } else {
          document.querySelector<HTMLElement>("#cleanup-overview-title")?.focus();
        }
      });
    };
  }, [trigger]);
  useEffect(() => {
    onPending(pending);
  }, [pending, onPending]);
  useEffect(() => {
    if (confirmation) {
      safeAction.current?.focus();
    } else if (!busy && confirmationOrigin.current) {
      const target = confirmationOrigin.current;
      if (target.isConnected && !target.matches(":disabled")) {
        target.focus();
      } else {
        title.current?.focus();
      }
      confirmationOrigin.current = null;
    }
  }, [confirmation, busy]);

  useEffect(() => {
    if (!confirmation && dialog.current?.open) {
      const active = document.activeElement;
      if (!dialog.current.contains(active) || active?.matches(":disabled")) {
        title.current?.focus();
      }
    }
  });

  const close = function close() {
    if (writeLock.current || closing.current) {
      return;
    }
    closing.current = true;
    dialog.current?.close();
    onClose();
  };
  const ask = function ask(kind: Confirmation) {
    if (busy || writeLock.current) {
      return;
    }
    if (kind === "reset" && state) {
      resetExpected.current = { prompt: state.prompt };
    }
    confirmationOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmation(kind);
  };
  const dismiss = function dismiss() {
    if (busy || writeLock.current) {
      return;
    }
    if (confirmation) {
      setConfirmation(null);
    } else if (dirty) {
      ask("discard");
    } else {
      close();
    }
  };
  const persist = async function persist(prompt: string | null) {
    if (busy || writeLock.current || conflict || !state) {
      return;
    }
    const result = await settings.persist(
      project.name,
      prompt,
      prompt === null ? resetExpected.current : undefined,
    );
    if (!alive.current || closing.current || !result) {
      return;
    }
    onConfirmed(result);
    if (prompt !== null) {
      close();
    }
  };
  const save = function save() {
    if (busy || writeLock.current || !dirty || conflict) {
      return;
    }
    if (!draft.trim() || draft.length > 4096) {
      invalidPrompt();
      return;
    }
    void persist(draft);
  };
  const confirm = function confirm() {
    if (!confirmation || busy || writeLock.current) {
      return;
    }
    const action = confirmation;
    setConfirmation(null);
    if (action === "discard") {
      close();
    } else if (action === "reload") {
      refresh(true);
    } else {
      void persist(null);
    }
  };

  const confirmationText = {
    discard: `Discard the unsaved prompt for ${project.name}? Saved guidance will not change.`,
    reload: `Discard the unsaved prompt for ${project.name} and reload saved guidance? Copy your draft first if you need it.`,
    reset: `Reset saves immediately for ${project.name}. It removes custom guidance and any draft, keeps this dialog open on the plugin default, and leaves enablement unchanged. Later Cancel will not undo this reset.`,
  };
  const confirmationAction = {
    discard: "Discard changes",
    reload: "Discard and reload",
    reset: "Confirm reset",
  };
  return (
    <dialog
      ref={dialog}
      className="cleanup-dialog"
      aria-labelledby="cleanup-dialog-title"
      aria-describedby="cleanup-dialog-note"
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onKeyDown={(event) => {
        // Native modality makes the page inert; keep Tab at the dialog boundaries,
        // rather than letting Chromium move focus to its browser toolbar.
        if (event.key === "Tab") {
          const controls = focusableControls(event.currentTarget);
          const { 0: first } = controls;
          const last = controls.at(-1);
          const active = document.activeElement;
          if (!first || !last) {
            event.preventDefault();
            title.current?.focus();
            return;
          }
          if (
            (!event.shiftKey && active === last) ||
            (event.shiftKey && (active === first || active === title.current))
          ) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }
        if (event.key === "Escape" && confirmation) {
          event.preventDefault();
          event.stopPropagation();
          if (!busy && !writeLock.current) {
            setConfirmation(null);
          }
        }
      }}
    >
      <header className="cleanup-dialog-header">
        <div>
          <h3 ref={title} tabIndex={-1} id="cleanup-dialog-title">
            Cleanup guidance for {project.name}
          </h3>
          {state && (
            <p className="cleanup-help">
              Saved prompt source: {state.prompt === null ? "Plugin default" : "Custom"}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label={`Close cleanup prompt for ${project.name}`}
          disabled={busy}
          onClick={dismiss}
        >
          Close
        </button>
      </header>
      <div className="cleanup-dialog-body">
        {confirmation && (
          <section className="cleanup-confirm" aria-labelledby="cleanup-confirm-title">
            <h3 id="cleanup-confirm-title">
              {confirmation === "reset"
                ? "Reset prompt to plugin default?"
                : "Discard unsaved prompt?"}
            </h3>
            <p>{confirmationText[confirmation]}</p>
            <div className="cleanup-actions">
              <button type="button" ref={safeAction} onClick={() => setConfirmation(null)}>
                {confirmation === "discard" ? "Keep editing" : "Cancel"}
              </button>
              <button type="button" onClick={confirm}>
                {confirmationAction[confirmation]}
              </button>
            </div>
          </section>
        )}
        <div hidden={confirmation !== null}>
          <Editor
            settings={settings}
            busy={busy}
            projectName={project.name}
            onReload={() => {
              if (dirty) {
                ask("reload");
              } else {
                refresh(true);
              }
            }}
          />
        </div>
      </div>
      <footer className="cleanup-dialog-footer">
        <p className="cleanup-help" id="cleanup-dialog-note">
          Applies to new agent sessions only.
        </p>
        <div className="cleanup-dialog-actions" hidden={confirmation !== null}>
          <button
            type="button"
            disabled={busy || conflict || !state || (state.prompt === null && !dirty)}
            onClick={() => ask("reset")}
          >
            Reset to plugin default
          </button>
          <div className="cleanup-actions">
            <button type="button" disabled={busy} onClick={dismiss}>
              Cancel
            </button>
            <button
              type="button"
              className="cleanup-save"
              disabled={busy || conflict || !dirty}
              onClick={save}
            >
              Save
            </button>
          </div>
        </div>
      </footer>
    </dialog>
  );
};
