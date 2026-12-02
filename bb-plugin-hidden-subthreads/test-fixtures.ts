import type { PluginProvidersState } from "@get-bb/plugin-sdk/app";
import type { ServerThread, ThreadRecord } from "./model";

type ProviderInfo = PluginProvidersState["providers"][number];

export const makeThreadRecord = (overrides: Partial<ThreadRecord> = {}): ThreadRecord => {
  const id = overrides.id ?? "thr_thread0001";
  return {
    createdAt: 100,
    id,
    isArchived: false,
    isHidden: false,
    parentThreadId: null,
    projectId: "proj_1",
    providerId: "claude-code",
    runtimeStatus: overrides.status ?? "idle",
    status: "idle",
    title: "Thread title",
    titleFallback: null,
    ...overrides,
  };
};

export const makeServerThread = (overrides: Partial<ServerThread> = {}): ServerThread => {
  const id = overrides.id ?? "thr_thread0001";
  const status = overrides.status ?? "idle";
  return {
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    archivedAt: null,
    createdAt: 100,
    deletedAt: null,
    environmentBranchName: null,
    environmentHostId: null,
    environmentId: null,
    environmentIsWorktree: null,
    environmentName: null,
    environmentPath: null,
    environmentProviderId: null,
    environmentWorkspaceDisplayKind: "managed-worktree",
    hasPendingInteraction: false,
    id,
    lastReadAt: null,
    latestAttentionAt: 100,
    lifecycleOwnerThreadId: null,
    originKind: null,
    originPluginId: null,
    parentNotifications: "off",
    parentThreadId: null,
    pinSortKey: null,
    pinnedAt: null,
    projectId: "proj_1",
    providerId: "claude-code",
    queuedWork: "none",
    runtime: { displayStatus: status },
    sectionId: null,
    sourceThreadId: null,
    status,
    title: "Thread title",
    titleFallback: null,
    updatedAt: 200,
    visibility: "visible",
    ...overrides,
  };
};

export const makeProvider = (overrides: Partial<ProviderInfo> = {}): ProviderInfo => ({
  available: true,
  completedTurnDisplay: "collapse",
  capabilities: {
    modelCatalogScope: "host",
    permissionModes: ["auto", "full", "accept-edits"],
    supportsFork: true,
    supportsNativeUserQuestion: true,
    supportsServiceTier: false,
    supportsSessionRewind: false,
    supportsThreadArchive: true,
    supportsThreadRename: true,
  },
  composerActions: [],
  displayName: "Claude Code",
  family: "claude-code",
  id: "claude-code",
  logoUrl: null,
  maintenance: { health: false, installation: false, usage: false },
  pluginId: "provider-claude-code",
  reasoningLevels: [],
  serviceTiers: [],
  ...overrides,
});
