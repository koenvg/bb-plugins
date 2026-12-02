// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { makeAttachment, rpcInput } from "../test-fixtures.js";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  panelSize,
  setup,
  row,
  select,
  registerWorkspaceTestLifecycle,
  edit,
  tasks,
  project,
  deferred,
  Panel,
  acceptNavigation,
} from "./browse-workspace.test-support.js";
import { storeListPreference } from "../views/list/list-preference.js";
import { browsePreference } from "./browse-preference.js";

registerWorkspaceTestLifecycle();

const observePanel = function observePanel() {
  const callbacks = new Map<Element, ResizeObserverCallback>();
  const unobserve = (element: Element) => {
    callbacks.delete(element);
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private onResize: ResizeObserverCallback;
      constructor(onResize: ResizeObserverCallback) {
        this.onResize = onResize;
      }
      observe(element: Element) {
        callbacks.set(element, this.onResize);
      }
      unobserve = unobserve;
      disconnect = vi.fn();
    },
  );
  return async (width: number) => {
    panelSize.width = width;
    await act(() =>
      Promise.try(() => {
        for (const [element, onResize] of callbacks) {
          if (element.tagName === "MAIN") {
            onResize([], {} as ResizeObserver);
          }
        }
      }),
    );
  };
};

const hostTab = async function hostTab(
  slot: ReturnType<typeof setup>,
  subPath: string,
  visible: boolean,
) {
  slot.lifecycle.rerender(<Panel subPath={subPath} ticketVisible={visible} />);
  await act(async () => {});
};

