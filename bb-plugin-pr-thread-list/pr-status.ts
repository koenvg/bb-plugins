import type { BlockerCode, MergeQueueState, PrSummary } from "./pr-insight";

type Tone = "neutral" | "waiting" | "problem" | "ready" | "merged";
type Reason =
  | "draft"
  | "merged"
  | "closed"
  | "checks_running"
  | "checks_failed"
  | "checks_cancelled"
  | "checks_waiting"
  | "review"
  | "changes_requested"
  | "unresolved_threads"
  | "conflicts"
  | "behind"
  | "blocked"
  | "no_checks"
  | "ready"
  | "queued"
  | "queue_checks_running"
  | "merging"
  | "queue_failed";

export interface PrMark {
  icon: string;
  count: number | null;
  spin: boolean;
  tone: Tone;
  title: string;
}

export type ChecksState =
  | "passed"
  | "skipped"
  | "waiting"
  | "running"
  | "failed"
  | "cancelled"
  | "none"
  | "unknown";

export interface PrView {
  lead: string;
  checks: ChecksState;
  leadTitle: string;
  word: string | null;
  tone: Tone;
  marks: PrMark[];
  label: string;
}

const REASONS: Record<
  Reason,
  {
    status: string;
    tone: Tone;
    lead?: string;
    mark?: string;
    word?: string;
    spin?: true;
    numbered?: true;
  }
> = {
  behind: { status: "branch out of date", tone: "waiting" },
  blocked: { mark: "Lock", status: "merge blocked", tone: "problem", word: "Blocked" },
  changes_requested: {
    mark: "Edit",
    status: "changes requested",
    tone: "problem",
    word: "Changes requested",
  },
  checks_cancelled: { status: "checks cancelled", tone: "neutral", word: "Checks cancelled" },
  checks_failed: {
    mark: "CircleX",
    status: "checks failed",
    tone: "problem",
    word: "Checks failed",
  },
  checks_running: { mark: "Spinner", spin: true, status: "checks running", tone: "waiting" },
  checks_waiting: { mark: "UserRound", status: "waiting for you", tone: "waiting" },
  closed: { lead: "GitPullRequestClosed", status: "closed", tone: "neutral" },
  conflicts: { mark: "AlertCircle", status: "merge conflicts", tone: "problem", word: "Conflicts" },
  draft: { lead: "GitPullRequestDraft", status: "draft", tone: "neutral" },
  merged: { lead: "GitMerge", status: "merged", tone: "merged", word: "Merged" },
  merging: { status: "merging", tone: "ready", word: "Merging" },
  no_checks: { status: "no checks", tone: "neutral", word: "No checks" },
  queue_checks_running: {
    mark: "Spinner",
    numbered: true,
    spin: true,
    status: "queue checks running",
    tone: "waiting",
    word: "Queued",
  },
  queue_failed: {
    mark: "CircleX",
    status: "merge queue failed",
    tone: "problem",
    word: "Queue failed",
  },
  queued: { numbered: true, status: "queued", tone: "waiting", word: "Queued" },
  ready: { status: "ready to merge", tone: "ready", word: "Ready" },
  review: { mark: "Eye", status: "awaiting review", tone: "waiting" },
  unresolved_threads: { mark: "MessageSquare", status: "unresolved comments", tone: "waiting" },
};

const QUEUE_REASON: Record<MergeQueueState, Reason> = {
  awaiting_checks: "queue_checks_running",
  failed: "queue_failed",
  merging: "merging",
  queued: "queued",
};

const BLOCKER_REASON: Record<BlockerCode, Reason> = {
  behind: "behind",
  blocked: "blocked",
  changes_requested: "changes_requested",
  checks_cancelled: "checks_cancelled",
  checks_failed: "checks_failed",
  checks_running: "checks_running",
  checks_waiting: "checks_waiting",
  conflicts: "conflicts",
  draft: "draft",
  review_required: "review",
  unresolved_threads: "unresolved_threads",
};
const REASON_ORDER: Reason[] = [
  "conflicts",
  "checks_failed",
  "checks_waiting",
  "changes_requested",
  "blocked",
  "checks_cancelled",
  "checks_running",
  "review",
  "unresolved_threads",
  "behind",
  "draft",
];

