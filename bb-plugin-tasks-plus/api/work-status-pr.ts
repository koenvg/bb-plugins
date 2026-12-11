import type { PullRequestResult } from "./pr-status.js";
import type { TaskPullRequestLink } from "../db/index.js";
import type { TaskWorkStatus } from "../shared/contract.js";
import type { ExplicitPrLookupResult } from "./explicit-pr-status.js";
import { canonicalPrIdentity } from "./work-status-pr-identity.js";
import { richDetails } from "./work-status-rich.js";
import type { RichObservation } from "./work-status-rich.js";

type WorkPr = TaskWorkStatus["pullRequests"]["items"][number];
type HostPr = Pick<WorkPr, "url" | "number" | "title" | "state" | "updatedAt">;
export type PrObservation =
  | { outcome: "found"; pullRequest: HostPr }
  | { outcome: "absent" }
  | { outcome: "unavailable" };

/** Identity/lifecycle are independent from rich check/review quality. */
export const normalizeHostPr = function normalizeHostPr(result: PullRequestResult): PrObservation {
  if (result.outcome === "absent") {
    return { outcome: "absent" };
  }
  if (result.outcome !== "available") {
    return { outcome: "unavailable" };
  }
  try {
    const pr = result.pullRequest;
    const url = canonicalPrIdentity(pr.url, pr.number);
    if (
      !url ||
      typeof pr.title !== "string" ||
      typeof pr.updatedAt !== "string" ||
      !["open", "draft", "merged", "closed"].includes(pr.state)
    ) {
      return { outcome: "unavailable" };
    }
    return {
      outcome: "found",
      pullRequest: {
        number: pr.number,
        state: pr.state,
        title: pr.title,
        updatedAt: pr.updatedAt,
        url,
      },
    };
  } catch {
    return { outcome: "unavailable" };
  }
};

interface LifecycleEvidence {
  state: WorkPr["state"];
  time: number;
}
const lifecycle = function lifecycle(evidence: readonly LifecycleEvidence[]): WorkPr["state"] {
  let newest = -Infinity;
  for (const { time } of evidence) {
    if (Number.isFinite(time)) {
      newest = Math.max(newest, time);
    }
  }
  // Complete per-URL evidence grouping preserves the slice-3 malformed-time fix.
  // Dated evidence supersedes only older dated evidence, never unorderable evidence.
  const current = evidence.filter((e) => !Number.isFinite(e.time) || e.time === newest);
  const states = new Set(current.map((e) => e.state));
  return states.size === 1 ? (current[0]?.state ?? "unknown") : "unknown";
};

interface PullRequestGroup {
  threadIds: string[];
  hosts: HostPr[];
  lifecycle: LifecycleEvidence[];
  rich: RichObservation[];
  association: "verified" | "uncertain";
  identity: { url: string; number: number };
}

const addPrEvidence = function addPrEvidence(
  group: PullRequestGroup,
  threadId: string,
  hostPr: HostPr | undefined,
  observation: RichObservation | undefined,
) {
  let rich = observation;
  group.threadIds.push(threadId);
  if (!hostPr) {
    group.association = "uncertain";
  }
  if (hostPr) {
    group.hosts.push(hostPr);
    group.lifecycle.push({
      state: hostPr.state,
      time: Date.parse(hostPr.updatedAt),
    });
  }
  if (rich?.identity && rich.identity.url !== group.identity.url) {
    rich = { reason: "identity_mismatch" };
  }
  if (rich) {
    group.rich.push(rich);
    if (
      rich.identity &&
      rich.rich &&
      rich.reason !== "refresh_error" &&
      rich.reason !== "invalid_metadata"
    ) {
      group.lifecycle.push({
        state: rich.identity.state,
        time: rich.time ?? Number.NaN,
      });
    }
  }
};

const addExplicitRichEvidence = function addExplicitRichEvidence(
  group: PullRequestGroup,
  rich: RichObservation | undefined,
): void {
  if (!rich) {
    return;
  }
  group.rich.push(rich);
  if (
    rich.identity &&
    rich.rich &&
    rich.reason !== "refresh_error" &&
    rich.reason !== "invalid_metadata"
  ) {
    group.lifecycle.push({ state: rich.identity.state, time: rich.time ?? Number.NaN });
  }
};

