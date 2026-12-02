// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { fireEvent, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TaskDependencyRef } from "../shared/contract.js";
import { rpcInput } from "../test-fixtures.js";
import {
  panelSize,
  project,
  setup,
  tasks,
  registerWorkspaceTestLifecycle,
} from "./browse-workspace.test-support.js";

const { join } = path;

registerWorkspaceTestLifecycle();

// Captures actual component markup for an isolated browser + built-CSS inspection.
// This is not an installed-host or hydrated browser fixture.
const capture = function capture(slot: ReturnType<typeof setup>, width: number, pane: string) {
  const directory = process.env.TASKS_LAYOUT_CAPTURE;
  if (!directory) {
    return;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `panel-${width}-${pane}.html`), slot.container.innerHTML);
  writeFileSync(
    join(directory, "editor.css"),
    document.querySelector("[data-bb-tasks-editor-styles]")?.textContent ?? "",
  );
};

describe("responsive browse markup", () => {
  it.each([1000, 880, 600, 320])(
    "retains long titles, nested identity and important metadata at %ipx",
    async (width) => {
      panelSize.width = width;
      const otherTasks = Array.from({ length: 14 }, (_, n) => ({
        ...(tasks[1] ?? missingValue("Expected tasks[1]")),
        id: `sample-${n}`,
        key: `TSK-${n + 4}`,
        number: n + 4,
        title: "Check compact browsing, independent scrolling, and safe editor transitions",
      }));
      const blockers: TaskDependencyRef[] = otherTasks
        .slice(0, 2)
        .map(({ id, key, title, status }) => ({ id, key, status, title }));
      const parent = {
        ...(tasks[0] ?? missingValue("Expected tasks[0]")),
        blocked: true,
        blockedBy: blockers,
        description:
          "## Keep your place\n\nThe list and the full editor stay mounted on resize. Back to list returns to the same selected row without submitting a comment.\n\n- Pending edits remain owned by this ticket\n- List filters, sort, and expansion stay in place",
        dueDate: "2026-10-15",
        labelIds: ["label"],
        openBlockedCount: 1,
        openBlockerCount: 2,
        priority: "high" as const,
        title:
          "Preserve a long ticket title and important browsing context without losing task-owned drafts",
      };
      const child = {
        ...(tasks[2] ?? missingValue("Expected tasks[2]")),
        blocked: true,
        blockedBy: [
          { id: parent.id, key: parent.key, status: parent.status, title: parent.title },
        ] satisfies TaskDependencyRef[],
        openBlockerCount: 1,
        parentTaskId: parent.id,
        title: "Nested task with a long title that still needs readable identity and metadata",
      };
      const sample = [parent, child, ...otherTasks];
      const slot = setup("all?task=TSK-1", {
        getTask: () => ({ task: parent }),
        getTaskByKey: () => ({ task: parent }),
        listLabels: () => ({
          labels: [
            {
              color: "var(--primary)",
              id: "label",
              name: "ready-for-agent",
              projectId: project.id,
            },
          ],
        }),
        listTasks: (raw) => ({
          nextCursor: null,
          tasks: rpcInput(raw).parentTaskId ? [child] : sample,
        }),
      });
      await slot.findByRole("textbox", { name: "Task title" });
      capture(slot, width, "detail");
      fireEvent.click(slot.getByRole("button", { name: "Expand subtasks of TSK-1" }));
      const list = slot.getByRole("region", { name: "Ticket list" });
      expect(
        within(list)
          .getByRole("button", { name: `Open TSK-1: ${parent.title}` })
          .getAttribute("aria-current"),
      ).toBe("true");
      expect(
        within(list).getByRole("button", {
          name: `Open TSK-3: ${child.title}`,
        }),
      ).toBeTruthy();
      expect(within(list).getByText("Blocked by 2 tasks").textContent).toBe("Blocked by 2 tasks");
      expect(within(list).getByText("Blocks 1 task").textContent).toBe("Blocks 1 task");
      expect(within(list).getByText("Blocked by 1 task").textContent).toBe("Blocked by 1 task");
      expect(within(list).queryByText("ready-for-agent")).toBeNull();
      capture(slot, width, "list");
    },
  );
});
