// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import type { MountedPluginContentScripts } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalTabReference, JsonValue } from "@get-bb/plugin-sdk/app";
import { VIEW_EXTENSION_KIND } from "../subagents-contract.js";
import type { ViewRow, ViewState } from "../subagents-contract.js";
import { openSubagentsTab } from "./open-subagents-tab.js";
import type { SubagentsTabRequest } from "./open-subagents-tab.js";

const app = await loadPluginApp(() => import("../../app.js"));
let scripts: MountedPluginContentScripts | undefined;
afterEach(async () => {
  cleanup();
  await scripts?.lifecycle.dispose();
  scripts = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const root = function root(runId = "run-1", label = "Reviewer"): ViewRow {
  return {
    generation: 1,
    id: `session/path/${runId}`,
    incomplete: false,
    kind: "subagent",
    label,
    observedAt: 1,
    runId,
    sessionId: "session",
    source: "background",
    state: "running",
  };
};
const roots = [root(), root("run-2", "Builder")];
const state = function state(rows = roots): ViewState {
  return {
    availability: "available",
    kind: "pi-subagents-view",
    omitted: 0,
    reason: "",
    rows,
    updatedAt: 1,
    version: 1,
  };
};
const events = function events(rows = roots) {
  return [
    {
      data: { kind: VIEW_EXTENSION_KIND, payload: state(rows) },
      type: "thread/extensionState/updated",
    },
  ];
};

// Shapes from BB 0.45.0 ThreadDetailView-D2XowauQ.js, Dc/Ec and its activity card.
// Preserve structural and accessible attributes, not theme utility class names.
const fixture = function fixture(
  shape: "singleton" | "aggregate" | "narrow" = "singleton",
  rows = roots,
  expandedOnce = true,
) {
  const card = document.createElement("section");
  card.setAttribute("aria-label", "Background agents");
  const wrapper = document.createElement("div");
  const header = document.createElement(shape === "singleton" ? "div" : "button");
  const description = `${(rows[0] ?? missingValue("Expected rows[0]")).label} [${(rows[0] ?? missingValue("Expected rows[0]")).runId}]`;
  header.setAttribute(
    "aria-label",
    `${shape === "singleton" ? "Background agent" : "Background agents"}: ${description} · Model test-model`,
  );
  header.innerHTML = `<span>Running background agent:</span><span title="${description}">${description}</span><span>1s</span>`;
  if (shape !== "singleton") {
    header.id = "thread-background-commands-card-toggle";
    header.setAttribute("type", "button");
    header.setAttribute("aria-controls", "thread-background-commands-card-body");
    header.setAttribute("aria-expanded", "false");
    if (shape === "narrow") {
      header.setAttribute(
        "aria-label",
        `Running ${rows.length} background agent${rows.length === 1 ? "" : "s"}`,
      );
      header.textContent = header.getAttribute("aria-label");
    }
    header.addEventListener("click", () =>
      header.setAttribute("aria-expanded", String(header.getAttribute("aria-expanded") !== "true")),
    );
  }
  if (shape === "aggregate") {
    const more = document.createElement("span");
    more.textContent = `+${rows.length - 1} more`;
    header.append(more);
  }
  wrapper.append(header);
  card.append(wrapper);
  if (shape !== "singleton") {
    const body = document.createElement("section");
    body.id = "thread-background-commands-card-body";
    body.setAttribute("role", "region");
    body.setAttribute("aria-hidden", "true");
    body.setAttribute("aria-labelledby", header.id);
    const inner = document.createElement("div");
    body.append(inner);
    const populate = function populate() {
      if (inner.childNodes.length) {
        return;
      }
      for (const row of shape === "narrow" ? rows : rows.slice(1)) {
        const item = document.createElement("div");
        const span = document.createElement("span");
        span.title = `${row.label} [${row.runId}]`;
        span.textContent = span.title;
        item.append(span);
        inner.append(item);
      }
    };
    if (expandedOnce) {
      populate();
    }
    header.addEventListener("click", () => {
      const expanded = header.getAttribute("aria-expanded") === "true";
      body.setAttribute("aria-hidden", String(!expanded));
      if (expanded) {
        populate();
      }
    });
    card.append(body);
  }
  document.body.append(card);
  return { card, header };
};
interface HostTabRequest {
  tab: ExperimentalTabReference;
  params?: JsonValue;
}
const panelHandlers = function panelHandlers(open: (request: HostTabRequest) => boolean) {
  return {
    experimental_panel: {
      openTab: vi.fn((request: HostTabRequest) => {
        expect(request).toEqual({
          params: request.params,
          tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
        });
        return open(request);
      }),
    },
  };
};
const threadScope = function threadScope(threadId: string) {
  return {
    environmentId: null,
    kind: "thread" as const,
    projectId: "project-1",
    threadId,
  };
};
const mount = async function mount(
  rows = roots,
  openTab = vi.fn<(request: HostTabRequest) => boolean>(() => true),
  list = vi.fn(() => Promise.try(() => events(rows) as never)),
  providerId = "pi-subagents",
) {
  const customization = app.composerCustomizations.find(
    (item) => item.id === "native-subagents-navigation",
  );
  expect(customization, "the SDK navigation receiver must be registered").toBeDefined();
  expect((customization ?? missingValue("Expected customization")).scopes).toEqual(["thread"]);
  expect(
    (
      ((customization ?? missingValue("Expected customization")).banners ??
        missingValue("Expected a non-null value"))[0] ?? missingValue("Expected a non-null value")
    ).chrome,
  ).toBe("bare");
  scripts = await mountPluginContentScripts(app, { pluginId: "pi-subagents-provider" });
  expect(scripts.inspection.mountedIds).toContain("native-subagents-navigation");
  const handlers = panelHandlers(openTab);
  const options = {
    composer: {
      scope: threadScope("thread-1"),
      selection: { providerId },
      text: "Unsent parent draft",
    },
    sdk: { threads: { events: { list } } },
    ...handlers,
  } satisfies Parameters<typeof renderSlot>[2];
  const view = renderSlot(
    ((customization ?? missingValue("Expected customization")).banners ??
      missingValue("Expected a non-null value"))[0] ?? missingValue("Expected a non-null value"),
    {},
    options,
  );
  if (providerId === "pi-subagents") {
    await waitFor(() => expect(list).toHaveBeenCalled());
  }
  return { handlers, list, openTab, view };
};
it("opens the overview for a current BB total-count aggregate badge", async () => {
  const { header } = fixture("aggregate");
  (header.lastElementChild ?? missingValue("Expected header.lastElementChild")).textContent =
    String(roots.length);
  const { openTab } = await mount();
  await waitFor(() => expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(true));
  fireEvent.click(header);
  expect(openTab).toHaveBeenCalledExactlyOnceWith({
    params: { overview: true },
    tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
  });
});

it("routes through the effective SDK panel handler only", async () => {
  const { header } = fixture();
  const { handlers, openTab } = await mount();
  await waitFor(() => expect(header.tabIndex).toBe(0));
  fireEvent.click(header);
  expect(handlers.experimental_panel.openTab).toHaveBeenCalledTimes(1);
  expect(openTab).toHaveBeenCalledExactlyOnceWith({
    params: { rowId: "session/path/run-1" },
    tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
  });
});

it.each(["singleton", "aggregate", "narrow"] as const)(
  "binds a validated %s from a full bounded history window",
  async (shape) => {
    const { header } = fixture(shape);
    const list = vi.fn((_args?: unknown) =>
      Promise.try(
        () =>
          Array.from(
            { length: 64 },
            () => events()[0] ?? missingValue("Expected events()[0]"),
          ) as never,
      ),
    );
    const { openTab } = await mount(
      roots,
      vi.fn(() => true),
      list,
    );
    await waitFor(() => expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(true));
    fireEvent.click(header);
    expect(openTab).toHaveBeenCalledExactlyOnceWith({
      params:
        shape === "singleton"
          ? { rowId: (roots[0] ?? missingValue("Expected roots[0]")).id }
          : { overview: true },
      tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
    });
    expect((list.mock.calls[0] ?? missingValue("Expected list.mock.calls[0]"))[0]).toMatchObject({
      limit: "64",
    });
  },
);

it("still rejects malformed latest state when older valid data fills the window", async () => {
  const { header } = fixture();
  const list = vi.fn(() =>
    Promise.try(
      () =>
        [
          {
            ...(events()[0] ?? missingValue("Expected events()[0]")),
            data: { kind: VIEW_EXTENSION_KIND, payload: { ...state(), version: 2 } },
          },
          ...Array.from({ length: 63 }, () => events()[0] ?? missingValue("Expected events()[0]")),
        ] as never,
    ),
  );
  const { openTab } = await mount(
    roots,
    vi.fn(() => true),
    list,
  );
  await waitFor(() => expect(list).toHaveResolved());
  await act(async () => {});
  expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(false);
  fireEvent.click(header);
  expect(openTab).not.toHaveBeenCalled();
});

describe("native composer navigation", () => {
  it("uses the existing singleton without rendering another bar or changing the draft", async () => {
    const { card, header } = fixture();
    const originalText = card.textContent;
    const elements = card.querySelectorAll("*").length;
    const { view, openTab } = await mount();
    await waitFor(() => expect(header.getAttribute("role")).toBe("button"));
    fireEvent.click(header);
    expect(openTab).toHaveBeenCalledWith({
      params: { rowId: (roots[0] ?? missingValue("Expected roots[0]")).id },
      tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
    });
    expect(view.container.childNodes.length).toBe(0);
    expect(card.textContent).toBe(originalText);
    expect(card.querySelectorAll("*").length).toBe(elements);
    expect(view.inspection.composer.text).toBe("Unsent parent draft");
    expect(view.inspection.sdkCalls.map((call) => call.method)).toEqual(["threads.events.list"]);
    fireEvent.click(header);
    expect(openTab.mock.calls[1]).toEqual(openTab.mock.calls[0]);
  });

  it.each(["Enter", " "])("makes the singleton keyboard accessible with %s", async (key) => {
    const { header } = fixture();
    const { openTab } = await mount();
    await waitFor(() => expect(header.tabIndex).toBe(0));
    header.focus();
    expect(document.activeElement).toBe(header);
    expect(fireEvent.keyDown(header, { key })).toBe(false);
    expect(openTab).toHaveBeenCalledTimes(1);
  });

  it.each(["aggregate", "narrow"] as const)(
    "retains native %s disclosure and uses its click path once",
    async (shape) => {
      const { header } = fixture(shape);
      const { openTab } = await mount();
      await waitFor(() => expect(header.getAttribute("aria-description")).toContain("Subagents"));
      // jsdom does not synthesize a native button click from a keyboard event.
      fireEvent.keyDown(header, { key: "Enter" });
      expect(openTab).not.toHaveBeenCalled();
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(openTab).toHaveBeenCalledTimes(1);
      expect(openTab).toHaveBeenCalledWith({
        params: { overview: true },
        tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
      });
    },
  );

  it.each(["transcript", "commands", "mixed", "foreign", "changed", "ambiguous"])(
    "leaves %s UI untouched",
    async (kind) => {
      const { card, header } = fixture();
      let rows = roots;
      if (kind === "transcript") {
        card.removeAttribute("aria-label");
      }
      if (kind === "commands") {
        card.setAttribute("aria-label", "Background commands");
      }
      if (kind === "mixed") {
        card.setAttribute("aria-label", "Background activity");
      }
      if (kind === "foreign") {
        header.setAttribute("aria-label", "Background agent: Other [foreign-run]");
      }
      if (kind === "changed") {
        header.setAttribute("aria-label", "New BB shape");
      }
      if (kind === "ambiguous") {
        rows = [
          ...roots,
          {
            ...(roots[0] ?? missingValue("Expected roots[0]")),
            id: "other-session/run-1",
            sessionId: "other-session",
          },
        ];
      }
      const original = card.outerHTML;
      const { view, openTab } = await mount(rows);
      await waitFor(() => expect(view.inspection.sdkCalls.length).toBe(1));
      fireEvent.click(header);
      expect(openTab).not.toHaveBeenCalled();
      expect(card.outerHTML).toBe(original);
    },
  );

  it("does not bind foreground-only observations", async () => {
    const { header } = fixture();
    const { view, openTab } = await mount(roots.map((row) => ({ ...row, source: "foreground" })));
    await waitFor(() => expect(view.inspection.sdkCalls.length).toBe(1));
    fireEvent.click(header);
    expect(header.hasAttribute("role")).toBe(false);
    expect(openTab).not.toHaveBeenCalled();
  });

  it("reports a declined open on the existing element without retrying", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { card, header } = fixture();
    const text = card.textContent;
    const { openTab } = await mount(
      roots,
      vi.fn(() => false),
    );
    await waitFor(() => expect(header.tabIndex).toBe(0));
    fireEvent.click(header);
    expect(header.title).toContain("Could not open Subagents");
    expect(header.getAttribute("aria-description")).toContain("panel actions");
    expect(card.textContent).toBe(text);
    expect(openTab).toHaveBeenCalledTimes(1);
  });

  it("rebinds a replaced bar once and removes detached handlers", async () => {
    const first = fixture();
    const { openTab } = await mount();
    await waitFor(() => expect(first.header.tabIndex).toBe(0));
    first.card.remove();
    const next = fixture();
    await waitFor(() => expect(next.header.tabIndex).toBe(0));
    expect(first.header.hasAttribute("role")).toBe(false);
    fireEvent.click(first.header);
    expect(openTab).not.toHaveBeenCalled();
    (
      next.header.querySelector("span:last-child") ?? missingValue("Expected a non-null value")
    ).textContent = "2s";
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(next.header);
    expect(openTab).toHaveBeenCalledTimes(1);
  });

  it("revalidates a reused element before its mutation observer runs", async () => {
    const { header } = fixture();
    const { openTab } = await mount();
    await waitFor(() => expect(header.tabIndex).toBe(0));
    header.setAttribute("aria-label", "Background agent: Foreign [foreign]");
    fireEvent.click(header);
    expect(openTab).not.toHaveBeenCalled();
    expect(header.hasAttribute("role")).toBe(false);
  });

  it("restores owned attributes and styles on abort, preserving later host changes", async () => {
    const { header, card } = fixture();
    header.setAttribute("aria-description", "Native hint");
    const original = card.outerHTML;
    const { view, openTab } = await mount();
    await waitFor(() => expect(header.tabIndex).toBe(0));
    await (scripts ?? missingValue("Expected scripts")).lifecycle.dispose();
    expect(card.outerHTML).toBe(original);
    expect(document.head.querySelector("style")?.textContent ?? "").not.toContain(
      "data-pi-subagents-navigation",
    );
    fireEvent.click(header);
    expect(openTab).not.toHaveBeenCalled();
    scripts = await mountPluginContentScripts(app, {
      generation: 2,
      pluginId: "pi-subagents-provider",
    });
    await waitFor(() => expect(header.tabIndex).toBe(0));
    header.setAttribute("aria-description", "Updated host hint");
    header.setAttribute("tabindex", "3");
    view.unmount();
    expect(header.getAttribute("aria-description")).toBe("Updated host hint");
    expect(header.tabIndex).toBe(3);
    expect(header.hasAttribute("role")).toBe(false);
    fireEvent.click(header);
    expect(openTab).not.toHaveBeenCalled();
  });

  it("does not accept late history from a previous thread", async () => {
    const { promise: pending, resolve: finish } = Promise.withResolvers<never>();
    const nextRoots = [root("run-new", "New reviewer")];
    const list = vi
      .fn(() => Promise.try(() => pending))
      .mockImplementationOnce(() => Promise.try(() => pending))
      .mockImplementationOnce(() => Promise.try(() => events(nextRoots) as never));
    const first = fixture();
    const { view, openTab } = await mount(
      roots,
      vi.fn(() => true),
      list,
    );
    const [{ signal }] = list.mock.calls[0] as unknown as [{ signal: AbortSignal }];
    await view.behavior.setComposerScope(threadScope("thread-2"));
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish(events() as never);
      await Promise.resolve();
    });
    fireEvent.click(first.header);
    expect(first.header.hasAttribute("role")).toBe(false);
    expect(openTab).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(2);
    first.card.remove();
    const next = fixture("singleton", nextRoots);
    await waitFor(() => expect(next.header.tabIndex).toBe(0));
    fireEvent.click(next.header);
    expect(openTab).toHaveBeenCalledWith({
      params: { rowId: (nextRoots[0] ?? missingValue("Expected nextRoots[0]")).id },
      tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
    });
  });

  it("does not let an older receiver disposal remove a newer owner", async () => {
    const { header } = fixture();
    const first = await mount();
    await waitFor(() => expect(header.tabIndex).toBe(0));
    const open = vi.fn(() => true);
    const customization =
      app.composerCustomizations.find((item) => item.id === "native-subagents-navigation") ??
      missingValue("Expected a non-null value");
    const options = {
      composer: {
        scope: threadScope("thread-2"),
        selection: { providerId: "pi-subagents" },
      },
      sdk: { threads: { events: { list: () => Promise.try(() => events() as never) } } },
      ...panelHandlers(open),
    } satisfies Parameters<typeof renderSlot>[2];
    const second = renderSlot(
      (customization.banners ?? missingValue("Expected customization.banners"))[0] ??
        missingValue("Expected a non-null value"),
      {},
      options,
    );
    await waitFor(() => expect(header.hasAttribute("role")).toBe(false));
    fireEvent.click(header);
    expect(first.openTab).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    first.view.unmount();
    await waitFor(() => expect(header.tabIndex).toBe(0));
    fireEvent.click(header);
    expect(open).toHaveBeenCalledTimes(1);
    second.unmount();
    expect(header.hasAttribute("role")).toBe(false);
  });

  it.each(["aggregate", "narrow"] as const)(
    "opens the %s overview before first expansion without a guessed root",
    async (shape) => {
      const { header, card } = fixture(shape, roots, false);
      const { openTab } = await mount();
      await waitFor(() => expect(header.getAttribute("aria-description")).toContain("Subagents"));
      expect(card.querySelector("#thread-background-commands-card-body span[title]")).toBeNull();
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(openTab).toHaveBeenCalledExactlyOnceWith({
        params: { overview: true },
        tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
      });
      fireEvent.click(header);
      expect(openTab.mock.calls[1]).toEqual(openTab.mock.calls[0]);
    },
  );

  it.each(["pi", "codex", ""])(
    "does not poll or decorate a different provider: %s",
    async (providerId) => {
      const { header, card } = fixture("narrow", roots, false);
      const original = card.outerHTML;
      const { list, openTab } = await mount(
        roots,
        vi.fn(() => true),
        vi.fn(() => Promise.try(() => events() as never)),
        providerId,
      );
      fireEvent.click(header);
      expect(list).not.toHaveBeenCalled();
      expect(openTab).not.toHaveBeenCalled();
      expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(false);
      expect(card.getAttribute("aria-label")).toBe("Background agents");
      expect(original).not.toContain("data-pi-subagents-navigation");
    },
  );

  it.each([
    ["aggregate", "foreign"],
    ["narrow", "foreign"],
    ["aggregate", "ambiguous"],
    ["narrow", "ambiguous"],
  ] as const)("leaves a %s card with %s exposed body identities untouched", async (shape, kind) => {
    const { card, header } = fixture(shape);
    const span =
      card.querySelector<HTMLSpanElement>("#thread-background-commands-card-body span[title]") ??
      missingValue("Expected a non-null value");
    let observations = roots;
    if (kind === "foreign") {
      span.title = "Foreign [foreign-run]";
      span.textContent = span.title;
    } else {
      const bodyRoot =
        shape === "aggregate"
          ? (roots[1] ?? missingValue("Expected roots[1]"))
          : (roots[0] ?? missingValue("Expected roots[0]"));
      observations = [
        ...roots,
        { ...bodyRoot, id: `other-session/${bodyRoot.runId}`, sessionId: "other-session" },
      ];
    }
    const original = card.outerHTML;
    const { openTab } = await mount(observations);
    await act(async () => {
      await Promise.resolve();
    });
    expect(card.outerHTML).toBe(original);
    fireEvent.click(header);
    expect(openTab).not.toHaveBeenCalled();
  });

  it.each([
    ["role", "note", "body"],
    ["type", "submit", "header"],
    ["aria-labelledby", "other-toggle", "body"],
    ["aria-expanded", "invalid", "header"],
  ] as const)(
    "removes lost bindings after %s changes without activation or refresh",
    async (name, value, target) => {
      const { card, header } = fixture("narrow");
      const { openTab, list } = await mount();
      await waitFor(() =>
        expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(true),
      );
      const element =
        target === "body"
          ? (card.querySelector<HTMLElement>("#thread-background-commands-card-body") ??
            missingValue("Expected a non-null value"))
          : header;
      element.setAttribute(name, value);
      await waitFor(() =>
        expect(Object.hasOwn(header.dataset, "piSubagentsNavigation")).toBe(false),
      );
      expect(header.hasAttribute("aria-description")).toBe(false);
      expect(element.getAttribute(name)).toBe(value);
      expect(openTab).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
    },
  );
});

describe.each([
  { label: "child", params: { rowId: "session/path/run-1" } },
  { label: "overview", params: { overview: true } },
] satisfies { label: string; params: SubagentsTabRequest["params"] }[])(
  "Subagents $label panel navigation",
  ({ params }) => {
    it.each([true, false])("preserves modern acceptance %s", (accepted) => {
      const request: SubagentsTabRequest = {
        params,
        tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
      };
      const panel = { openTab: vi.fn(() => accepted) };
      expect(openSubagentsTab(panel, request)).toBe(accepted);
      expect(panel.openTab).toHaveBeenCalledExactlyOnceWith({
        params,
        tab: { availability: "action", context: { kind: "thread" }, id: "subagents" },
      });
    });
  },
);
