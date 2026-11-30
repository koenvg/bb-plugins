import type { Project } from "../shared/contract.js";
import type { StatsTaskInput } from "../shared/task-stats.js";
import { makeTask } from "../test-fixtures.js";

export const statsProjects: Project[] = [
  {
    color: "#a89bc8",
    createdAt: "2026-01-01T00:00:00Z",
    folderId: null,
    id: "01HZZZZZZZZZZZZZZZZZZZZZP1",
    linkedBbProjectId: null,
    name: "Developer tools",
    nextTaskNumber: 9,
    prefix: "DEV",
  },
  {
    color: "#a89bc8",
    createdAt: "2026-01-01T00:00:00Z",
    folderId: null,
    id: "01HZZZZZZZZZZZZZZZZZZZZZP2",
    linkedBbProjectId: null,
    name: "Website",
    nextTaskNumber: 9,
    prefix: "WEB",
  },
  {
    color: "#a89bc8",
    createdAt: "2026-01-01T00:00:00Z",
    folderId: null,
    id: "01HZZZZZZZZZZZZZZZZZZZZZP3",
    linkedBbProjectId: null,
    name: "Research and development experiments",
    nextTaskNumber: 9,
    prefix: "LAB",
  },
];

export const statsInputs: StatsTaskInput[] = (
  [
    [0, "Keep keyboard focus when switching between task details", 56, "high"],
    [0, "Keep keyboard focus when switching between task details", 32, "medium"],
    [0, "Make the command palette usable with a keyboard", 16, "urgent"],
    [0, "Keep the project switcher stable while projects load", 8, "low"],
    [1, "Make the account menu usable with a keyboard", 80, "high"],
    [1, "Keep the navigation stable while account details load", 48, "low"],
    [1, "Read the project description before starting work", 24, "medium"],
    [1, "Check the empty state with no tasks", 4, "medium"],
    [2, "Show a useful message when no sample tasks exist", 36, "medium"],
    [2, "Document the startup prompt for the local development environment", 12, "low"],
  ] satisfies [number, string, number, StatsTaskInput["priority"]][]
).map(([projectIndex, title, hours, priority], index) => {
  const project = requireFixture(statsProjects[projectIndex], "statsProjects[projectIndex]");
  return {
    id: `01HZZZZZZZZZZZZZZZZZZZ${String(index).padStart(4, "0")}`,
    key: `${project.prefix}-${index + 1}`,
    priority,
    projectId: project.id,
    status: "done",
    title,
    transitions: [
      { changedAt: "2026-01-01T00:00:00.000Z", fromStatus: "todo", id: 1, toStatus: "in_progress" },
      {
        changedAt: new Date(Date.parse("2026-01-01T00:00:00Z") + hours * 3600000).toISOString(),
        fromStatus: "in_progress",
        id: 2,
        toStatus: "done",
      },
    ],
  };
});

export const interruptedInputs: StatsTaskInput[] = [
  {
    ...requireFixture(statsInputs[0], "statsInputs[0]"),
    id: "01HZZZZZZZZZZZZZZZZZZZ0100",
    key: "DEV-11",
    title: "Move task attachments into the detail panel",
    transitions: [
      { changedAt: "2026-01-01T00:00:00.000Z", fromStatus: "todo", id: 1, toStatus: "in_progress" },
      {
        changedAt: "2026-01-02T00:00:00.000Z",
        fromStatus: "in_progress",
        id: 2,
        toStatus: "backlog",
      },
      { changedAt: "2026-01-08T08:00:00.000Z", fromStatus: "backlog", id: 3, toStatus: "done" },
    ],
  },
];

export const canceledInput: StatsTaskInput = {
  ...requireFixture(statsInputs[0], "statsInputs[0]"),
  id: "01HZZZZZZZZZZZZZZZZZZZ0101",
  key: "DEV-12",
  status: "canceled",
  title: "Canceled task",
};

export function statsDetailTasks(inputs = statsInputs) {
  return inputs.map((input, index) =>
    makeTask({
      description: "Synthetic Stats fixture task.",
      id: input.id,
      key: input.key,
      number: index + 1,
      priority: input.priority,
      projectId: input.projectId,
      status: input.status,
      title: input.title,
    }),
  );
}

function requireFixture<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Missing fixture value: ${label}`);
  return value;
}
