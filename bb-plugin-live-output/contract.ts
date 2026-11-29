import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { graphSeconds } from "./timing";

const count = z.number().finite().nonnegative();
const sampleSchema = z
  .object({
    rawBytesPerSecond: count,
    second: z.number().int(),
    smoothBytesPerSecond: count,
  })
  .strict();
export const failureHistoryLimit = 20;
const failureDiagnosticSchema = z
  .object({
    at: count,
    category: z.enum(["timeout", "aborted", "invalid-response", "read-error"]),
    operation: z.enum(["threads.list", "threads.get", "threads.events.list"]),
  })
  .strict();
const contributorSchema = z
  .object({
    archived: z.boolean(),
    hidden: z.boolean(),
    id: z.string(),
    lastAt: count,
    parentThreadId: z.string().nullable(),
    providerId: z.string().max(200),
    rawBytesPerSecond: count,
    smoothBytesPerSecond: count,
    title: z.string().max(200),
  })
  .strict();
export const snapshotSchema = z
  .object({
    at: count,
    backlog: count,
    capacityLimited: z.boolean(),
    contributors: z.array(contributorSchema).max(10),
    coverage: z.enum(["starting", "live", "degraded"]),
    deltas: count,
    failures: count,
    rawBytesPerSecond: count,
    recentFailures: z.array(failureDiagnosticSchema).max(failureHistoryLimit),
    samples: z.array(sampleSchema).length(graphSeconds),
    smoothBytesPerSecond: count,
    startedAt: count,
    streamingThreads: count,
    threadsDiscovered: count,
    totalBytes: count,
  })
  .strict();
export type OutputSnapshot = z.infer<typeof snapshotSchema>;
export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: snapshotSchema },
});
