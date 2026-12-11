import { QuotaCache } from "../quota/quota-cache.js";
import type { QuotaRead, QuotaReason, QuotaView } from "../quota/quota-cache.js";
import { ActivityCache } from "../activity/activity-cache.js";
import { emptyActivity } from "../activity/activity-contract.js";
import type { ActivityRead } from "../activity/activity-contract.js";
import { abortable } from "../activity/activity-cancellation.js";
import type { AuthResolveOptions, AuthState } from "./pi-auth.js";
import { accountProof } from "./correlation.js";
import { FRESH_MS } from "./freshness.js";

export interface AccountDependencies {
  auth: (signal: AbortSignal, options?: AuthResolveOptions) => Promise<AuthState>;
  read: (token: string, signal: AbortSignal) => Promise<QuotaRead>;
  activityRead?: (token: string, signal: AbortSignal) => Promise<ActivityRead>;
  now?: () => number;
}
type OkAuth = Extract<AuthState, { status: "ok" }>;
type FailedAuth = Exclude<AuthState, { status: "ok" }>;

const REFRESH_RETRY_MS = 30_000;
const unavailable = (reason: QuotaReason): QuotaView => ({
  reason,
  snapshot: null,
  state: "unavailable",
});

const empty = (reason: QuotaReason) => ({
  activity: emptyActivity(reason),
  proof: null,
  quota: unavailable(reason),
});

