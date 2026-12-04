import { FixtureMarkdown } from "./markdown";
import { FixtureIcon } from "./icons";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PluginAppDefinition, PluginSettingsSectionRegistration } from "@get-bb/plugin-sdk";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const rpc = {
  async call(method: string, input: unknown) {
    const scenario = new URLSearchParams(location.search).get("scenario") ?? "normal";
    const response = await fetch(
      `/fixture-rpc/${method}?scenario=${encodeURIComponent(scenario)}`,
      {
        body: JSON.stringify(input),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      },
    );
    const body = await response.json();
    if (!response.ok) {
      throw new Error(body.error);
    }
    return body.result;
  },
};
const signals = new EventTarget();
const FixtureNotifications = () => {
  useEffect(() => {
    let current = true;
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async function poll() {
      try {
        const response = await fetch(`/fixture-events?since=${cursor}`);
        if (response.ok) {
          const body = await response.json();
          if (!current) {
            return;
          }
          ({ cursor } = body);
          for (const signal of body.signals) {
            signals.dispatchEvent(new CustomEvent(signal.channel, { detail: signal.payload }));
          }
        }
      } catch {
        // The fixture models missed notifications. Explicit Reload still uses real RPC.
      }
      if (current) {
        timer = setTimeout(poll, 500);
      }
    };
    timer = setTimeout(poll, 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, []);
  return null;
};

const requestDefault = async function requestDefault(value?: boolean) {
  const scenario = new URLSearchParams(location.search).get("scenario") ?? "normal";
  const response = await fetch(
    `/fixture-default?scenario=${encodeURIComponent(scenario)}`,
    value === undefined
      ? {}
      : {
          body: JSON.stringify({ enableByDefault: value }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error);
  }
  return body;
};

const FixtureDefault = () => {
  const [field, setField] = useState<{
    descriptor: { label: string; description?: string };
    value: boolean;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(async (value?: boolean) => {
    try {
      const body = await requestDefault(value);
      setField(body);
      for (const signal of body.signals) {
        signals.dispatchEvent(new CustomEvent(signal.channel, { detail: signal.payload }));
      }
    } catch (error: unknown) {
      setLoadError(error instanceof Error ? error.message : "Default request failed");
    }
  }, []);
  useEffect(() => {
    let active = true;
    const syncInitial = async () => {
      try {
        const body = await requestDefault();
        if (!active) {
          return;
        }
        setField(body);
        for (const signal of body.signals) {
          signals.dispatchEvent(new CustomEvent(signal.channel, { detail: signal.payload }));
        }
      } catch (error: unknown) {
        if (active) {
          setLoadError(error instanceof Error ? error.message : "Default request failed");
        }
      }
    };
    void syncInitial();
    return () => {
      active = false;
    };
  }, []);

  const changeDefault = function changeDefault(value: boolean) {
    setPending(true);
    setLoadError(null);
    void load(value).finally(() => setPending(false));
  };
  return (
    <section
      className="code-cleanup-settings"
      aria-label="Fixture host setting"
      style={{ marginBottom: "1.5rem" }}
    >
      {field ? (
        <>
          <div className="cleanup-control">
            <span id="fixture-default-label">{field.descriptor.label}</span>
            <button
              type="button"
              role="switch"
              aria-labelledby="fixture-default-label"
              aria-checked={field.value}
              disabled={pending}
              onClick={() => changeDefault(!field.value)}
            >
              {field.value ? "On" : "Off"}
            </button>
          </div>
          <p className="cleanup-help">{field.descriptor.description}</p>
        </>
      ) : (
        <p>Loading default setting…</p>
      )}
      {loadError && <p role="alert">{loadError}</p>}
    </section>
  );
};
// Implement only the public app hooks used by the actual app entry.
Object.assign(globalThis, {
  __bbPluginRuntime: {
    pluginSdkApp: {
      Markdown: FixtureMarkdown,
      definePluginApp: (setup: PluginAppDefinition["setup"]): PluginAppDefinition => ({
        __bbPluginApp: true,
        setup,
      }),
      experimental_Icon: FixtureIcon,
      useRealtime: (channel: string, handler: (payload: unknown) => void) =>
        useEffect(() => {
          const receive = (event: Event) => handler((event as CustomEvent).detail);
          signals.addEventListener(channel, receive);
          return () => signals.removeEventListener(channel, receive);
        }, [channel, handler]),
      useRealtimeConnectionState: () => "connected",
      useRpc: () => rpc,
    },
    react: React,
  },
});
const { default: app } = await import("../app");
let section: PluginSettingsSectionRegistration | undefined;
const collector = {
  slots: {
    settingsSection: (registration: PluginSettingsSectionRegistration) => {
      section = registration;
    },
  },
};
app.setup(collector as Parameters<PluginAppDefinition["setup"]>[0]);
if (!section) {
  throw new Error("The actual app did not register Settings");
}
const Component = section.component;
createRoot(requireFixtureValue(document.querySelector("#app"))).render(
  <>
    <FixtureNotifications />
    <FixtureDefault />
    <h2>Project guidance</h2>
    <Component />
  </>,
);
