import type { QuotaSnapshot } from "./quota.js";
import { FRESH_MS, MAX_AGE_MS } from "../account/freshness.js";

export type QuotaReason =
  | "ok"
  | "aged"
  | "expired"
  | "unavailable"
  | "identity-changed"
  | "identity-unavailable"
  | "selection-changed"
  | "auth-required"
  | "auth-no-token"
  | "credential-store-failed"
  | "oauth-refresh-failed"
  | "auth-derivation-failed"
  | "oauth-short-lived"
  | "oauth-resolution-failed"
  | "auth-runtime-failed"
  | "auth-unavailable"
  | "auth-expired"
  | "auth-check-failed"
  | "runtime-unavailable"
  | "network"
  | "service"
  | "unsupported";
export interface QuotaView {
  state: "fresh" | "stale" | "unavailable";
  reason: QuotaReason;
  snapshot: QuotaSnapshot | null;
}
export type QuotaRead =
  | { status: "ok"; snapshot: QuotaSnapshot }
  | {
      status:
        | "auth-expired"
        | "auth-required"
        | "network"
        | "runtime-unavailable"
        | "service"
        | "unsupported";
      snapshot: null;
    };

// Reserve 150s for the 60s poll and two RPCs with an 8s catalog + 25s accounts budget each.
const RENEW_AFTER_MS = FRESH_MS - 150_000;
const RETRY_MS = 30_000;
const empty = (reason: QuotaReason): QuotaView => ({
  reason,
  snapshot: null,
  state: "unavailable",
});

/** Host-worker memory only. Neither identity fingerprints nor pending credentials cross RPC. */
export class QuotaCache {
  private identity: string | null = null;
  private snapshot: QuotaSnapshot | null = null;
  private pending: Promise<QuotaView> | null = null;
  private lastFailure: QuotaReason | null = null;
  private generation = 0;
  private lastAttempt = -Infinity;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  invalidate(): void {
    this.identity = null;
    this.snapshot = null;
    this.pending = null;
    this.lastFailure = null;
    this.lastAttempt = -Infinity;
    this.generation += 1;
  }

  peek(identity: string): QuotaView {
    if (this.identity !== identity) {
      return empty("unavailable");
    }
    if (!this.snapshot) {
      return empty(this.lastFailure ?? "unavailable");
    }
    const age = this.now() - Date.parse(this.snapshot.observedAt);
    if (!Number.isFinite(age) || age < 0 || age >= MAX_AGE_MS) {
      this.snapshot = null;
      this.lastFailure = null;
      return empty("expired");
    }
    if (this.lastFailure) {
      return { reason: this.lastFailure, snapshot: this.snapshot, state: "stale" };
    }
    return {
      reason: age < FRESH_MS ? "ok" : "aged",
      snapshot: this.snapshot,
      state: age < FRESH_MS ? "fresh" : "stale",
    };
  }

  async read(
    identity: string,
    load: () => Promise<QuotaRead>,
    recheck: () => Promise<string | null>,
    force = false,
    signal?: AbortSignal,
  ): Promise<QuotaView> {
    if (this.identity !== identity) {
      this.invalidate();
      this.identity = identity;
    }
    const current = this.peek(identity);
    if (signal?.aborted) {
      return empty("selection-changed");
    }
    if (this.pending) {
      return await this.pending;
    }
    if (
      !force &&
      current.state === "fresh" &&
      current.snapshot &&
      this.now() - Date.parse(current.snapshot.observedAt) < RENEW_AFTER_MS
    ) {
      return current;
    }
    if (this.now() - this.lastAttempt < RETRY_MS) {
      return current;
    }
    this.lastAttempt = this.now();
    const { generation } = this;
    const task = (async (): Promise<QuotaView> => {
      let result: QuotaRead;
      try {
        result = await load();
      } catch {
        result = { snapshot: null, status: "network" };
      }
      if (signal?.aborted) {
        if (generation === this.generation) {
          this.invalidate();
        }
        return empty("selection-changed");
      }
      let currentIdentity: string | null;
      try {
        currentIdentity = await recheck();
      } catch {
        currentIdentity = null;
      }
      if (signal?.aborted) {
        if (generation === this.generation) {
          this.invalidate();
        }
        return empty("selection-changed");
      }
      if (
        generation !== this.generation ||
        this.identity !== identity ||
        currentIdentity !== identity
      ) {
        if (generation === this.generation) {
          this.invalidate();
        }
        return empty(currentIdentity === null ? "identity-unavailable" : "identity-changed");
      }
      if (result.status === "ok") {
        this.lastFailure = null;
        this.snapshot = result.snapshot;
        return this.peek(identity);
      }
      if (result.status === "auth-required" || result.status === "runtime-unavailable") {
        this.snapshot = null;
        this.lastFailure = result.status;
        return empty(result.status);
      }
      const retained = this.peek(identity);
      if (retained.snapshot) {
        this.lastFailure = result.status;
        return { ...retained, reason: result.status, state: "stale" };
      }
      this.lastFailure = result.status;
      return empty(result.status);
    })();
    this.pending = task;
    void task.finally(() => {
      if (this.pending === task) {
        this.pending = null;
      }
    });
    return await task;
  }
}
