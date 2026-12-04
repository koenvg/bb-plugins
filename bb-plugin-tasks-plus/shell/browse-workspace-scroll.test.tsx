// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { TASK_STATUSES } from "../shared/contract.js";
import { DEFAULT_LIST_PREFERENCE, storeListPreference } from "../views/list/list-preference.js";
import {
  listScrollScopeKey,
  readListScroll,
  writeListScroll,
} from "../views/list/scroll-restoration.js";
import { rpcInput } from "../test-fixtures.js";
import {
  deferred,
  panel,
  setup,
  tasks,
  registerWorkspaceTestLifecycle,
} from "./browse-workspace.test-support.js";

registerWorkspaceTestLifecycle();
const TasksPage = panel.component;
const records = TASK_STATUSES.map((status, index) => ({
  ...(tasks[0] ?? missingValue("Expected tasks[0]")),
  id: `scroll-task-${index}`,
  key: `TSK-${index + 1}`,
  number: index + 1,
  status,
}));
const rpc = {
  getTaskByKey: (raw: unknown) => ({
    task: records.find((task) => task.key === rpcInput(raw).taskKey) ?? null,
  }),
  listTasks: (raw: unknown) => ({
    nextCursor: null,
    tasks: rpcInput(raw).parentTaskId ? [] : records,
  }),
};
const scopeKey = listScrollScopeKey({
  activeOnly: false,
  filters: DEFAULT_LIST_PREFERENCE.filters,
  projectId: null,
  sort: "manual",
});
const scrollContainer = (page: ReturnType<typeof setup>) =>
  page.container.querySelector<HTMLDivElement>("[data-list-scroll]") ??
  missingValue("Expected a non-null value");
let viewportHeight = 100;
beforeEach(() => {
  viewportHeight = 100;
  writeListScroll(scopeKey, 70);
  // jsdom has no layout. Simulate geometry at the browser boundary from actual
  // rendered controls/rows and the workspace's real hidden ancestor.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function scrollHeight(
    this: HTMLElement,
  ) {
    if (!Object.hasOwn(this.dataset, "listScroll") || this.closest("[hidden]")) {
      return 0;
    }
    return (
      this.querySelectorAll("[data-status-group-header]").length * 44 +
      this.querySelectorAll("[data-task-key]").length * 34
    );
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function clientHeight(
    this: HTMLElement,
  ) {
    return Object.hasOwn(this.dataset, "listScroll") && !this.closest("[hidden]")
      ? viewportHeight
      : 0;
  });
});

it.each([
  { expectedOffset: 56, name: "keeps the clamped offset", userScroll: false },
  { expectedOffset: 25, name: "keeps the user's later scroll offset", userScroll: true },
])(
  "restores only after late pages settle and $name when the list grows",
  async ({ userScroll, expectedOffset }) => {
    storeListPreference("all", DEFAULT_LIST_PREFERENCE);
    const latePage = deferred<ReturnType<typeof rpc.listTasks>>();
    const loadLatePage = vi.fn(() => latePage.promise);
    let refreshing = false;
    const page = setup("all", {
      ...rpc,
      listTasks: (raw) => {
        const input = rpcInput(raw);
        if (input.parentTaskId || refreshing) {
          return rpc.listTasks(raw);
        }
        return input.cursor ? loadLatePage() : { nextCursor: "next", tasks: records.slice(0, 1) };
      },
    });
    await waitFor(() => expect(loadLatePage).toHaveBeenCalled());
    const scroll = scrollContainer(page);
    expect(scroll.scrollTop).toBe(0);
    expect(page.container.querySelector("[data-task-key]")).toBeNull();
    expect(readListScroll(scopeKey)).toBe(70);

    await act(() =>
      Promise.try(() => latePage.resolve({ nextCursor: null, tasks: records.slice(1, 2) })),
    );
    expect(page.container.querySelectorAll("[data-task-key]")).toHaveLength(2);
    expect(scroll.scrollTop).toBe(56);

    if (userScroll) {
      scroll.scrollTop = 25;
      fireEvent.scroll(scroll);
    }
    refreshing = true;
    await page.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() => expect(page.container.querySelectorAll("[data-task-key]")).toHaveLength(6));
    expect(scroll.scrollTop).toBe(expectedOffset);
    if (userScroll) {
      page.lifecycle.unmount();
      expect(readListScroll(scopeKey)).toBe(expectedOffset);
    }
  },
);

