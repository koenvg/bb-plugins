import { z } from "zod";
import { blockerSchema } from "./blockers";
import type { CheckStatus } from "./checks";
import { mergeQueueSchema } from "./merge-queue";
import type { PrInsight } from "./overview";
import type { Reviewer } from "./reviewers";

export const SUMMARY_METADATA_KEY = "prSummary";
export const MAX_SUMMARY_BYTES = 4096;
export const SUMMARY_HEARTBEAT_MS = 30 * 60_000;
const MAX_NAMES = 5;
const MAX_TEXT_BYTES = 200;

export const prSummarySchema = z.object({
  blockers: z.array(blockerSchema.shape.code),
  checks: z.object({
    cancelled: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    failedNames: z.array(z.string()),
    passed: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
  }),
  error: z.string().nullable(),
  mergeQueue: mergeQueueSchema,
  pr: z.object({
    number: z.number().int().positive(),
    state: z.enum(["open", "draft", "closed", "merged"]),
    url: z.string(),
  }),
  reviewers: z.object({
    approved: z.number().int().nonnegative(),
    changesRequested: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    pendingNames: z.array(z.string()),
  }),
  updatedAt: z.string(),
  version: z.literal(1),
});

export interface PrSummary {
  version: 1;
  updatedAt: string;
  pr: { number: number; url: string; state: PrInsight["pr"]["state"] };
  checks: Record<CheckStatus, number> & { failedNames: string[] };
  reviewers: {
    pending: number;
    approved: number;
    changesRequested: number;
    pendingNames: string[];
  };
  blockers: PrInsight["blockers"][number]["code"][];
  mergeQueue: PrInsight["mergeQueue"];
  error: string | null;
}

const encoder = new TextEncoder();

const jsonBytes = function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
};

const shorten = function shorten(text: string): string {
  if (jsonBytes(text) <= MAX_TEXT_BYTES) {
    return text;
  }
  let shortened = "";
  for (const character of text) {
    if (jsonBytes(`${shortened}${character}…`) > MAX_TEXT_BYTES) {
      break;
    }
    shortened += character;
  }
  return `${shortened}…`;
};

const countWhere = function countWhere<T>(
  items: readonly T[],
  matches: (item: T) => boolean,
): number {
  return items.filter(matches).length;
};

const reviewerLabel = function reviewerLabel(reviewer: Reviewer): string {
  return shorten(reviewer.kind === "team" ? `${reviewer.name} (team)` : reviewer.name);
};

export const buildSummary = function buildSummary({
  insight,
  refreshedAt,
  error,
}: {
  insight: PrInsight;
  refreshedAt: number;
  error: string | null;
}): PrSummary {
  const { pr, checks, reviewers, blockers, mergeQueue } = insight;
  const countChecks = (status: CheckStatus) =>
    countWhere(checks, (check) => check.status === status);
  const countReviewers = (state: Reviewer["state"]) =>
    countWhere(reviewers, (reviewer) => reviewer.state === state);
  const pending = reviewers.filter((reviewer) => reviewer.state === "pending");

  const summary: PrSummary = {
    blockers: blockers.map((blocker) => blocker.code),
    checks: {
      cancelled: countChecks("cancelled"),
      failed: countChecks("failed"),
      failedNames: checks
        .filter((check) => check.status === "failed")
        .slice(0, MAX_NAMES)
        .map((check) => shorten(check.name)),
      passed: countChecks("passed"),
      running: countChecks("running"),
      skipped: countChecks("skipped"),
      waiting: countChecks("waiting"),
    },
    error: error === null ? null : shorten(error),
    mergeQueue,
    pr: { number: pr.number, state: pr.state, url: pr.url },
    reviewers: {
      approved: countReviewers("approved"),
      changesRequested: countReviewers("changes_requested"),
      pending: pending.length,
      pendingNames: pending.slice(0, MAX_NAMES).map(reviewerLabel),
    },
    updatedAt: new Date(refreshedAt).toISOString(),
    version: 1,
  };

  const bytes = jsonBytes(summary);
  if (bytes >= MAX_SUMMARY_BYTES) {
    throw new Error(`PR summary is ${bytes} bytes, over the ${MAX_SUMMARY_BYTES} byte limit`);
  }
  return summary;
};

export interface WrittenSummary {
  summary: PrSummary;
  writtenAt: number;
}

const withoutTime = function withoutTime(summary: PrSummary): string {
  return JSON.stringify({ ...summary, updatedAt: undefined });
};

// Dockside drops summaries older than 1 hour, so a newer refresh time is
// rewritten now and then even when the data did not change.
export const shouldWriteSummary = function shouldWriteSummary(
  previous: WrittenSummary | undefined,
  next: PrSummary,
  now: number,
): boolean {
  if (previous === undefined) {
    return true;
  }
  if (withoutTime(previous.summary) !== withoutTime(next)) {
    return true;
  }
  return (
    previous.summary.updatedAt !== next.updatedAt &&
    now - previous.writtenAt >= SUMMARY_HEARTBEAT_MS
  );
};