const mergeExplicitPullRequest = function mergeExplicitPullRequest(
  byUrl: Map<string, PullRequestGroup>,
  link: Pick<TaskPullRequestLink, "number" | "threadId" | "url">,
  explicit: ExplicitPrLookupResult | undefined,
): void {
  const existing = byUrl.get(link.url);
  const hostPr = explicit?.host.outcome === "found" ? explicit.host.pullRequest : undefined;
  if (existing) {
    if (link.threadId && !existing.threadIds.includes(link.threadId)) {
      existing.threadIds.push(link.threadId);
    }
    if (hostPr && existing.hosts.length === 0) {
      existing.hosts.push(hostPr);
      existing.lifecycle.push({ state: hostPr.state, time: Date.parse(hostPr.updatedAt) });
    }
    if (explicit?.rich && existing.rich.every((entry) => !entry.rich)) {
      existing.rich.push(explicit.rich);
    }
    return;
  }
  const group: PullRequestGroup = {
    association: hostPr ? "verified" : "uncertain",
    hosts: [],
    identity: { number: link.number, url: link.url },
    lifecycle: [],
    rich: [],
    threadIds: link.threadId ? [link.threadId] : [],
  };
  if (hostPr) {
    group.hosts.push(hostPr);
    group.lifecycle.push({ state: hostPr.state, time: Date.parse(hostPr.updatedAt) });
  }
  addExplicitRichEvidence(group, explicit?.rich);
  byUrl.set(link.url, group);
};

const addThreadObservation = function addThreadObservation(
  byUrl: Map<string, PullRequestGroup>,
  unavailableThreadIds: string[],
  threadId: string,
  host: PrObservation | undefined,
  rawRich: RichObservation | undefined,
  now: number,
): void {
  const rich =
    rawRich?.time !== undefined && rawRich.time > now
      ? { ...rawRich, reason: "invalid_metadata" as const, rich: undefined }
      : rawRich;
  if (host?.outcome === "absent") {
    return;
  }
  const hostPr = host?.outcome === "found" ? host.pullRequest : undefined;
  if (!hostPr) {
    unavailableThreadIds.push(threadId);
  }
  const identity = hostPr ?? rich?.identity;
  if (!identity) {
    return;
  }
  const group = byUrl.get(identity.url) ?? {
    association: "verified" as const,
    hosts: [],
    identity,
    lifecycle: [],
    rich: [],
    threadIds: [],
  };
  addPrEvidence(group, threadId, hostPr, rich);
  byUrl.set(identity.url, group);
};

const finalizePullRequestGroup = function finalizePullRequestGroup(
  group: PullRequestGroup,
  now: number,
): WorkPr {
  const [representative] = [...group.hosts].toSorted(
    (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
  );
  const pr: WorkPr = {
    ...group.identity,
    details: "unavailable",
    state: lifecycle(group.lifecycle),
    threadIds: group.threadIds,
    title: representative?.title ?? "",
    updatedAt: representative?.updatedAt ?? "",
  };
  if (group.lifecycle.length === 0) {
    const reason = group.rich.find((entry) => entry.reason)?.reason;
    return reason ? { ...pr, detailsReason: reason } : pr;
  }
  return richDetails(pr, group.rich, now, group.association);
};

/** Reconcile all evidence before choosing labels; an attachment order never chooses a winner. */
export const taskPullRequests = function taskPullRequests(
  threadIds: readonly string[],
  observations: ReadonlyMap<string, PrObservation>,
  metadata: ReadonlyMap<string, RichObservation> = new Map(),
  now = Date.now(),
  explicitLinks: readonly Pick<TaskPullRequestLink, "number" | "threadId" | "url">[] = [],
  explicitObservations: ReadonlyMap<string, ExplicitPrLookupResult> = new Map(),
): TaskWorkStatus["pullRequests"] {
  const byUrl = new Map<string, PullRequestGroup>();
  const unavailableThreadIds: string[] = [];
  for (const threadId of new Set(threadIds)) {
    addThreadObservation(
      byUrl,
      unavailableThreadIds,
      threadId,
      observations.get(threadId),
      metadata.get(threadId),
      now,
    );
  }
  for (const link of explicitLinks) {
    mergeExplicitPullRequest(byUrl, link, explicitObservations.get(link.url));
  }
  const items = [...byUrl.values()].map((group) => finalizePullRequestGroup(group, now));
  let availability: TaskWorkStatus["pullRequests"]["availability"] = "available";
  if (unavailableThreadIds.length > 0) {
    availability = items.length > 0 ? "partial" : "unavailable";
  }
  return {
    availability,
    items,
    unavailableThreadIds,
  };
};