export const createAccount = function createAccount(deps: AccountDependencies) {
  const now = deps.now ?? Date.now;
  const quota = new QuotaCache(deps.now);
  const activity = new ActivityCache(deps.now);
  const lifecycle = new AbortController();
  let pendingRefresh: { promise: Promise<AuthState | null>; token: string } | null = null;
  let failedRefresh: { at: number; result: FailedAuth; token: string } | null = null;
  let lastRefreshedToken: { at: number; token: string } | null = null;
  const readSignal = (request: AbortSignal) =>
    AbortSignal.any([request, lifecycle.signal, AbortSignal.timeout(12_000)]);
  const authenticate = (signal: AbortSignal, options?: AuthResolveOptions) =>
    abortable(
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return deps.auth(signal, options);
      }),
      signal,
      null,
    );
  const recheck = async (signal: AbortSignal) => {
    const auth = await authenticate(signal);
    return auth?.status === "ok" ? auth.identity : null;
  };
  const recentFailure = (token: string): FailedAuth | null =>
    failedRefresh && failedRefresh.token === token && now() - failedRefresh.at < REFRESH_RETRY_MS
      ? failedRefresh.result
      : null;
  const recoverAuth = (rejected: OkAuth, signal: AbortSignal): Promise<AuthState | null> => {
    if (
      lastRefreshedToken &&
      lastRefreshedToken.token === rejected.token &&
      now() - lastRefreshedToken.at < FRESH_MS
    ) {
      return Promise.resolve(rejected);
    }
    const failed = recentFailure(rejected.token);
    if (failed) {
      return Promise.resolve(failed);
    }
    if (pendingRefresh?.token === rejected.token) {
      return abortable(pendingRefresh.promise, signal, null);
    }
    const refreshSignal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(12_000)]);
    const promise = authenticate(refreshSignal, { rejectedToken: rejected.token }).then(
      (result) => {
        if (pendingRefresh?.promise === promise) {
          pendingRefresh = null;
        }
        if (result && result.status !== "ok") {
          failedRefresh = { at: now(), result, token: rejected.token };
        } else if (result?.status === "ok") {
          if (failedRefresh?.token === rejected.token) {
            failedRefresh = null;
          }
          if (result.token !== rejected.token) {
            lastRefreshedToken = { at: now(), token: result.token };
          }
        }
        return result;
      },
    );
    pendingRefresh = { promise, token: rejected.token };
    return abortable(promise, signal, null);
  };
  const readQuota = async (auth: OkAuth, refresh: boolean, signal: AbortSignal) => {
    let expired = false;
    const view = await abortable(
      quota.read(
        auth.identity,
        async () => {
          const result = await deps.read(auth.token, signal);
          if (result.status === "auth-expired") {
            expired = true;
          }
          return result;
        },
        () => recheck(signal),
        refresh,
        signal,
      ),
      signal,
      unavailable("selection-changed"),
    );
    return { expired, view };
  };
  const readActivity = async (auth: OkAuth, refresh: boolean, signal: AbortSignal) => {
    let expired = false;
    const view = await activity.read(
      auth.identity,
      async (loadSignal) => {
        const result = deps.activityRead
          ? await deps.activityRead(auth.token, loadSignal)
          : { snapshot: null, status: "unsupported" as const };
        if (result.status === "auth-expired") {
          expired = true;
        }
        return result;
      },
      () => recheck(signal),
      refresh,
      signal,
    );
    return { expired, view };
  };
  const readObservation = async (
    auth: OkAuth,
    refresh: boolean,
    includeActivity: boolean,
    signal: AbortSignal,
  ) => {
    const [quotaResult, activityResult] = await Promise.all([
      readQuota(auth, refresh, signal),
      includeActivity
        ? readActivity(auth, refresh, signal)
        : Promise.resolve({ expired: false, view: emptyActivity("unavailable") }),
    ]);
    return {
      activity: activityResult.view,
      expired: quotaResult.expired || activityResult.expired,
      quota: quotaResult.view,
    };
  };
  return {
    async activity(refresh: boolean, request: AbortSignal) {
      const signal = readSignal(request);
      const auth = await authenticate(signal);
      if (signal.aborted) {
        return emptyActivity("selection-changed");
      }
      if (!auth || auth.status !== "ok") {
        activity.invalidate();
        return emptyActivity(auth?.status ?? "auth-check-failed");
      }
      const failed = recentFailure(auth.token);
      if (failed) {
        quota.invalidate();
        activity.invalidate();
        return emptyActivity(failed.status);
      }
      const first = await readActivity(auth, refresh, signal);
      if (!first.expired || signal.aborted) {
        return first.view;
      }
      const refreshed = await recoverAuth(auth, signal);
      if (signal.aborted) {
        return emptyActivity("selection-changed");
      }
      if (!refreshed || refreshed.status !== "ok") {
        quota.invalidate();
        activity.invalidate();
        return emptyActivity(refreshed?.status ?? "auth-check-failed");
      }
      if (refreshed.identity === auth.identity) {
        return first.view;
      }
      const retried = await readActivity(refreshed, true, signal);
      return retried.view;
    },
    dispose() {
      pendingRefresh = null;
      failedRefresh = null;
      lastRefreshedToken = null;
      lifecycle.abort();
      quota.invalidate();
      activity.dispose();
    },
    async observation(
      challenge: string,
      refresh: boolean,
      includeActivity: boolean,
      request: AbortSignal,
    ) {
      const signal = readSignal(request);
      const auth = await authenticate(signal);
      if (!auth || auth.status !== "ok") {
        quota.invalidate();
        activity.invalidate();
        return empty(auth?.status ?? "auth-check-failed");
      }
      const failed = recentFailure(auth.token);
      if (failed) {
        quota.invalidate();
        activity.invalidate();
        return empty(failed.status);
      }
      let activeAuth = auth;
      let observed = await readObservation(activeAuth, refresh, includeActivity, signal);
      if (observed.expired && !signal.aborted) {
        const refreshed = await recoverAuth(activeAuth, signal);
        if (signal.aborted) {
          return empty("identity-changed");
        }
        if (!refreshed || refreshed.status !== "ok") {
          quota.invalidate();
          activity.invalidate();
          return empty(refreshed?.status ?? "auth-check-failed");
        }
        if (refreshed.identity !== activeAuth.identity) {
          activeAuth = refreshed;
          observed = await readObservation(activeAuth, true, includeActivity, signal);
        }
      }
      if (signal.aborted || (await recheck(signal)) !== activeAuth.identity) {
        return empty("identity-changed");
      }
      return {
        activity: observed.activity,
        proof: accountProof(activeAuth.token, challenge),
        quota: observed.quota,
      };
    },
    async quota(refresh: boolean, request: AbortSignal): Promise<QuotaView> {
      const signal = readSignal(request);
      const auth = await authenticate(signal);
      if (signal.aborted) {
        return unavailable("selection-changed");
      }
      if (!auth || auth.status !== "ok") {
        quota.invalidate();
        return unavailable(auth?.status ?? "auth-check-failed");
      }
      const failed = recentFailure(auth.token);
      if (failed) {
        quota.invalidate();
        activity.invalidate();
        return unavailable(failed.status);
      }
      const first = await readQuota(auth, refresh, signal);
      if (!first.expired || signal.aborted) {
        return first.view;
      }
      const refreshed = await recoverAuth(auth, signal);
      if (signal.aborted) {
        return unavailable("selection-changed");
      }
      if (!refreshed || refreshed.status !== "ok") {
        quota.invalidate();
        activity.invalidate();
        return unavailable(refreshed?.status ?? "auth-check-failed");
      }
      if (refreshed.identity === auth.identity) {
        return first.view;
      }
      const retried = await readQuota(refreshed, true, signal);
      return retried.view;
    },
  };
};
