import type { PluginSidebarThread, PluginSidebarProject } from "@get-bb/plugin-sdk/app";

export const project: PluginSidebarProject = {
  href: "/projects/p1",
  id: "p1",
  isPersonal: false,
  name: "Sample project",
  settingsHref: "/projects/p1/settings",
};

export const thread = function thread(
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return {
    activity: { backgroundAgents: 0, backgroundCommands: 0, planMode: 0, workflows: 0 },
    archivedAt: overrides.isArchived ? 200 : null,
    createdAt: 100,
    displayTitle: "Prepare release",
    environment: null,
    experimental_statusChangedAt: 200,
    experimental_workEnvironmentIds: [],
    hasPendingInteraction: false,
    host: null,
    href: "/projects/p1/threads/t1",
    id: "t1",
    indicator: "none",
    indicatorLabel: null,
    isArchived: false,
    isHidden: false,
    isPinned: false,
    isUnread: false,
    lastReadAt: null,
    latestAttentionAt: 200,
    lifecycleOwnerThreadId: null,
    originKind: null,
    originPluginId: null,
    parentNotifications: "auto",
    parentThreadId: null,
    pinSortKey: null,
    pinnedAt: overrides.isPinned ? 100 : null,
    projectId: "p1",
    providerId: "pi",
    queuedWork: "none",
    runtimeStatus: "idle",
    sectionId: null,
    sourceThreadId: null,
    status: "idle",
    title: "Prepare release",
    titleFallback: null,
    updatedAt: 200,
    ...overrides,
  };
};

export const snoozeSnapshot = function snoozeSnapshot(
  snoozes: Record<string, number> = {},
  groups?: Record<string, string>,
) {
  return {
    groups: groups ?? Object.fromEntries(Object.keys(snoozes).map((id) => [id, `group:${id}`])),
    snoozes,
  };
};

export const archivedReady = {
  fetchNextPage: () => Promise.resolve(),
  hasNextPage: false,
  isFetchNextPageError: false,
  isFetchingNextPage: false,
  status: "ready" as const,
};
