import {
  definePluginApp,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { ChangesTab } from "./ui/changes-tab";
import {
  WorkspaceFiles,
  WorkspaceSummary,
  useWorkspaceSummaryVisible,
} from "./ui/workspace-summary";

export default definePluginApp((app) => {
  app.slots.experimental_threadContextSegment({
    details: WorkspaceFiles,
    group: experimental_THREAD_CONTEXT_SEGMENT_GROUPS.git,
    id: "workspace-changes",
    summary: WorkspaceSummary,
    title: "Workspace changes",
    useVisible: useWorkspaceSummaryVisible,
  });
  app.slots.experimental_tab({
    availability: "action",
    component: ChangesTab,
    context: { kind: "thread" },
    icon: "GitCompare",
    id: "changes",
    layout: "flush",
    title: "Changes",
  });
});
