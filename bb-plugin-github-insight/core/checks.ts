import { z } from "zod";
import { checkFailure, checkFailureSchema } from "./failure";
import type { Annotation } from "./failure";

export const checkRunNodeSchema = z.object({
  __typename: z.literal("CheckRun"),
  checkSuite: z.object({
    workflowRun: z
      .object({
        databaseId: z.number(),
        workflow: z.object({ databaseId: z.number() }),
      })
      .nullable(),
  }),
  conclusion: z
    .enum([
      "ACTION_REQUIRED",
      "CANCELLED",
      "FAILURE",
      "NEUTRAL",
      "SKIPPED",
      "STALE",
      "STARTUP_FAILURE",
      "SUCCESS",
      "TIMED_OUT",
    ])
    .nullable(),
  databaseId: z.number(),
  detailsUrl: z.string().nullable(),
  id: z.string(),
  isRequired: z.boolean(),
  name: z.string(),
  startedAt: z.string().nullable(),
  status: z.enum(["COMPLETED", "IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"]),
  summary: z.string().nullable(),
  title: z.string().nullable(),
});
export type CheckRunNode = z.infer<typeof checkRunNodeSchema>;

export const statusContextNodeSchema = z.object({
  __typename: z.literal("StatusContext"),
  context: z.string(),
  createdAt: z.string(),
  description: z.string().nullable(),
  isRequired: z.boolean(),
  state: z.enum(["ERROR", "EXPECTED", "FAILURE", "PENDING", "SUCCESS"]),
  targetUrl: z.string().nullable(),
});
export type StatusContextNode = z.infer<typeof statusContextNodeSchema>;

export type CheckNode = CheckRunNode | StatusContextNode;

export const checkStatusSchema = z.enum([
  "failed",
  "waiting",
  "running",
  "cancelled",
  "passed",
  "skipped",
]);
export type CheckStatus = z.infer<typeof checkStatusSchema>;

export const checkSchema = z.object({
  failure: checkFailureSchema.nullable(),
  name: z.string(),
  required: z.boolean(),
  status: checkStatusSchema,
  url: z.string().nullable(),
});
export type Check = z.infer<typeof checkSchema>;

const CONCLUSION_STATUS: Record<NonNullable<CheckRunNode["conclusion"]>, CheckStatus> = {
  ACTION_REQUIRED: "failed",
  CANCELLED: "cancelled",
  FAILURE: "failed",
  NEUTRAL: "skipped",
  SKIPPED: "skipped",
  STALE: "cancelled",
  STARTUP_FAILURE: "failed",
  SUCCESS: "passed",
  TIMED_OUT: "failed",
};

const CONTEXT_STATE_STATUS: Record<StatusContextNode["state"], CheckStatus> = {
  ERROR: "failed",
  EXPECTED: "running",
  FAILURE: "failed",
  PENDING: "running",
  SUCCESS: "passed",
};

export const mapCheckRunStatus = function mapCheckRunStatus(
  status: CheckRunNode["status"],
  conclusion: CheckRunNode["conclusion"],
): CheckStatus {
  if (status !== "COMPLETED" || conclusion === null) {
    return "running";
  }
  return CONCLUSION_STATUS[conclusion];
};

export const mapStatusContextState = function mapStatusContextState(
  state: StatusContextNode["state"],
): CheckStatus {
  return CONTEXT_STATE_STATUS[state];
};

const FAILING_STATUSES: ReadonlySet<CheckStatus> = new Set(["failed", "cancelled"]);

const NOT_STARTED = Number.POSITIVE_INFINITY;

export interface CheckCandidate {
  name: string;
  source: "check_run" | "status";
  status: CheckStatus;
  url: string | null;
  runId: string | null;
  required: boolean;
  reasonTexts: readonly (string | null)[];
  recency: readonly [time: number, tieBreak: number];
  workflowRun: { runId: number; workflowId: number } | null;
}