const registerScrollTests = (collapsed: boolean) => {
  it(`preserves ${collapsed ? "header-only" : "row-containing"} workspace scroll after hidden recovery events and unmount, then restores visible return`, async () => {
    storeListPreference("all", {
      ...DEFAULT_LIST_PREFERENCE,
      collapsedStatuses: collapsed ? [...TASK_STATUSES] : [],
    });
    const page = setup("all", rpc, { nativeTab: false, openTab: () => false });
    await waitFor(() => expect(scrollContainer(page).scrollTop).toBe(70));
    expect(page.container.querySelectorAll("[data-task-key]")).toHaveLength(collapsed ? 0 : 6);
    // Deliver an accepted selected route while BB declines the native Ticket tab.
    // This drives the real workspace recovery composition, not ListView props.
    page.lifecycle.rerender(<TasksPage subPath="all?task=TSK-2" />);
    await page.findByText(/couldn't open the Ticket pane/u);
    const scroll = scrollContainer(page);
    expect(scroll.closest('[aria-label="Ticket list"]')?.hasAttribute("hidden")).toBe(true);
    expect(scroll.closest('[aria-label="Ticket list"]')?.hasAttribute("inert")).toBe(true);
    await act(async () => {
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<undefined>();
        try {
          requestAnimationFrame(() => resolve(undefined));
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
    });
    expect(readListScroll(scopeKey)).toBe(70);
    // Also unmount before a second event can reach an animation frame.
    act(() => {
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
    });
    page.lifecycle.unmount();
    expect(readListScroll(scopeKey)).toBe(70);
    const returned = setup("all", rpc, { nativeTab: false });
    await waitFor(() => expect(scrollContainer(returned).scrollTop).toBe(70));
    expect(returned.getByRole("region", { name: "Ticket list" }).hasAttribute("hidden")).toBe(
      false,
    );
    expect(returned.container.querySelectorAll("[data-task-key]")).toHaveLength(collapsed ? 0 : 6);
  });

  it(`clamps ${collapsed ? "header-only" : "row-containing"} scroll on visible return from mounted workspace recovery`, async () => {
    storeListPreference("all", {
      ...DEFAULT_LIST_PREFERENCE,
      collapsedStatuses: collapsed ? [...TASK_STATUSES] : [],
    });
    const page = setup("all", rpc, { nativeTab: false, openTab: () => false });
    await waitFor(() => expect(scrollContainer(page).scrollTop).toBe(70));
    page.lifecycle.rerender(<TasksPage subPath="all?task=TSK-2" />);
    await page.findByText(/couldn't open the Ticket pane/u);
    const scroll = scrollContainer(page);
    expect(scroll.closest("[hidden]")).not.toBeNull();
    act(() => {
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
    });
    // Six 44 px headers give 264 px. Six rows add 204 px. The resized
    // viewport leaves a literal 34 px or 38 px range for the returned layout.
    viewportHeight = collapsed ? 230 : 430;
    page.lifecycle.rerender(<TasksPage subPath="all" />);
    await waitFor(() =>
      expect(page.getByRole("region", { name: "Ticket list" }).hasAttribute("hidden")).toBe(false),
    );
    await waitFor(() => expect(scroll.scrollTop).toBe(collapsed ? 34 : 38));
    expect(page.container.querySelectorAll("[data-task-key]")).toHaveLength(collapsed ? 0 : 6);
    expect(page.queryByText(/couldn't open the Ticket pane/u)).toBeNull();
  });
};
for (const collapsed of [true, false]) {
  registerScrollTests(collapsed);
}
