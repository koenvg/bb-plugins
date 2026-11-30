import type { TaskWorkStatus } from "../../shared/contract.js";

export type WorkPr = TaskWorkStatus["pullRequests"]["items"][number];
export const LIFECYCLE_LABELS: Record<WorkPr["state"], string> = {
  closed: "Closed",
  draft: "Draft",
  merged: "Merged",
  open: "Open",
  unknown: "Lifecycle unavailable",
};
const CONDITIONS = [
  { key: "conflicts", label: "Conflicts", rank: 0 },
  { key: "checks_failed", label: "Checks failing", rank: 1 },
  { key: "checks_waiting", label: "Checks waiting for you", rank: 1.5 },
  { key: "changes_requested", label: "Changes requested", rank: 2 },
  { key: "blocked", label: "Other merge blockers", rank: 3 },
  { key: "checks_cancelled", label: "Checks cancelled", rank: 3 },
  { key: "queue_failed", label: "Queue failed", rank: 3 },
  { key: "checks_running", label: "Checks running", rank: 4 },
  { key: "review_required", label: "Awaiting review", rank: 5 },
  { key: "unresolved_threads", label: "Unresolved comments", rank: 6 },
  { key: "behind", label: "Behind", rank: 7 },
  { key: "queue_queued", label: "Queued", rank: 7.5 },
  { key: "queue_awaiting_checks", label: "Queued, awaiting checks", rank: 7.5 },
  { key: "queue_merging", label: "Queued, merging", rank: 7.5 },
] as const;
export const currentConditions = function currentConditions(pr: WorkPr): string[] {
  const { rich } = pr;
  if (
    !rich ||
    !["available", "incomplete"].includes(pr.details) ||
    !["open", "draft"].includes(pr.state)
  ) {
    return [];
  }
  if (
    pr.state === "open" &&
    pr.details === "available" &&
    rich.readiness === "ready" &&
    rich.conditions.length === 0 &&
    !rich.queue &&
    rich.checks.failed === 0 &&
    !rich.checks.waiting &&
    rich.checks.running === 0 &&
    rich.checks.cancelled === 0 &&
    rich.checks.failedNames.length === 0 &&
    rich.reviewers.pending === 0 &&
    rich.reviewers.changesRequested === 0 &&
    rich.reviewers.pendingNames.length === 0
  ) {
    return ["Ready to merge"];
  }
  return CONDITIONS.filter(({ key }) => rich.conditions.includes(key)).map(({ label }) => label);
};
export const qualityLabel = function qualityLabel(pr: WorkPr): string {
  return {
    available: "Details",
    incomplete: "Details incomplete",
    stale: "Details stale",
    unavailable: "Details unavailable",
  }[pr.details];
};
export const primaryBucket = function primaryBucket(pr: WorkPr) {
  const [condition] = currentConditions(pr);
  const rank = (() => {
    if (condition) {
      if (condition === "Ready to merge") {
        return 8;
      }
      return CONDITIONS.find((c) => c.label === condition)?.rank ?? 10;
    }
    if (pr.state === "unknown") {
      return 9;
    }
    if (pr.state === "open") {
      return 10;
    }
    if (pr.state === "draft") {
      return 11;
    }
    if (pr.state === "merged") {
      return 12;
    }
    return 13;
  })();
  const label = (() => {
    if (condition) {
      if (pr.state === "draft") {
        return `Draft, ${condition.toLowerCase()}`;
      }
      return condition;
    }
    return LIFECYCLE_LABELS[pr.state];
  })();
  return {
    key: `${pr.state}:${condition ?? "lifecycle"}`,
    label,
    problem: [
      "Conflicts",
      "Checks failing",
      "Changes requested",
      "Other merge blockers",
      "Checks cancelled",
      "Queue failed",
    ].includes(condition ?? ""),
    rank,
  };
};
export const aggregatePrs = function aggregatePrs(items: readonly WorkPr[]) {
  const buckets = new Map<string, ReturnType<typeof primaryBucket> & { count: number }>();
  for (const pr of items) {
    const bucket = primaryBucket(pr);
    const previous = buckets.get(bucket.key);
    buckets.set(bucket.key, { ...bucket, count: (previous?.count ?? 0) + 1 });
  }
  return [...buckets.values()].toSorted(
    (a, b) => a.rank - b.rank || a.label.localeCompare(b.label),
  );
};
const REASONS: Record<NonNullable<WorkPr["detailsReason"]>, string> = {
  association_unavailable: "The current PR association could not be confirmed.",
  budget_exceeded: "The bounded refresh could not read every summary.",
  conflict: "Observations conflict without decisive newer evidence.",
  contradictory_evidence: "Reported counts or lifecycle prerequisites contradict other evidence.",
  expired: "Open/draft details are older than one hour.",
  identity_mismatch: "The summary refers to a different current PR.",
  integration_absent: "GitHub Insight is not installed.",
  integration_disabled: "GitHub Insight is disabled.",
  integration_error: "GitHub Insight availability could not be confirmed.",
  invalid_metadata: "A summary contains invalid fields or observation time.",
  lifecycle_mismatch: "The summary does not match the current lifecycle.",
  metadata_absent: "No rich summary was reported.",
  metadata_error: "A summary could not be read.",
  missing_prerequisites: "Merge readiness prerequisites were not explicitly reported.",
  refresh_error: "The producer reported a refresh error.",
  refresh_failed: "The latest overview refresh failed.",
  unsupported_conditions: "Some reported conditions are unsupported.",
  unsupported_queue: "Some merge queue evidence cannot be interpreted.",
  unsupported_version: "The summary version is unsupported.",
};
export const qualityExplanation = function qualityExplanation(pr: WorkPr): string {
  if (pr.detailsReason) {
    return REASONS[pr.detailsReason];
  }
  if (pr.details === "unavailable") {
    return "Only basic PR lifecycle is shown.";
  }
  return "Merge readiness requires fresh validated blocker and queue evidence.";
};
