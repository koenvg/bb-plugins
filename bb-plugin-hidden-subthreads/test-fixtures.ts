import type { PluginProvidersState, PluginSidebarThread } from "@get-bb/plugin-sdk/app";

type ProviderRecord = PluginProvidersState["providers"][number];

export const makeProvider = (
  overrides: Partial<ProviderRecord> & Pick<ProviderRecord, "displayName" | "id">,
): ProviderRecord => ({
  available: true,
  capabilities: {
    modelCatalogScope: "host",
    permissionModes: ["auto"],
    supportsFork: true,
    supportsNativeUserQuestion: false,
    supportsServiceTier: false,
    supportsSessionRewind: false,
    supportsThreadArchive: true,
    supportsThreadRename: true,
  },
  completedTurnDisplay: "collapse",
  composerActions: [],
  logoUrl: null,
  maintenance: { health: false, installation: false, usage: false },
  pluginId: "builtin",
  ...overrides,
});

export const makeThread = (overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread => {
  const id = overrides.id ?? "thr_parent01";
  return {
    activity: { backgroundAgents: 0, backgroundCommands: 0, planMode: 0, workflows: 0 },
    archivedAt: overrides.isArchived ? 200 : null,
    createdAt: 100,
    displayTitle: overrides.title ?? "Parent thread",
    environment: null,
    hasPendingInteraction: false,
    host: null,
    href: `/projects/proj_1/threads/${id}`,
    id,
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
    projectId: "proj_1",
    providerId: "claude-code",
    queuedWork: "none",
    runtimeStatus: overrides.status ?? "idle",
    sectionId: null,
    sourceThreadId: null,
    status: "idle",
    title: "Parent thread",
    titleFallback: null,
    updatedAt: 200,
    ...overrides,
  };
};
