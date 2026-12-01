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

const render = function render(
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
      cancel: handlers.cancel ?? (() => Promise.resolve(undefined)),
      interaction: {
        createdAt: 0,
        expiresAt: null,
        id: "pint_test",
        payload: payload as never,
        threadId: "thr_test",
        title: "Allow access?",
      },
      submit: handlers.submit ?? (() => Promise.resolve(undefined)),
    },
  );
};

describe("pi extension ui interaction", () => {
  it("keeps the full question and successful submission locked", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const title = "Long question ".repeat(30);
    const view = render(
      { fullTitle: title, method: "input", placeholder: "answer", requestId: "ui-long" },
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
    const view = render({ method: "input", prefill: "answer", requestId: "ui-retry" }, { submit });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() =>
      expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("submits the chosen option label for a select dialog", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render(
      { method: "select", options: ["Allow once", "Deny"], requestId: "ui-1" },
      { submit },
    );
    fireEvent.click(view.getByText("Allow once"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("Allow once"));
  });

  it("keeps submit disabled until a select option is chosen", () => {
    const view = render({
      method: "select",
      options: ["A", "B"],
      requestId: "ui-1",
    });
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByText("B"));
    expect((view.getByText("Submit") as HTMLButtonElement).disabled).toBe(false);
  });

  it("submits a boolean for a confirm dialog", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render(
      { message: "This modifies files.", method: "confirm", requestId: "ui-2" },
      { submit },
    );
    expect(view.getByText("This modifies files.")).toBeDefined();
    fireEvent.click(view.getByText("No"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(false));
  });

  it("submits typed text for an input dialog", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render(
      { method: "input", placeholder: "type here", requestId: "ui-3" },
      { submit },
    );
    fireEvent.change(view.getByPlaceholderText("type here"), {
      target: { value: "hello" },
    });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("hello"));
  });

  it("renders editor prefill and submits the edited text", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render({ method: "editor", prefill: "line one", requestId: "ui-4" }, { submit });
    const editor =
      view.container.querySelector("textarea") ?? missingValue("Expected a non-null value");
    fireEvent.change(editor, { target: { value: "line one\nline two" } });
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("line one\nline two"));
  });

  it("renders the unwrapped payload the host passes to plugin components", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render(
      {
        method: "select",
        options: ["Allow once", "Keep blocked"],
        requestId: "ui-1",
      },
      { submit },
    );
    fireEvent.click(view.getByText("Allow once"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("Allow once"));
  });

  it("still renders the wrapped stored-payload shape for robustness", async () => {
    const submit = vi.fn(() => Promise.resolve(undefined));
    const view = render(
      undefined,
      { submit },
      {
        data: { method: "select", options: ["A"], requestId: "ui-1" },
        kind: PI_EXTENSION_UI_KIND,
        title: "Allow access?",
      },
    );
    fireEvent.click(view.getByText("A"));
    fireEvent.click(view.getByText("Submit"));
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith("A"));
  });

  it("offers cancel for an unrenderable payload", async () => {
    const cancel = vi.fn(() => Promise.resolve(undefined));
    const view = render({ broken: true }, { cancel });
    expect(view.getByText(/could not be displayed/)).toBeDefined();
    fireEvent.click(view.getByText("Cancel"));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it("offers cancel for a rendered dialog", async () => {
    const cancel = vi.fn(() => Promise.resolve(undefined));
    const view = render({ method: "select", options: ["A"], requestId: "ui-1" }, { cancel });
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
  expect(tab).toMatchObject({ icon: "Users", id: "subagents", title: "Subagents" });
  if (!tab) {
    throw new Error("Subagents thread action tab is missing");
  }
  const list = vi.fn<PluginBrowserBbSdk["threads"]["events"]["list"]>(() =>
    Promise.try(() => [
      {
        createdAt: 1,
        data: {
          kind: "pi-subagents-provider/pi-subagents-view",
          payload: {
            availability: "available",
            kind: "pi-subagents-view",
            omitted: 0,
            reason: "",
            rows: [
              {
                capture: { capturedAt: 1, finalOutput: "Review accepted", status: "captured" },
                generation: 1,
                id: "child-1",
                incomplete: false,
                kind: "subagent",
                label: "Reviewer",
                observedAt: 1,
                runId: "run-1",
                sessionId: "pi-owned",
                source: "background",
                state: "complete",
              },
            ],
            updatedAt: 1,
            version: 1,
          },
          providerThreadId: "pi-owned",
        },
        id: "event-1",
        scope: { kind: "thread" },
        seq: 1,
        threadId: "owned-thread",
        type: "thread/extensionState/updated",
      },
    ]),
  );
  const scrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    const panelProps = {
      environment: null,
      params: { rowId: "child-1" },
      threadId: "owned-thread",
    };
    const view = renderSlot(tab, panelProps, { sdk: { threads: { events: { list } } } });
    const byRole = await view.findByRole("article", { name: "Child detail" });
    expect(byRole.textContent).toContain("Review accepted");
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
