import { activitySnapshotSchema, emptyActivity } from "./activity-contract.js";
import type { ActivityRead, ActivitySnapshot, ActivityView } from "./activity-contract.js";
import { abortable } from "./activity-cancellation.js";
import { FRESH_MS, MAX_AGE_MS } from "../account/freshness.js";

export const visibleActivity = function visibleActivity(
  view: ActivityView,
  now: number,
): ActivityView {
  if (!view.snapshot) {
    return view;
  }
  const age = now - Date.parse(view.snapshot.observedAt);
  if (!Number.isFinite(age) || age < 0 || age >= MAX_AGE_MS) {
    return emptyActivity("expired");
  }
  return age >= FRESH_MS && view.state === "fresh"
    ? { ...view, reason: "aged", state: "stale" }
    : view;
};
/** One selected host worker. Never persist or publish identities or credentials. */
export class ActivityCache {
  private identity: string | null = null;
  private snapshot: ActivitySnapshot | null = null;
  private failure: ActivityView["reason"] | null = null;
  private pending: {
    promise: Promise<ActivityRead>;
    controller: AbortController;
  } | null = null;
  private epoch = new AbortController();
  private generation = 0;
  private lastAttempt = -Infinity;
  private disposed = false;
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  invalidate(): void {
    this.generation += 1;
    this.epoch.abort();
    this.epoch = new AbortController();
    this.pending?.controller.abort();
    this.pending = null;
    this.identity = null;
    this.snapshot = null;
    this.failure = null;
  }
  dispose(): void {
    this.disposed = true;
    this.invalidate();
  }
  peek(identity: string): ActivityView {
    if (this.identity !== identity || !this.snapshot) {
      return emptyActivity();
    }
    const view = visibleActivity(
      {
        reason: this.failure ?? "ok",
        snapshot: this.snapshot,
        state: this.failure ? "stale" : "fresh",
      },
      this.now(),
    );
    if (!view.snapshot) {
      this.snapshot = null;
      this.failure = null;
    }
    return view;
  }
  private startLoad(
    load: (signal: AbortSignal) => Promise<ActivityRead>,
    signal: AbortSignal | undefined,
  ): void {
    this.lastAttempt = this.now();
    const controller = new AbortController();
    const combined = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(12_000),
    ]);
    const promise = abortable(
      Promise.resolve().then(() => load(combined)),
      combined,
      { snapshot: null, status: "network" } as ActivityRead,
    );
    const pending = { controller, promise };
    this.pending = pending;
    (async () => {
      await promise;
      if (this.pending === pending) {
        this.pending = null;
      }
    })();
  }
  private retain(result: ActivityRead | null): void {
    if (result) {
      const parsed =
        result.status === "ok" ? activitySnapshotSchema.safeParse(result.snapshot) : null;
      if (parsed?.success) {
        this.snapshot = parsed.data;
        this.failure = null;
      } else {
        this.failure = result.status === "ok" ? "unsupported" : result.status;
      }
    }
  }
  private interrupted(signal: AbortSignal, generation: number): boolean {
    return signal.aborted || this.disposed || generation !== this.generation;
  }
  async read(
    identity: string,
    load: (signal: AbortSignal) => Promise<ActivityRead>,
    recheck: () => Promise<string | null>,
    force = false,
    signal?: AbortSignal,
  ): Promise<ActivityView> {
    if (this.disposed || signal?.aborted) {
      return emptyActivity("selection-changed");
    }
    if (this.identity !== identity) {
      this.invalidate();
      this.identity = identity;
    }
    const { generation } = this;
    const current = this.peek(identity);
    if (
      !this.pending &&
      (force || current.state !== "fresh") &&
      this.now() - this.lastAttempt >= 30_000
    ) {
      this.startLoad(load, signal);
    }
    const waitSignal = AbortSignal.any([
      this.epoch.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(12_000),
    ]);
    const result = this.pending ? await abortable(this.pending.promise, waitSignal, null) : null;
    if (this.interrupted(waitSignal, generation)) {
      return emptyActivity("selection-changed");
    }
    const checked = await abortable(Promise.resolve().then(recheck), waitSignal, null);
    if (this.interrupted(waitSignal, generation)) {
      return emptyActivity("selection-changed");
    }
    if (checked !== identity) {
      this.invalidate();
      return emptyActivity(checked === null ? "identity-unavailable" : "identity-changed");
    }
    this.retain(result);
    const retained = this.peek(identity);
    return retained.snapshot ? retained : emptyActivity(this.failure ?? retained.reason);
  }
}
