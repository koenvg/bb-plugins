import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskThreadLiveStatus } from "../db";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
export type ThreadActivity = Pick<SdkThread, "status" | "activeBackgroundAgentCount">;
type ActivityExecution = Exclude<TaskThreadLiveStatus, "completed">;

const executionByStatus = {
  __proto__: null,
  active: "working",
  error: "failed",
  idle: "idle",
  pending: "starting",
  starting: "starting",
  stopping: "working",
} satisfies Record<ThreadActivity["status"], ActivityExecution> & { __proto__: null };

export const projectThreadActivity = function projectThreadActivity(
  thread: ThreadActivity,
): ActivityExecution {
  const execution = executionByStatus[thread.status];
  if ((execution === "starting" || execution === "idle") && thread.activeBackgroundAgentCount > 0) {
    return "working";
  }
  return execution;
};