describe("host-controlled Ticket presentation", () => {
  it("retains project filters, sort, expansion and list scroll across host tab closure and resize", async () => {
    const resize = observePanel();
    storeListPreference(`project:${project.id}`, {
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: ["todo"] },
      sort: "priority",
    });
    const child = {
      ...(tasks[2] ?? missingValue("Expected tasks[2]")),
      parentTaskId: (tasks[0] ?? missingValue("Expected tasks[0]")).id,
    };
    const path = `${project.id}?view=list&task=TSK-3`;
    const slot = setup(`${project.id}?view=list`, {
      getTaskByKey: () => ({ task: child }),
      listTasks: (raw) => ({
        nextCursor: null,
        tasks: rpcInput(raw).parentTaskId ? [child] : [tasks[0], tasks[1], child],
      }),
    });
    await slot.findByRole("button", { name: "Collapse subtasks of TSK-1" });
    fireEvent.click(slot.getByRole("button", { name: "Collapse subtasks of TSK-1" }));
    fireEvent.click(slot.getByRole("button", { name: "Expand subtasks of TSK-1" }));
    const list = slot.getByRole("region", { name: "Ticket list" });
    const scroll =
      list.querySelector<HTMLElement>("[data-list-scroll]") ??
      missingValue("Expected a non-null value");
    Object.defineProperty(scroll, "scrollHeight", { value: 1400 });
    Object.defineProperty(scroll, "clientHeight", { value: 500 });
    scroll.scrollTop = 215;
    fireEvent.scroll(scroll);
    const filterState = () => [
      within(list).getByRole("button", { name: /^Status/u }).textContent,
      within(list).getByRole("button", { name: /^Sort/u }).textContent,
    ];
    const filters = filterState();
    await select(slot, 3);
    await hostTab(slot, path, false);
    await resize(320);
    await hostTab(slot, path, true);
    await resize(1000);
    expect(slot.getByRole("region", { name: "Ticket list" })).toBe(list);
    expect(scroll.scrollTop).toBe(215);
    expect(row(slot, 3).getAttribute("aria-current")).toBe("true");
    expect(
      slot
        .getByRole("button", { name: "Collapse subtasks of TSK-1" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(filterState()).toEqual(filters);
    expect(
      [...list.querySelectorAll<HTMLElement>("[data-task-key]")].map((el) => el.dataset.taskKey),
    ).toEqual(["TSK-1", "TSK-3", "TSK-2"]);
    expect(browsePreference().load()).toEqual({
      kind: "project",
      projectId: project.id,
    });
    expect(slot.inspection.navigateCalls).toHaveLength(1);
  });

  it("restores native detail scroll after parked DOM loses its scroll geometry", async () => {
    const path = "all?task=TSK-1";
    const slot = setup(path);
    await slot.findByRole("textbox", { name: "Task title" });
    const detail = slot.getByRole("region", { name: "Selected ticket" });
    detail.scrollTop = 93;
    fireEvent.scroll(detail);
    await hostTab(slot, path, false);
    // Chrome resets this offset when the portal moves under hidden parking.
    detail.scrollTop = 0;
    fireEvent.scroll(detail);
    await hostTab(slot, path, true);
    expect(slot.getByRole("region", { name: "Selected ticket" })).toBe(detail);
    expect(detail.scrollTop).toBe(93);
  });
  it("keeps title, description and saved files when the host unmounts Ticket", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const file = makeAttachment((tasks[0] ?? missingValue("Expected tasks[0]")).id);
    const saved = deferred<unknown>();
    const slot = setup("all?task=TSK-1", {
      listAttachments: () => ({ attachments: [file] }),
      updateTask: () => saved.promise,
    });
    const title = await slot.findByRole("textbox", { name: "Task title" });
    const description = slot.container.querySelector(".tiptap");
    fireEvent.change(title, { target: { value: "Unblurred A" } });
    await edit(slot, "Description draft");
    await hostTab(slot, "all?task=TSK-1", false);
    expect(slot.queryByRole("textbox", { name: "Task title" })).toBeNull();
    await hostTab(slot, "all?task=TSK-1", true);
    expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
    expect(title).toHaveProperty("value", "Unblurred A");
    expect(slot.container.querySelector(".tiptap")).toBe(description);
    expect(description?.textContent).toBe("Description draft");
    expect(slot.getByText("a.txt")).toBeTruthy();
    expect(
      slot.inspection.rpcCalls.filter((c) => ["createComment", "delegate"].includes(c.method)),
    ).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await act(() =>
      Promise.try(() =>
        saved.resolve({
          ok: true,
          task: { ...tasks[0], description: "Description draft", title: "Unblurred A" },
        }),
      ),
    );
  });

  it("does not lose a pending originating save when the host closes Ticket", async () => {
    const saved = deferred<unknown>();
    const slot = setup("all?task=TSK-1", { updateTask: () => saved.promise });
    await slot.findByRole("textbox", { name: "Task title" });
    await edit(slot, "Save before changing tickets");
    fireEvent.click(row(slot, 2));
    await hostTab(slot, "all?task=TSK-1", false);
    expect(row(slot, 1).getAttribute("aria-current")).toBe("true");
    expect(slot.inspection.navigateCalls).toEqual([]);
    await act(() => Promise.try(() => saved.resolve({ ok: true, task: tasks[0] })));
    await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(1));
    await acceptNavigation(slot);
    const byRole = await slot.findByRole("textbox", { name: "Task title" });
    expect(byRole).toHaveProperty("value", "Title 2");
    expect(
      slot.inspection.rpcCalls.filter((c) => c.method === "updateTask").map((c) => c.input),
    ).toEqual([
      {
        description: "Save before changing tickets",
        taskId: (tasks[0] ?? missingValue("Expected tasks[0]")).id,
      },
    ]);
  });

  it("does not reopen a closed host panel on refresh or steal another pane's focus", async () => {
    const resize = observePanel();
    const slot = setup("all?task=TSK-1");
    await slot.findByRole("textbox", { name: "Task title" });
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    const opens = slot.inspection.experimental_panelCalls.length;
    await hostTab(slot, "all?task=TSK-1", false);
    await resize(600);
    await slot.behavior.emitRealtime("tasks:changed", {});
    expect(slot.inspection.experimental_panelCalls).toHaveLength(opens);
    expect(document.activeElement).toBe(outside);
    fireEvent.keyDown(outside, { key: "j" });
    expect(slot.inspection.navigateCalls).toEqual([]);
    await hostTab(slot, "all?task=TSK-1", true);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("returns focus with Escape without clearing selection or scrolling the list", async () => {
    const slot = setup("all?task=TSK-1");
    await slot.findByRole("textbox", { name: "Task title" });
    const list = slot.getByRole("region", { name: "Ticket list" });
    const scroll =
      list.querySelector<HTMLElement>("[data-list-scroll]") ??
      missingValue("Expected a non-null value");
    scroll.scrollTop = 170;
    fireEvent.scroll(scroll);
    const selected = row(slot, 1);
    const focus = vi.spyOn(selected, "focus");
    const detail = slot.getByRole("region", { name: "Selected ticket" });
    detail.focus();
    fireEvent.keyDown(detail, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(scroll.scrollTop).toBe(170);
    expect(selected.getAttribute("aria-current")).toBe("true");
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("leaves layout and drawer ownership to BB at every main-pane width", async () => {
    const resize = observePanel();
    const slot = setup("all?task=TSK-1");
    const title = await slot.findByRole("textbox", { name: "Task title" });
    const list = slot.getByRole("region", { name: "Ticket list" });
    title.focus();
    await Array.fromAsync([880, 600, 320, 1000], async (width) => {
      await resize(width);
      expect(list.hidden).toBe(false);
      expect(list.style.width).toBe("");
      expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
      expect(document.activeElement).toBe(title);
      expect(slot.queryByRole("button", { name: "Back to list" })).toBeNull();
    });
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.container.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
  });
});
