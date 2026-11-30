import { describe, expect, it } from "vitest";
import { aggregateTaskStats } from "./task-stats.js";
import type { StatsTaskInput } from "./task-stats.js";

const projects = [
  { color: "blue", id: "a", name: "Alpha" },
  { color: "green", id: "b", name: "Beta" },
];

const task = function task(
  id: string,
  milliseconds: number,
  extra: Partial<StatsTaskInput> = {},
): StatsTaskInput {
  return {
    id,
    key: `A-${id}`,
    priority: "none",
    projectId: "a",
    status: "done",
    title: id,
    transitions: [
      { changedAt: new Date(0).toISOString(), fromStatus: "todo", id: 1, toStatus: "in_progress" },
      {
        changedAt: new Date(milliseconds).toISOString(),
        fromStatus: "in_progress",
        id: 2,
        toStatus: "done",
      },
    ],
    ...extra,
  };
};

describe("task statistics", () => {
  it.each([
    [[], { averageMs: null, count: 0, medianMs: null }],
    [[0], { averageMs: 0, count: 1, medianMs: 0 }],
    [[12], { averageMs: 12, count: 1, medianMs: 12 }],
    [[2, 10, 3], { averageMs: 5, count: 3, medianMs: 3 }],
    [[1, 3, 7, 13], { averageMs: 6, count: 4, medianMs: 5 }],
  ])("computes literal measures for %j", (values, expected) => {
    expect(
      aggregateTaskStats(
        values.map((value, index) => task(`${index}`, value)),
        projects,
      ).summary,
    ).toEqual(expected);
  });

  it("partitions by calculator eligibility and disclosure never changes aggregates", () => {
    const interrupted = task("interrupted", 100, {
      transitions: [
        {
          changedAt: new Date(0).toISOString(),
          fromStatus: "todo",
          id: 1,
          toStatus: "in_progress",
        },
        {
          changedAt: new Date(20).toISOString(),
          fromStatus: "in_progress",
          id: 2,
          toStatus: "todo",
        },
        { changedAt: new Date(100).toISOString(), fromStatus: "todo", id: 3, toStatus: "done" },
      ],
    });
    const inputs = [
      task("counted", 10),
      interrupted,
      task("canceled", 200, { status: "canceled" }),
      task("unfinished", 30, { status: "in_review" }),
      task("missing", 0, { transitions: [] }),
    ];
    const hidden = aggregateTaskStats(inputs, projects);
    const shown = aggregateTaskStats(inputs, projects, true);
    expect(hidden).toMatchObject({
      canceledCount: 1,
      interrupted: { count: 1 },
      summary: { averageMs: 10, count: 1, medianMs: 10 },
      unavailableCompletedCount: 1,
    });
    expect(hidden.interrupted.tasks).toBeUndefined();
    expect(shown.interrupted.tasks).toEqual([
      {
        id: "interrupted",
        key: "A-interrupted",
        milliseconds: 100,
        priority: "none",
        projectId: "a",
        title: "interrupted",
      },
    ]);
    expect({ ...shown, interrupted: hidden.interrupted }).toEqual(hidden);
    expect(hidden.slowest.map((row) => row.id)).toEqual(["counted"]);
  });

  it("returns only compact project metadata even when callers pass full projects", () => {
    const fullProjects = projects.map((project) => ({
      ...project,
      nextTaskNumber: 123,
      prefix: "PRIVATE",
    }));
    expect(aggregateTaskStats([task("one", 4)], fullProjects).byProject).toEqual([
      { averageMs: 4, color: "blue", count: 1, id: "a", medianMs: 4, name: "Alpha" },
      { averageMs: null, color: "green", count: 0, id: "b", medianMs: null, name: "Beta" },
    ]);
  });

  it("uses current project and priority, retains empty priorities, and ranks five with ID ties", () => {
    const result = aggregateTaskStats(
      [
        task("f", 8),
        task("e", 8),
        task("d", 8),
        task("c", 8),
        task("b", 8),
        task("a", 8, { priority: "urgent", projectId: "b" }),
        task("g", 0, { priority: "high" }),
      ],
      projects,
    );
    expect(result.summary).toEqual({ averageMs: 48 / 7, count: 7, medianMs: 8 });
    expect(result.slowest.map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.byProject).toEqual([
      { ...projects[0], averageMs: 40 / 6, count: 6, medianMs: 8 },
      { ...projects[1], averageMs: 8, count: 1, medianMs: 8 },
    ]);
    expect(result.byPriority).toEqual([
      { averageMs: 8, count: 1, medianMs: 8, priority: "urgent" },
      { averageMs: 0, count: 1, medianMs: 0, priority: "high" },
      { averageMs: null, count: 0, medianMs: null, priority: "medium" },
      { averageMs: null, count: 0, medianMs: null, priority: "low" },
      { averageMs: 8, count: 5, medianMs: 8, priority: "none" },
    ]);
  });
});
