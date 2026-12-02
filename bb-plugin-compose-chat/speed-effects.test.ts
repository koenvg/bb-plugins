// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/dom";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import appDefinition from "./app.js";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const components = vi.hoisted(() => ({ electric: vi.fn(), glow: vi.fn() }));
vi.mock("./effects/react-bits/electric-border.js", () => ({
  default: (props: Record<string, unknown>) => {
    components.electric(props);
    return null;
  },
}));
vi.mock("./effects/react-bits/border-glow.js", () => ({
  default: (props: Record<string, unknown>) => {
    components.glow(props);
    return null;
  },
}));

beforeEach(() => {
  components.electric.mockClear();
  components.glow.mockClear();
  vi.stubGlobal("requestAnimationFrame", (onFrame: FrameRequestCallback) =>
    window.setTimeout(() => onFrame(performance.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  document.documentElement.dataset.theme = "dark";
});
afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

describe("SDK settings delivery to native speed decorations", () => {
  for (const theme of ["dark", "light"]) {
    for (const mode of ["Fast", "Ultrafast"]) {
      for (const effect of ["Glow", "Electric"]) {
        it(`delivers ${effect} settings and the approved preview mapping for ${mode} in ${theme}`, async () => {
          document.documentElement.dataset.theme = theme;
          document.body.innerHTML = `<div data-app-composer><div data-follow-up-composer><form data-promptbox>
        <textarea>Preserve this draft</textarea>
        <button aria-label="Provider, model and reasoning"><span title="Codex (${mode} mode)">Model</span></button>
      </form></div></div>`;
          const frame = requireFixtureValue(
            document.querySelector<HTMLElement>("[data-follow-up-composer]"),
          );
          frame.getBoundingClientRect = () => new DOMRect(20, 20, 700, 250);
          const input = requireFixtureValue(document.querySelector("textarea"));
          const app = await loadPluginApp(appDefinition);
          const scripts = await mountPluginContentScripts(app, { pluginId: "compose-chat" });
          const slot = renderSlot(
            app.appOverlays[0],
            {},
            { settings: { electricMotion: false, speedBorder: effect } },
          );
          try {
            const spy = effect === "Electric" ? components.electric : components.glow;
            await waitFor(() => expect(spy).toHaveBeenCalled());
            const [props] = requireFixtureValue(spy.mock.lastCall);
            const factor = mode === "Fast" ? 0.75 : 1;
            let color;
            if (theme === "light") {
              if (mode === "Fast") {
                color = "#7fc9df" as const;
              } else {
                color = "#96d3e5" as const;
              }
            } else if (mode === "Fast") {
              color = "#c8a260" as const;
            } else {
              color = "#e4ba6d" as const;
            }
            if (effect === "Electric") {
              expect(props).toMatchObject({
                chaos: theme === "light" ? 0.14 : 0.08,
                color,
                flicker: 0,
                glow: theme === "light" ? 0.4 : 0.25,
                glowColor: theme === "light" ? "#7fc9df" : "#d6ad68",
                interactive: false,
                intro: false,
                maxFps: 15,
                paused: true,
                thickness: theme === "light" ? 0.8 : 1,
              });
              expect(props.speed).toBeCloseTo(factor, 10);
              expect(props.intensity).toBeCloseTo((theme === "light" ? 0.6 : 0.4) * factor, 10);
              expect(props.arcs).toBeCloseTo((theme === "light" ? 1.5 : 2) * factor, 10);
            } else {
              expect(props).toMatchObject({
                animated: false,
                backgroundColor: "transparent",
                fillOpacity: 0,
                glowRadius: 32,
              });
              expect(props.glowColor).toBe(
                theme === "light" ? "193.75 60 68.627451" : "37.636364 57.291667 62.352941",
              );
              expect(props.glowIntensity).toBeCloseTo(0.6 * factor, 10);
              expect((props.colors as string[])[0]).toBe(color);
            }
            document.documentElement.dataset.theme = theme === "light" ? "dark" : "light";
            let switchedColor;
            if (theme === "light") {
              if (mode === "Fast") {
                switchedColor = "#c8a260" as const;
              } else {
                switchedColor = "#e4ba6d" as const;
              }
            } else if (mode === "Fast") {
              switchedColor = "#7fc9df" as const;
            } else {
              switchedColor = "#96d3e5" as const;
            }
            await waitFor(() =>
              expect(
                effect === "Electric"
                  ? requireFixtureValue(spy.mock.lastCall)[0].color
                  : requireFixtureValue(spy.mock.lastCall)[0].colors[0],
              ).toBe(switchedColor),
            );
            expect(document.querySelector("textarea")).toBe(input);
            expect(input.value).toBe("Preserve this draft");
          } finally {
            slot.lifecycle.unmount();
            await scripts.lifecycle.dispose();
          }
          expect(document.querySelector(".compose-speed-layer")).toBeNull();
        });
      }
    }
  }
  it("includes the joined new-thread footer when bb--composer wraps the form", async () => {
    document.body.innerHTML = `<div data-app-composer>
      <div data-composer-box>
        <div data-bb-plugin-root data-bb-plugin="bb--composer">
          <form data-promptbox>
            <button aria-label="Provider, model and reasoning"><span title="Codex (Fast mode)">Model</span></button>
          </form>
        </div>
      </div>
      <div data-new-thread-footer>
        <button type="button" data-promptbox-project-control>No project</button>
      </div>
    </div>`;
    requireFixtureValue(
      document.querySelector<HTMLElement>("form[data-promptbox]"),
    ).getBoundingClientRect = () => new DOMRect(20, 20, 700, 128);
    requireFixtureValue(
      document.querySelector<HTMLElement>("[data-new-thread-footer]"),
    ).getBoundingClientRect = () => new DOMRect(20, 148, 700, 32);
    const app = await loadPluginApp(appDefinition);
    const scripts = await mountPluginContentScripts(app, { pluginId: "compose-chat" });
    const slot = renderSlot(
      app.appOverlays[0],
      {},
      { settings: { electricMotion: false, speedBorder: "Glow" } },
    );
    try {
      await waitFor(() => expect(components.glow).toHaveBeenCalled());
      const frame = requireFixtureValue(
        document.querySelector<HTMLElement>(".compose-speed-frame"),
      );
      expect(frame.style.height).toBe("160px");
    } finally {
      slot.lifecycle.unmount();
      await scripts.lifecycle.dispose();
    }
  });

  it("honors Off from the SDK settings hook", async () => {
    document.body.innerHTML =
      '<div data-app-composer><div data-follow-up-composer><form data-promptbox><button aria-label="Provider, model and reasoning"><span title="Codex (Ultrafast mode)">Model</span></button></form></div></div>';
    requireFixtureValue(
      document.querySelector<HTMLElement>("[data-follow-up-composer]"),
    ).getBoundingClientRect = () => new DOMRect(20, 20, 700, 250);
    const app = await loadPluginApp(appDefinition);
    const scripts = await mountPluginContentScripts(app, { pluginId: "compose-chat" });
    const slot = renderSlot(app.appOverlays[0], {}, { settings: { speedBorder: "Off" } });
    expect(components.electric).not.toHaveBeenCalled();
    expect(components.glow).not.toHaveBeenCalled();
    expect(document.querySelector(".compose-speed-layer")).toBeNull();
    slot.lifecycle.unmount();
    await scripts.lifecycle.dispose();
  });
});
