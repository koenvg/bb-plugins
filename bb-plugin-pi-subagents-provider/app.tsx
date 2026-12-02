import { useMemo, useState, useEffect } from "react";
import type { FormEvent } from "react";
import {
  definePluginApp,
  experimental_useQuestionFormHost as useQuestionFormHost,
} from "@get-bb/plugin-sdk/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "./src/ui/button.js";
import {
  PI_EXTENSION_UI_RENDERER_ID,
  piExtensionUiPayloadDataSchema,
} from "./src/extension-ui-contract.js";
import type { PiExtensionUiPayloadData } from "./src/extension-ui-contract.js";
import { SubagentsPanel } from "./src/ui/subagents-panel.js";
import { NativeSubagentsContext } from "./src/ui/native-subagents-context.js";
import { nativeComposerNavigation } from "./src/ui/native-composer-navigation.js";
import "./src/ui/subagents.css";

const parseRequest = function parseRequest(payload: unknown): PiExtensionUiPayloadData | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const direct = piExtensionUiPayloadDataSchema.safeParse(payload);
  if (direct.success) {
    return direct.data;
  }
  const { data } = payload as { data?: unknown };
  const wrapped = piExtensionUiPayloadDataSchema.safeParse(data);
  return wrapped.success ? wrapped.data : null;
};

const ExtensionUiInteraction = ({ interaction, submit, cancel }: PluginPendingInteractionProps) => {
  const request = useMemo(() => parseRequest(interaction.payload), [interaction.payload]);
  const { shortcuts, registerChoiceHandler } = useQuestionFormHost();
  const [text, setText] = useState(request?.prefill ?? "");
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (busy || request?.method !== "select") {
      return;
    }
    const options = request.options ?? [];
    return registerChoiceHandler((index) => {
      const option = options[index];
      if (option === undefined) {
        return false;
      }
      setSelected(option);
      return true;
    });
  }, [busy, request, registerChoiceHandler]);

  if (!request) {
    return (
      <div className="space-y-3 text-xs text-muted-foreground">
        <p>This request could not be displayed.</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            cancel();
          }}
        >
          Cancel
        </Button>
      </div>
    );
  }

  const finish = (value: unknown) => {
    if (busy) {
      return;
    }
    setBusy(true);
    void (async () => {
      try {
        await submit(value as never);
      } catch {
        setBusy(false);
      }
    })();
  };

  const dismiss = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await cancel();
    } catch {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (request.method === "confirm") {
      return;
    }
    if (request.method === "select") {
      if (selected !== null) {
        finish(selected);
      }
      return;
    }
    finish(text);
  };

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3 text-xs text-muted-foreground">
      {request.fullTitle ? <p className="text-sm text-foreground">{request.fullTitle}</p> : null}
      {request.message ? <p className="text-sm text-foreground">{request.message}</p> : null}
      {request.method === "select" ? (
        <fieldset className="flex flex-col gap-1.5" disabled={busy}>
          {(request.options ?? []).map((option, index) => {
            const shortcut = shortcuts.get(String(index));
            return (
              <label
                key={option}
                className={`flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground ${selected === option ? "border-ring bg-surface-raised" : ""}`}
              >
                <input
                  type="radio"
                  name={request.requestId}
                  className="size-3.5"
                  checked={selected === option}
                  aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
                  onChange={() => setSelected(option)}
                />
                <span className="min-w-0 flex-1">{option}</span>
                {shortcut ? (
                  <kbd
                    aria-hidden="true"
                    className="shrink-0 text-xs font-normal text-subtle-foreground"
                  >
                    {shortcut.label}
                  </kbd>
                ) : null}
              </label>
            );
          })}
        </fieldset>
      ) : null}
      {request.method === "input" ? (
        <input
          type="text"
          className="w-full rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-foreground focus-visible:border-ring/50 focus-visible:outline-none"
          value={text}
          placeholder={request.placeholder}
          autoFocus
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
      ) : null}
      {request.method === "editor" ? (
        <textarea
          className="min-h-32 w-full resize-y rounded-md border border-border bg-surface-raised px-3 py-2 font-mono text-sm text-foreground focus-visible:border-ring/50 focus-visible:outline-none"
          value={text}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
      ) : null}
      {request.method === "confirm" ? (
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => finish(false)}
          >
            No
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => finish(true)}>
            Yes
          </Button>
        </div>
      ) : null}
      {request.method === "confirm" ? null : (
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              dismiss();
            }}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy || (request.method === "select" && selected === null)}
          >
            Submit
          </Button>
        </div>
      )}
    </form>
  );
};
const SubagentSupport = () => {
  return (
    <div className="space-y-2 text-sm text-muted-foreground">
      <p>
        Open the Subagents tab in a Pi with subagents thread to read captured child progress and
        output.
      </p>
      <p>
        Ordinary Pi work remains available when pi-subagents is absent or disabled. This fork does
        not load or enable that package.
      </p>
      <p>Installed lifecycle and recovery acceptance remain required.</p>
    </div>
  );
};

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    availability: "action",
    component: SubagentsPanel,
    context: { kind: "thread" },
    icon: "Users",
    id: "subagents",
    title: "Subagents",
  });
  app.contentScripts.register(nativeComposerNavigation);
  app.composer.customize({
    banners: [{ chrome: "bare", component: NativeSubagentsContext, id: "navigation-context" }],
    id: "native-subagents-navigation",
    scopes: ["thread"],
  });
  app.slots.settingsSection({
    component: SubagentSupport,
    id: "subagent-support",
    title: "Subagent support",
  });
  app.slots.pendingInteraction({
    component: ExtensionUiInteraction,
    id: PI_EXTENSION_UI_RENDERER_ID,
  });
});
