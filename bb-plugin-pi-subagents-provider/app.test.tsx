// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalTabRegistration } from "@get-bb/plugin-sdk/app";
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PI_EXTENSION_UI_KIND } from "./src/extension-ui-contract.js";

const app = await loadPluginApp(() => import("./app"));

afterEach(cleanup);

function render(
  data: unknown,
  handlers: {
    submit?: (value: unknown) => Promise<void>;
    cancel?: () => Promise<void>;
  } = {},
  payload: unknown = data,
) {
  return renderSlot(
    app.pendingInteractions[0] ?? missingValue("Expected app.pendingInteractions[0]"),
    {
      interaction: {
        id: "pint_test",
        threadId: "thr_test",
        title: "Allow access?",
        payload: payload as never,
        createdAt: 0,
        expiresAt: null,
      },
      submit: handlers.submit ?? (async () => undefined),
      cancel: handlers.cancel ?? (async () => undefined),
    },
  );
}

describe("pi extension ui interaction", () => {
  it("keeps the full question and successful submission locked", async () => {
    const submit = vi.fn(async () => undefined);
    const title = "Long question ".repeat(30);
    const view = render(
      { requestId: "ui-long", method: "input", fullTitle: title, placeholder: "answer" },
      { submit },
    );
    expect(view.getByText(title.trim())).toBeDefined();
    fireEvent.change(view.getByPlaceholderText("answer"), { target: { value: "yes" } });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("yes"));
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByText("Submit"));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("allows retry after a failed submission", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new Error("try again"))
      .mockResolvedValue(undefined);
    const view = render({ requestId: "ui-retry", method: "input", prefill: "answer" }, { submit });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() =>
      expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("submits the chosen option label for a select dialog", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render(
      { requestId: "ui-1", method: "select", options: ["Allow once", "Deny"] },
      { submit },
    );
    fireEvent.click(view.getByText("Allow once"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("Allow once"));
  });

  it("keeps submit disabled until a select option is chosen", () => {
    const view = render({
      requestId: "ui-1",
      method: "select",
      options: ["A", "B"],
    });
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByText("B"));
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(false);
  });

  it("submits a boolean for a confirm dialog", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render(
      { requestId: "ui-2", method: "confirm", message: "This modifies files." },
      { submit },
    );
    expect(view.getByText("This modifies files.")).toBeDefined();
    fireEvent.click(view.getByText("No"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(false));
  });

  it("submits typed text for an input dialog", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render(
      { requestId: "ui-3", method: "input", placeholder: "type here" },
      { submit },
    );
    fireEvent.change(view.getByPlaceholderText("type here"), {
      target: { value: "hello" },
    });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("hello"));
  });

  it("renders editor prefill and submits the edited text", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render({ requestId: "ui-4", method: "editor", prefill: "line one" }, { submit });
    const editor =
      view.container.querySelector("textarea") ?? missingValue("Expected a non-null value");
    fireEvent.change(editor, { target: { value: "line one\nline two" } });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("line one\nline two"));
  });

  it("renders the unwrapped payload the host passes to plugin components", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render(
      {
        requestId: "ui-1",
        method: "select",
        options: ["Allow once", "Keep blocked"],
      },
      { submit },
    );
    fireEvent.click(view.getByText("Allow once"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("Allow once"));
  });

  it("still renders the wrapped stored-payload shape for robustness", async () => {
    const submit = vi.fn(async () => undefined);
    const view = render(
      undefined,
      { submit },
      {
        kind: PI_EXTENSION_UI_KIND,
        title: "Allow access?",
        data: { requestId: "ui-1", method: "select", options: ["A"] },
      },
    );
    fireEvent.click(view.getByText("A"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("A"));
  });

  it("offers cancel for an unrenderable payload", async () => {
    const cancel = vi.fn(async () => undefined);
    const view = render({ broken: true }, { cancel });
    expect(view.getByText(/could not be displayed/)).toBeDefined();
    fireEvent.click(view.getByText("Cancel"));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it("offers cancel for a rendered dialog", async () => {
    const cancel = vi.fn(async () => undefined);
    const view = render({ requestId: "ui-1", method: "select", options: ["A"] }, { cancel });
    fireEvent.click(view.getByText("Cancel"));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });
});

it("reports read-only subagent support and installed acceptance limits without controls", () => {
  const view = renderSlot(
    app.settingsSections.find((slot) => slot.id === "subagent-support") ??
      missingValue("Expected a non-null value"),
    {},
  );
  expect(view.getByText(/Open the Subagents tab/)).toBeDefined();
  expect(view.getByText(/Ordinary Pi work remains available/)).toBeDefined();
  expect(view.queryByRole("button")).toBeNull();
});

it("registers a thread action tab that restores the requested captured child", async () => {
  const tab = app.tabs.find(
    (
      slot,
    ): slot is Extract<
      ExperimentalTabRegistration,
      { context: { kind: "thread" }; availability: "action" }
    > =>
      slot.id === "subagents" && slot.context.kind === "thread" && slot.availability === "action",
  );
  expect(tab).toMatchObject({ id: "subagents", title: "Subagents", icon: "Users" });
  if (!tab) {
    throw new Error("Subagents thread action tab is missing");
  }
  const list = vi.fn<PluginBrowserBbSdk["threads"]["events"]["list"]>(async () => [
    {
      id: "event-1",
      scope: { kind: "thread" },
      threadId: "owned-thread",
      seq: 1,
      createdAt: 1,
      type: "thread/extensionState/updated",
      data: {
        providerThreadId: "pi-owned",
        kind: "pi-subagents-provider/pi-subagents-view",
        payload: {
          kind: "pi-subagents-view",
          version: 1,
          updatedAt: 1,
          availability: "available",
          reason: "",
          omitted: 0,
          rows: [
            {
              id: "child-1",
              runId: "run-1",
              sessionId: "pi-owned",
              generation: 1,
              source: "background",
              kind: "subagent",
              label: "Reviewer",
              state: "complete",
              incomplete: false,
              observedAt: 1,
              capture: { status: "captured", capturedAt: 1, finalOutput: "Review accepted" },
            },
          ],
        },
      },
    },
  ]);
  const scrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    const panelProps = {
      threadId: "owned-thread",
      params: { rowId: "child-1" },
      environment: null,
    };
    const view = renderSlot(tab, panelProps, { sdk: { threads: { events: { list } } } });
    expect((await view.findByRole("article", { name: "Child detail" })).textContent).toContain(
      "Review accepted",
    );
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "owned-thread",
        types: ["thread/extensionState/updated"],
      }),
    );
  } finally {
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
  }
});