const checksState = function checksState(pr: PrSummary): ChecksState {
  if (pr.state === "merged" || pr.state === "closed") {
    return "unknown";
  }
  if (pr.failedChecks > 0 || pr.blockers.includes("checks_failed")) {
    return "failed";
  }
  if (pr.blockers.includes("checks_cancelled")) {
    return "cancelled";
  }
  if (pr.waitingChecks > 0) {
    return "waiting";
  }
  if (pr.runningChecks > 0) {
    return "running";
  }
  if (pr.passedChecks > 0) {
    return "passed";
  }
  if (pr.skippedChecks > 0) {
    return "skipped";
  }
  return "none";
};

const reasonsFor = function reasonsFor(pr: PrSummary): Reason[] {
  if (pr.state !== "open") {
    return [pr.state];
  }
  if (pr.mergeQueue) {
    return [QUEUE_REASON[pr.mergeQueue.state]];
  }
  const named = new Set(pr.blockers.map((code) => BLOCKER_REASON[code]));
  const reasons = REASON_ORDER.filter((reason) => named.has(reason));
  if (reasons.length > 0) {
    return reasons;
  }
  return checksState(pr) === "none" ? ["no_checks"] : ["ready"];
};

const plural = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;
const names = (prefix: string, list: string[]) =>
  list.length ? [`${prefix}: ${list.join(", ")}`] : [];
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const numbered = function numbered(reason: Reason, text: string, pr: PrSummary): string {
  return REASONS[reason].numbered && pr.mergeQueue ? `${text} #${pr.mergeQueue.position}` : text;
};

interface Counted {
  count: number;
  text: string;
  details: string[];
}

const COUNTS: Partial<Record<Reason, (pr: PrSummary) => Counted>> = {
  checks_failed: (pr) => ({
    count: pr.failedChecks,
    details: names("Failed", pr.failedNames),
    text: plural(pr.failedChecks, "failed check", "failed checks"),
  }),
  checks_running: (pr) => ({
    count: pr.runningChecks,
    details: [],
    text: plural(pr.runningChecks, "check running", "checks running"),
  }),
  checks_waiting: (pr) => ({
    count: pr.waitingChecks,
    details: [],
    text: plural(pr.waitingChecks, "check waiting for you", "checks waiting for you"),
  }),
  review: (pr) => ({
    count: pr.pendingReviews,
    details: names("Waiting on", pr.pendingNames),
    text: plural(pr.pendingReviews, "review pending", "reviews pending"),
  }),
};

const counted = function counted(reason: Reason, pr: PrSummary): Counted | null {
  const found = COUNTS[reason]?.(pr);
  return found && found.count > 0 ? found : null;
};

const CHECKS_TEXT: Record<ChecksState, string | null> = {
  cancelled: "Checks cancelled",
  failed: "Checks failed",
  none: "No checks",
  passed: "All checks passed",
  running: "Checks running",
  skipped: "Checks skipped",
  unknown: null,
  waiting: "Checks waiting for you",
};

export const presentPullRequest = function presentPullRequest(pr: PrSummary): PrView {
  const reasons = reasonsFor(pr);
  const [firstReason = "ready"] = reasons;
  const first = REASONS[firstReason];
  const parts = reasons.map((reason) => {
    const { status, tone, mark, spin = false } = REASONS[reason];
    const count = counted(reason, pr);
    const text = count?.text ?? numbered(reason, status, pr);
    return {
      mark: mark
        ? {
            count: count?.count ?? null,
            icon: mark,
            spin,
            title: [sentence(text), ...(count?.details ?? [])].join("\n"),
            tone,
          }
        : null,
      text,
    };
  });
  const checks = checksState(pr);
  return {
    checks,
    label: `PR #${pr.number}: ${parts.map((part) => part.text).join(", ")}`,
    lead: first.lead ?? "GitPullRequest",
    leadTitle: [`PR #${pr.number}`, CHECKS_TEXT[checks]].filter(Boolean).join("\n"),
    marks: parts.flatMap((part) => (part.mark ? [part.mark] : [])),
    tone: first.tone,
    word: first.word ? numbered(firstReason, first.word, pr) : null,
  };
};
