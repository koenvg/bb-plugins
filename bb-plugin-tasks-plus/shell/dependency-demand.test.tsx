// @vitest-environment jsdom
import { fireEvent, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { rpcInput } from "../test-fixtures.js";
import {
  acceptNavigation,
  row,
  setup,
  tasks,
  registerWorkspaceTestLifecycle,
} from "./browse-workspace.test-support.js";

registerWorkspaceTestLifecycle();

it("keeps catalog reads out of native Ticket navigation and shares picker demand", async () => {
  let catalogReads = 0;
  const slot = setup("all?task=TSK-1", {
    listTasks: (raw) => {
      const input = rpcInput(raw);
      if (input.parentTaskId) {
        return { nextCursor: null, tasks: [] };
      }
      if (Object.keys(input).every((key) => key === "limit" || key === "cursor")) {
        catalogReads += 1;
      }
      return { nextCursor: null, tasks };
    },
  });
  await slot.findByRole("textbox", { name: "Task title" });
  await Array.fromAsync([2, 3, 1], async (number) => {
    fireEvent.click(row(slot, number));
    await acceptNavigation(slot);
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
        "value",
        `Title ${number}`,
      ),
    );
  });
  expect(catalogReads).toBe(0);
  fireEvent.click(slot.getByRole("button", { name: "Add blocker" }));
  await slot.findByRole("option", { name: /TSK-2/u });
  expect(catalogReads).toBe(1);
  fireEvent.keyDown(slot.getByRole("combobox"), { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("combobox")).toBeNull());
  fireEvent.click(slot.getByRole("button", { name: "Add blocked task" }));
  await slot.findByRole("option", { name: /TSK-3/u });
  expect(catalogReads).toBe(1);
});
