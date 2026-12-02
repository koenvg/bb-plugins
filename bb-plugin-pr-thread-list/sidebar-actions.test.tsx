// @vitest-environment jsdom
import type { PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { thread } from "./fixtures";
import { useThreadListActions } from "./sidebar-actions";

afterEach(cleanup);

const DeleteControl = () => {
  const actions = useThreadListActions(thread());
  const [error, setError] = useState("");
  return (
    <>
      <button
        type="button"
        onClick={async () => {
          try {
            await actions.requestDelete();
          } catch (captureError) {
            setError(captureError instanceof Error ? captureError.message : String(captureError));
          }
        }}
      >
        Delete
      </button>
      <span role="alert">{error}</span>
    </>
  );
};

it.each(["missing", "disabled"])("does not invoke %s native delete actions", async (state) => {
  const run = vi.fn(async () => {});
  const slot = renderSlot(
    { component: DeleteControl },
    {},
    {
      threadActions: () =>
        state === "missing"
          ? []
          : [
              {
                action: { disabled: true, icon: "Trash2", label: "Delete", run },
                group: "lifecycle",
                key: "bb--core/delete",
                pluginId: "bb--core",
              },
            ],
    },
  );
  fireEvent.click(slot.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(slot.getByRole("alert").textContent).toContain("unavailable"));
  expect(run).not.toHaveBeenCalled();

  expect(slot.inspection.sdkCalls).toEqual([]);
});

it("delegates deletion to the row-bound host action, not a direct SDK mutation", async () => {
  const run = vi.fn(async () => {});
  const resolve = vi.fn((_target: PluginThreadActionTarget) => [
    {
      action: { icon: "Trash2" as const, label: "Delete", run },
      group: "lifecycle",
      key: "bb--core/delete",
      pluginId: "bb--core",
    },
  ]);
  const slot = renderSlot({ component: DeleteControl }, {}, { threadActions: resolve });
  fireEvent.click(slot.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(resolve.mock.calls[0]?.[0]).toMatchObject({ id: "t1", projectId: "p1" });
  expect(slot.inspection.sdkCalls).toEqual([]);
});