const toCandidate = function toCandidate(node: CheckNode): CheckCandidate {
  if (node.__typename === "CheckRun") {
    return {
      name: node.name,
      reasonTexts: [node.title, node.summary],
      recency: [
        node.startedAt === null ? NOT_STARTED : Date.parse(node.startedAt),
        node.databaseId,
      ],
      required: node.isRequired,
      runId: node.id,
      source: "check_run",
      status: mapCheckRunStatus(node.status, node.conclusion),
      url: node.detailsUrl,
      workflowRun:
        node.checkSuite.workflowRun === null
          ? null
          : {
              runId: node.checkSuite.workflowRun.databaseId,
              workflowId: node.checkSuite.workflowRun.workflow.databaseId,
            },
    };
  }
  return {
    name: node.context,
    // A status context has no annotations, so its description can come first.
    reasonTexts: [node.description],
    recency: [Date.parse(node.createdAt), 0],
    required: node.isRequired,
    runId: null,
    source: "status",
    status: mapStatusContextState(node.state),
    url: node.targetUrl,
    workflowRun: null,
  };
};

const isNewer = function isNewer(candidate: CheckCandidate, current: CheckCandidate): boolean {
  const [candidateTime, candidateTieBreak] = candidate.recency;
  const [currentTime, currentTieBreak] = current.recency;
  if (candidateTime !== currentTime) {
    return candidateTime > currentTime;
  }
  return candidateTieBreak > currentTieBreak;
};

// Concurrency can cancel the run GitHub numbered last, and the replacing run
// can rename its jobs (matrix suffixes) or not have started them yet.
const isSuperseded = function isSuperseded(
  candidate: CheckCandidate,
  candidates: readonly CheckCandidate[],
): boolean {
  const run = candidate.workflowRun;
  if (candidate.status !== "cancelled" || run === null) {
    return false;
  }
  return candidates.some(
    (other) =>
      other.workflowRun !== null &&
      other.workflowRun.workflowId === run.workflowId &&
      other.workflowRun.runId !== run.runId &&
      other.recency[0] > candidate.recency[0],
  );
};

export const latestCheckCandidates = function latestCheckCandidates(
  nodes: readonly CheckNode[],
): CheckCandidate[] {
  const all = nodes.map(toCandidate);
  const newestByName = new Map<string, Map<CheckCandidate["source"], CheckCandidate>>();
  for (const candidate of all.filter((each) => !isSuperseded(each, all))) {
    const newestBySource =
      newestByName.get(candidate.name) ?? new Map<CheckCandidate["source"], CheckCandidate>();
    const current = newestBySource.get(candidate.source);
    // A newer attempt can start before an older one, or not have started yet.
    const newer =
      current === undefined ||
      (candidate.source === "check_run"
        ? candidate.recency[1] > current.recency[1]
        : isNewer(candidate, current));
    if (newer) {
      newestBySource.set(candidate.source, candidate);
    }
    newestByName.set(candidate.name, newestBySource);
  }
  const selected: CheckCandidate[] = [];
  for (const newestBySource of newestByName.values()) {
    let newest: CheckCandidate | undefined;
    for (const candidate of newestBySource.values()) {
      if (newest === undefined || isNewer(candidate, newest)) {
        newest = candidate;
      }
    }
    if (newest !== undefined) {
      selected.push(newest);
    }
  }
  return selected;
};

export const QUIET_STATUS_MS = 3 * 60_000;

// GitHub has no state for "waits for a person", so a pending commit status that
// stops updating after every check run is done is taken as waiting for the user.
export const markWaitingStatuses = function markWaitingStatuses(
  candidates: readonly CheckCandidate[],
  now: number,
): CheckCandidate[] {
  const checkRunRunning = candidates.some(
    (candidate) => candidate.source === "check_run" && candidate.status === "running",
  );
  return candidates.map((candidate) =>
    !checkRunRunning &&
    candidate.source === "status" &&
    candidate.status === "running" &&
    now - candidate.recency[0] >= QUIET_STATUS_MS
      ? { ...candidate, status: "waiting" }
      : candidate,
  );
};

export const failingCheckRunIds = function failingCheckRunIds(
  candidates: readonly CheckCandidate[],
): string[] {
  return candidates.flatMap((candidate) =>
    candidate.runId !== null && FAILING_STATUSES.has(candidate.status) ? [candidate.runId] : [],
  );
};

export const toCheck = function toCheck(
  candidate: CheckCandidate,
  annotationsByRunId: ReadonlyMap<string, readonly Annotation[]>,
): Check {
  const { name, status, url, runId, required, reasonTexts } = candidate;
  const annotations = runId === null ? [] : (annotationsByRunId.get(runId) ?? []);
  return {
    failure: FAILING_STATUSES.has(status) ? checkFailure(reasonTexts, annotations) : null,
    name,
    required,
    status,
    url,
  };
};
