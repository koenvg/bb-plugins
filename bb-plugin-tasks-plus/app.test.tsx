// @vitest-environment jsdom

import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";

const noop = () => undefined;

const app = await loadPluginApp(() => import("./app"));

afterEach(cleanup);

const Badge = () => {
  const badge = (
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")
  ).experimental_useBadge?.();
  return badge ? <output aria-label={badge.label}>{badge.count}</output> : null;
};

it("does not register the removed Orchestrator approval renderer", () => {
  expect(app.pendingInteractions.map(({ id }) => id)).not.toContain("orchestrator-run");
  expect(app.navPanels.map(({ id }) => id)).toContain("tasks");
  expect(app.tabs).toContainEqual(
    expect.objectContaining({
      availability: "action",
      context: { kind: "thread" },
      id: "task",
    }),
  );
});
it("registers inline Tasks navigation without a fixed Navigation pane", () => {
  expect(app.tabs.filter((tab) => tab.availability === "fixed")).toMatchObject([
    {
      availability: "fixed",
      context: { kind: "nav-panel", panelId: "tasks" },
      icon: "ListTodo",
      id: "ticket",
      layout: "flush",
      title: "Ticket",
    },
  ]);
  expect(app.navPanels[0]?.experimental_useBadge).toBeTypeOf("function");
});
describe("Tasks navigation badge data", () => {
  it("renders the durable open count and refreshes it on task changes", async () => {
    let openTaskCount = 123;
    const Accessory = Badge;
    expect(Accessory).toBeTypeOf("function");

    const slot = renderSlot(
      { component: Accessory ?? missingValue("Expected Accessory") },
      {},
      {
        rpc: {
          sidebarOpenTaskCount: () => ({ openTaskCount }),
        },
      },
    );

    expect(await slot.findByText("123")).toBeDefined();
    expect(slot.getByLabelText("123 open tasks").textContent).toBe("123");
    openTaskCount = 13;
    await slot.behavior.emitRealtime("tasks:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    });

    await waitFor(() => expect(slot.getByText("13")).toBeDefined());
    openTaskCount = 7;
    await slot.behavior.emitRealtime("projects:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
    });
    await waitFor(() => expect(slot.getByText("7")).toBeDefined());
    expect(
      slot.inspection.rpcCalls.filter(({ method }) => method === "sidebarOpenTaskCount"),
    ).toHaveLength(3);
  });

  it("hides the count when there are no open tasks", async () => {
    let openTaskCount = 0;
    const Accessory = Badge;

    const slot = renderSlot(
      { component: Accessory ?? missingValue("Expected Accessory") },
      {},
      {
        rpc: {
          sidebarOpenTaskCount: () => ({ openTaskCount }),
        },
      },
    );

    await waitFor(() =>
      expect(
        slot.inspection.rpcCalls.filter(({ method }) => method === "sidebarOpenTaskCount"),
      ).toHaveLength(1),
    );
    expect(slot.queryByText("0")).toBeNull();

    openTaskCount = 1;
    await slot.behavior.emitRealtime("tasks:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    });
    expect(await slot.findByText("1")).toBeDefined();

    openTaskCount = 0;
    await slot.behavior.emitRealtime("tasks:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    });
    await waitFor(() => expect(slot.queryByText("1")).toBeNull());
    expect(slot.queryByText("0")).toBeNull();
  });

  it("coalesces a burst of task changes into one trailing count refresh", async () => {
    let calls = 0;
    const { promise: firstRequest, resolve: resolveFirstRequest } = Promise.withResolvers<{
      openTaskCount: number;
    }>();
    const Accessory = Badge;

    const slot = renderSlot(
      { component: Accessory ?? missingValue("Expected Accessory") },
      {},
      {
        rpc: {
          sidebarOpenTaskCount: () => {
            calls += 1;
            return calls === 1 ? firstRequest : { openTaskCount: 13 };
          },
        },
      },
    );

    await waitFor(() => expect(calls).toBe(1));
    expect(slot.queryByRole("status")).toBeNull();
    await slot.behavior.emitRealtime("tasks:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    });
    await slot.behavior.emitRealtime("tasks:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT2",
    });
    await slot.behavior.emitRealtime("projects:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
    });
    expect(calls).toBe(1);

    await act(async () => {
      resolveFirstRequest?.({ openTaskCount: 12 });
      await firstRequest;
    });

    await waitFor(() => expect(calls).toBe(2));
    expect(await slot.findByText("13")).toBeDefined();
    expect(slot.getByLabelText("13 open tasks").textContent).toBe("13");
  });
});

it("blocks webhook actions until repaired and confirms only the selected deletion", async () => {
  const section =
    app.settingsSections.find(({ id }) => id === "webhooks") ??
    missingValue("Expected a non-null value");
  expect(section).toBeDefined();
  const first = { hasAuthorization: true, id: `wh_${"a".repeat(32)}`, scope: { kind: "global" } };
  const second = { hasAuthorization: false, id: `wh_${"b".repeat(32)}`, scope: { kind: "global" } };
  let blocked = true;
  let endpoints = [first, second];
  const slot = renderSlot(
    section,
    {},
    {
      rpc: {
        deleteWebhook: (input: unknown) => {
          endpoints = endpoints.filter((endpoint) => endpoint.id !== (input as { id: string }).id);
          return { endpoint: first, ok: true };
        },
        listWebhooks: () =>
          blocked ? { state: "blocked" } : { endpoints, state: "healthy", trackers: [] },
      },
    },
  );
  expect(await slot.findByText(/saved webhook configuration is invalid/iu)).toBeDefined();
  expect(slot.queryByRole("button", { name: "Add webhook" })).toBeNull();
  blocked = false;
  await slot.behavior.emitRealtime("webhooks:changed", {});
  await slot.findByText(first.id);
  const trigger = slot.getByRole("button", { name: `Delete All trackers webhook ${first.id}` });
  act(() => trigger.click());
  const dialog = slot.getByRole("dialog", { name: "Delete webhook?" });
  expect(dialog.textContent).toContain(first.id);
  expect(dialog.textContent).toContain("All trackers");
  const cancel = slot.getByRole("button", { name: "Cancel" });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  act(() => cancel.click());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(slot.inspection.rpcCalls.some(({ method }) => method === "deleteWebhook")).toBe(false);
  act(() => trigger.click());
  act(() => slot.getByRole("button", { name: "Delete webhook" }).click());
  await waitFor(() => expect(slot.queryByText(first.id)).toBeNull());
  expect(slot.getByText(second.id)).toBeDefined();
  expect(slot.inspection.rpcCalls.filter(({ method }) => method === "deleteWebhook")).toEqual([
    expect.objectContaining({ input: { id: first.id } }),
  ]);
});

it("renames only the selected duplicate, preserving the draft on error and restoring focus", async () => {
  let save: (result: unknown) => void = noop;
  const section =
    app.settingsSections.find(({ id }) => id === "webhooks") ??
    missingValue("Expected a non-null value");
  const endpoints = ["a", "b"].map((letter) => ({
    hasAuthorization: false,
    id: `wh_${letter.repeat(32)}`,
    name: "Release alerts",
    scope: { kind: "global" },
  }));
  const [first, second] = endpoints;
  const slot = renderSlot(
    section,
    {},
    {
      rpc: {
        listWebhooks: () => ({ endpoints, state: "healthy", trackers: [] }),
        renameWebhook: () =>
          (() => {
            const { promise, resolve } = Promise.withResolvers<unknown>();
            save = resolve;
            return promise;
          })(),
      },
    },
  );
  await slot.findByText((second ?? missingValue("Expected second")).id);
  expect(slot.getAllByText("Release alerts")).toHaveLength(2);
  const trigger = slot.getByRole("button", {
    name: `Rename All trackers webhook ${(second ?? missingValue("Expected second")).id}`,
  });
  act(() => trigger.click());
  const dialog = within(slot.getByRole("dialog", { name: "Rename webhook" }));
  expect(dialog.getByText((second ?? missingValue("Expected second")).id)).toBeDefined();
  expect(dialog.queryByText((first ?? missingValue("Expected first")).id)).toBeNull();
  const field = dialog.getByRole<HTMLInputElement>("textbox", { name: /Name/u });
  expect(field.value).toBe("Release alerts");
  expect(dialog.getAllByRole("textbox")).toHaveLength(1);
  fireEvent.change(field, { target: { value: "Discard me" } });
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(slot.inspection.rpcCalls.some(({ method }) => method === "renameWebhook")).toBe(false);

  act(() => trigger.click());
  const reopened = within(slot.getByRole("dialog", { name: "Rename webhook" }));
  const name = reopened.getByRole<HTMLInputElement>("textbox", { name: /Name/u });
  expect(name.value).toBe("Release alerts");
  fireEvent.change(name, { target: { value: "Release digest" } });
  fireEvent.click(reopened.getByRole("button", { name: "Save name" }));
  expect(reopened.getByRole("button", { name: "Saving…" })).toBeDefined();
  expect(slot.inspection.rpcCalls.filter(({ method }) => method === "renameWebhook")).toEqual([
    expect.objectContaining({
      input: { id: (second ?? missingValue("Expected second")).id, name: "Release digest" },
    }),
  ]);
  await act(() => Promise.try(() => save({ code: "storage_error", ok: false })));
  expect(reopened.getByRole("alert").textContent).toMatch(/Try again/u);
  expect(name.value).toBe("Release digest");
  fireEvent.click(reopened.getByRole("button", { name: "Save name" }));
  (second ?? missingValue("Expected second")).name = "Release digest";
  await act(() => Promise.try(() => save({ endpoint: second, ok: true })));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(slot.getByText("Release alerts")).toBeDefined();
  expect(slot.getByText("Release digest")).toBeDefined();
  expect(slot.queryByRole("dialog")).toBeNull();
});
