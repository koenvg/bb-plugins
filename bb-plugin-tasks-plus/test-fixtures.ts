import type { SingleTask } from "./shared/contract.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const requireFixture = function requireFixture<T>(
  value: T | null | undefined,
  label: string,
): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing fixture value: ${label}`);
  }
  return value;
};
export const mockPrStatusRpc = function mockPrStatusRpc(
  lookup: (input: { environmentId: string }) => Promise<unknown>,
): BbPluginApi["sdk"]["plugins"]["callRpc"] {
  return async ({ pluginId, method, input, outputSchema }) => {
    if (pluginId !== "bb--github-pr-status" || method !== "pullRequests") {
      throw new Error(`Unexpected plugin RPC ${pluginId}.${method}`);
    }
    const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
    const results = await Promise.all(
      keys.map(async (environmentId) => {
        if (keys.length === 1) {
          return [environmentId, await lookup({ environmentId })] as const;
        }
        try {
          return [environmentId, await lookup({ environmentId })] as const;
        } catch (error) {
          return [
            environmentId,
            {
              message: error instanceof Error ? error.message : String(error),
              outcome: "unavailable",
            },
          ] as const;
        }
      }),
    );
    return outputSchema.parse(Object.fromEntries(results));
  };
};

export const makeTask = function makeTask(overrides: Partial<SingleTask> = {}): SingleTask {
  return {
    createdAt: "2026-07-15T00:00:00.000Z",
    createdByThreadId: null,
    description: "",
    dueDate: null,
    duration: {
      interrupted: false,
      kind: "unavailable",
      reason: "missing-start",
      statisticsEligible: false,
    },
    id: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    key: "TSK-1",
    labelIds: [],
    number: 1,
    parentTaskId: null,
    position: 0,
    priority: "none",
    projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1",
    status: "todo",
    title: "Test task",
    updatedAt: "2026-07-15T00:00:00.000Z",
    ...overrides,
  };
};

export const makeAttachment = function makeAttachment(taskId: string, fileName = "a.txt") {
  return {
    createdAt: "2026-07-15T00:00:00.000Z",
    fileName,
    id: "01HZZZZZZZZZZZZZZZZZZZZZA1",
    isImage: false,
    mime: "text/plain",
    sizeBytes: 1,
    taskId,
  };
};

export const rpcInput = function rpcInput(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`expected an RPC input object, got ${JSON.stringify(input)}`);
  }
  return Object.fromEntries(Object.entries(input));
};
