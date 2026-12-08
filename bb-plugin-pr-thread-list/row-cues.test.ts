import { describe, expect, it } from "vitest";
import type { PluginSidebarThread, PluginSidebarThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { thread } from "./fixtures";
import {
  describeIndicator,
  isActive,
  isBusy,
  isRunningRowStatus,
  isSettled,
  relativeTime,
  rowState,
  workItems,
} from "./row-cues";

describe("thread indicator", () => {
  it("keeps the host's attention label and distinguishes runtime/queued state", () => {
    expect(
      describeIndicator(
        thread({ indicator: "waiting-for-input", indicatorLabel: "Thread needs user input" }),
      ),
    ).toBe("Thread needs user input");
    expect(describeIndicator(thread({ indicator: "runtime", runtimeStatus: "active" }))).toBe(
      "Thread active",
    );
    expect(describeIndicator(thread({ indicator: "queued-waiting", queuedWork: "waiting" }))).toBe(
      "Queued message waiting",
    );
  });
  it("uses a safe fallback for new host indicator kinds", () => {
    expect(
      describeIndicator(thread({ indicator: "future-kind" as PluginSidebarThread["indicator"] })),
    ).toBe("Thread status: idle");
  });
  it("formats elapsed time in the largest whole unit", () => {
    const now = 10 * 365 * 86_400_000;
    expect(relativeTime(now - 20_000, now)).toBe("now");
    expect(relativeTime(now + 5000, now)).toBe("now");
    expect(relativeTime(now - 25 * 60_000, now)).toBe("25m");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3h");
    expect(relativeTime(now - 6 * 86_400_000, now)).toBe("6d");
    expect(relativeTime(now - 20 * 86_400_000, now)).toBe("2w");
    expect(relativeTime(now - 800 * 86_400_000, now)).toBe("2y");
  });
  it("states what the thread is doing, with a raised hand above live work", () => {
    expect(rowState(thread({ hasPendingInteraction: true, status: "active" }), false)).toEqual({
      label: "Needs you",
      title: "Thread needs user input",
      tone: "danger",
    });
    expect(rowState(thread({ indicator: "unread-error" }), false)).toMatchObject({
      label: "Failed",
      tone: "danger",
    });
    expect(rowState(thread({ queuedWork: "failed" }), false)).toMatchObject({
      label: "Not sent",
      tone: "danger",
    });
    expect(rowState(thread({ runtimeStatus: "active", status: "active" }), false)).toEqual({
      label: "Working",
      title: "Thread active",
      tone: "live",
    });
    expect(rowState(thread({ indicator: "plan-mode" }), false)).toEqual({
      label: "Planning",
      title: "Plan mode",
      tone: "live",
    });
    expect(
      rowState(
        thread({
          activity: {
            backgroundAgents: 0,
            backgroundCommands: 0,
            planMode: 0,
            workflows: 1,
          },
        }),
        false,
      ),
    ).toMatchObject({ label: "Background", tone: "live" });
    expect(rowState(thread({ indicator: "draft" }), false)).toMatchObject({
      label: "Draft",
      tone: "muted",
    });
    expect(rowState(thread(), true)).toEqual({
      label: "Draft",
      title: "Unsent draft",
      tone: "muted",
    });
    expect(rowState(thread({ indicator: "unread-success", isUnread: true }), false)).toBeNull();
    expect(rowState(thread(), false)).toBeNull();
  });
  it("lists queued and background work as icon items", () => {
    expect(
      workItems(
        thread({
          activity: {
            backgroundAgents: 1,
            backgroundCommands: 3,
            planMode: 1,
            workflows: 2,
          },
          queuedWork: "failed",
        }),
      ),
    ).toEqual([
      {
        error: true,
        icon: "AlertCircle",
        key: "queued",
        text: "Not sent",
        title: "Queued message failed",
      },
      { error: false, icon: "Workflow", key: "workflows", text: "2", title: "2 workflows" },
      { error: false, icon: "Bot", key: "agents", text: "1", title: "1 background agent" },
      {
        error: false,
        icon: "Terminal",
        key: "commands",
        text: "3",
        title: "3 background commands",
      },
      { error: false, icon: "ListTodo", key: "plan", text: "Plan", title: "Plan mode" },
    ]);
    expect(workItems(thread({ queuedWork: "waiting" }))).toEqual([
      {
        error: false,
        icon: "Clock",
        key: "queued",
        text: "Queued",
        title: "Queued message waiting",
      },
    ]);
    expect(workItems(thread())).toEqual([]);
  });
});

const activity = {
  backgroundAgents: 1,
  backgroundCommands: 0,
  planMode: 0,
  workflows: 0,
};

describe("isActive", () => {
  it.each<[string, Partial<PluginSidebarThread>, boolean]>([
    ["runs", { status: "active" }, true],
    ["has background work", { activity }, true],
    ["has a queued message", { queuedWork: "waiting" }, true],
    ["waits for an approval", { hasPendingInteraction: true }, true],
    ["has an unread error", { indicator: "unread-error", isUnread: true }, true],
    ["only has unread output", { indicator: "unread-success", isUnread: true }, false],
    ["is idle", {}, false],
  ])("a thread that %s is active: %s", (_name, overrides, active) => {
    expect(isActive(thread(overrides))).toBe(active);
  });
});

describe("plugin row status", () => {
  const runningStatus: PluginSidebarThreadRowStatus = {
    icon: "Bot",
    label: "1 hidden subthread running",
    tone: "running",
  };

  it("marks an idle thread busy, active, unsettled, and live when rowStatus is running", () => {
    const idle = thread();
    expect(isRunningRowStatus(runningStatus)).toBe(true);
    expect(isBusy(idle, runningStatus)).toBe(true);
    expect(isActive(idle, runningStatus)).toBe(true);
    expect(isSettled(idle, runningStatus)).toBe(false);
    expect(rowState(idle, false, runningStatus)).toEqual({
      label: "Working",
      title: "1 hidden subthread running",
      tone: "live",
    });
    expect(
      rowState(thread({ indicator: "unread-success", isUnread: true }), true, runningStatus),
    ).toEqual({
      label: "Working",
      title: "1 hidden subthread running",
      tone: "live",
    });
    expect(
      rowState(thread({ runtimeStatus: "active", status: "active" }), false, runningStatus),
    ).toEqual({
      label: "Working",
      title: "Thread active",
      tone: "live",
    });
  });

  it.each<[string, PluginSidebarThreadRowStatus]>([
    ["default", { icon: "Clock", label: "Scheduled", tone: "default" }],
    ["success", { icon: "Check", label: "Done", tone: "success" }],
    ["omitted tone", { icon: "Clock", label: "Scheduled" }],
  ])("does not treat a %s rowStatus as running work", (_name, status) => {
    const idle = thread();
    expect(isRunningRowStatus(status)).toBe(false);
    expect(isBusy(idle, status)).toBe(false);
    expect(isActive(idle, status)).toBe(false);
    expect(isSettled(idle, status)).toBe(true);
    expect(rowState(idle, false, status)).toBeNull();
  });

  it("shows an error rowStatus as Needs you without making the thread busy", () => {
    const errorStatus: PluginSidebarThreadRowStatus = {
      icon: "Hand",
      label: "BETTY run needs a decision",
      tone: "error",
    };
    const idle = thread();
    expect(isRunningRowStatus(errorStatus)).toBe(false);
    expect(isBusy(idle, errorStatus)).toBe(false);
    expect(rowState(idle, true, errorStatus)).toEqual({
      label: "Needs you",
      title: "BETTY run needs a decision",
      tone: "danger",
    });
    expect(rowState(thread({ indicator: "unread-error" }), false, errorStatus)).toMatchObject({
      label: "Failed",
      tone: "danger",
    });
  });

  it.each<[string, Partial<PluginSidebarThread>, string]>([
    ["waiting for input", { indicator: "waiting-for-input" }, "Needs you"],
    ["unread error", { indicator: "unread-error" }, "Failed"],
    ["queued failure", { indicator: "queued-failed", queuedWork: "failed" }, "Not sent"],
  ])("keeps %s ahead of a running rowStatus", (_name, overrides, label) => {
    expect(rowState(thread(overrides), false, runningStatus)).toMatchObject({
      label,
      tone: "danger",
    });
  });
});
