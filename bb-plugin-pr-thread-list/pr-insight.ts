export const INSIGHT_PLUGIN_ID = "github-insight";
export const INSIGHT_METADATA_KEY = "prSummary";
export const SUMMARY_WRITTEN_CHANNEL = "github-insight.summary-written";
const MAX_OPEN_AGE_MS = 60 * 60_000;

const BLOCKERS = [
  "conflicts",
  "checks_failed",
  "checks_cancelled",
  "checks_waiting",
  "changes_requested",
  "behind",
  "review_required",
  "unresolved_threads",
  "checks_running",
  "draft",
  "blocked",
] as const;
export type BlockerCode = (typeof BLOCKERS)[number];

const STATES = ["open", "draft", "merged", "closed"] as const;
export type PrState = (typeof STATES)[number];

const QUEUE_STATES = ["queued", "awaiting_checks", "merging", "failed"] as const;
export type MergeQueueState = (typeof QUEUE_STATES)[number];
export interface MergeQueue {
  position: number;
  state: MergeQueueState;
}

export interface PrSummary {
  number: number;
  url: string;
  state: PrState;
  failedChecks: number;
  passedChecks: number;
  runningChecks: number;
  skippedChecks: number;
  waitingChecks: number;
  pendingReviews: number;
  blockers: BlockerCode[];
  failedNames: string[];
  pendingNames: string[];
  mergeQueue: MergeQueue | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const count = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const isBlocker = (value: unknown): value is BlockerCode => BLOCKERS.includes(value as BlockerCode);
const isState = (value: unknown): value is PrState => STATES.includes(value as PrState);
const isQueueState = (value: unknown): value is MergeQueueState =>
  QUEUE_STATES.includes(value as MergeQueueState);

const readMergeQueue = function readMergeQueue(value: unknown): MergeQueue | null {
  const entry = record(value);
  const position = count(entry?.position);
  return position !== null && isQueueState(entry?.state) ? { position, state: entry.state } : null;
};

const readCheckCounts = function readCheckCounts(
  checks: Record<string, unknown>,
  reviewers: Record<string, unknown>,
) {
  const failedChecks = count(checks.failed);
  const passedChecks = count(checks.passed);
  const runningChecks = count(checks.running);
  const pendingReviews = count(reviewers.pending);
  if (
    failedChecks === null ||
    passedChecks === null ||
    runningChecks === null ||
    pendingReviews === null
  ) {
    return null;
  }
  return {
    failedChecks,
    passedChecks,
    pendingReviews,
    runningChecks,
    skippedChecks: count(checks.skipped) ?? 0,
    waitingChecks: count(checks.waiting) ?? 0,
  };
};

export const readSummary = function readSummary(value: unknown, now: number): PrSummary | null {
  const summary = record(value);
  const pr = record(summary?.pr);
  const checks = record(summary?.checks);
  const reviewers = record(summary?.reviewers);
  if (summary?.version !== 1 || !pr || !checks || !reviewers || !isState(pr.state)) {
    return null;
  }
  const number = count(pr.number);
  if (number === null || typeof pr.url !== "string") {
    return null;
  }
  if (pr.state === "open" || pr.state === "draft") {
    const updatedAt =
      typeof summary.updatedAt === "string" ? Date.parse(summary.updatedAt) : Number.NaN;
    if (!(now - updatedAt <= MAX_OPEN_AGE_MS)) {
      return null;
    }
  }
  const counts = readCheckCounts(checks, reviewers);
  if (counts === null) {
    return null;
  }
  const {
    failedChecks,
    passedChecks,
    pendingReviews,
    runningChecks,
    skippedChecks,
    waitingChecks,
  } = counts;
  const blockers = Array.isArray(summary.blockers) ? summary.blockers : [];
  return {
    blockers: blockers.filter(isBlocker),
    failedChecks,
    failedNames: strings(checks.failedNames),
    mergeQueue: pr.state === "open" ? readMergeQueue(summary.mergeQueue) : null,
    number,
    passedChecks,
    pendingNames: strings(reviewers.pendingNames),
    pendingReviews,
    runningChecks,
    skippedChecks,
    state: pr.state,
    url: pr.url,
    waitingChecks,
  };
};
