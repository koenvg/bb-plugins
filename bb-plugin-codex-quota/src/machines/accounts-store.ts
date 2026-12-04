import { accountsSchema } from "./machines-contract.js";
import type { MachineAccounts } from "./machines-contract.js";
import { footerDisplayWindow } from "./account-presentation.js";
import { visibleView } from "../account/freshness.js";
import type { QuotaStatus } from "../quota/contract.js";
import { PROVIDER_META, PROVIDER_ORDER } from "../quota/provider.js";
import type { QuotaProvider } from "../quota/provider.js";

export interface ProviderFooterSummary {
  readonly provider: QuotaProvider;
  readonly remaining: number | null;
  readonly state: QuotaStatus["state"];
  readonly view: QuotaStatus;
}

export type AccountsApi = (input: {
  refresh: boolean;
  includeActivity: boolean;
}) => Promise<unknown>;
export type AntigravityAccountsApi = (input: { refresh: boolean }) => Promise<unknown>;
export interface FeedSnapshot {
  readonly data: MachineAccounts;
  readonly updatedSeq: number;
}
interface FeedState {
  data: MachineAccounts | null;
  failed: boolean;
  failures: number;
  inFlight: Promise<void> | null;
  loading: boolean;
  nextReadAt: number;
  timer?: ReturnType<typeof setTimeout>;
  updatedSeq: number;
}
interface State {
  codexLoading: boolean;
  data: MachineAccounts | null;
  loading: boolean;
  failed: boolean;
  now: number;
  owners: number;
}
const emptyFeed = (): FeedState => ({
  data: null,
  failed: false,
  failures: 0,
  inFlight: null,
  loading: false,
  nextReadAt: 0,
  updatedSeq: 0,
});
const isUnknownMethodError = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "unknown_method";
const staleAccounts = (data: MachineAccounts): MachineAccounts => ({
  ...data,
  accounts: data.accounts.map((account) => ({
    ...account,
    activity: account.activity.snapshot
      ? { ...account.activity, reason: "network", state: "stale" }
      : account.activity,
    quota: account.quota.snapshot
      ? { ...account.quota, reason: "network", state: "stale" }
      : account.quota,
  })),
});
export const mergeMachineAccounts = function mergeMachineAccounts(
  codex: FeedSnapshot | null,
  antigravity: FeedSnapshot | null,
): MachineAccounts | null {
  if (!codex && !antigravity) {
    return null;
  }
  if (!antigravity) {
    return codex?.data ?? null;
  }
  if (!codex) {
    return antigravity.data;
  }
  const fresher = codex.updatedSeq >= antigravity.updatedSeq ? codex.data : antigravity.data;
  const machines = [...fresher.machines];
  const activeMachineIds = new Set(machines.map((machine) => machine.id));
  const codexAccounts: MachineAccounts["accounts"] = [];
  const antigravityByMachine = new Map<string, MachineAccounts["accounts"][number]>();
  for (const account of codex.data.accounts) {
    const keptMachines = account.machines.filter((id) => activeMachineIds.has(id));
    if (!keptMachines.length) {
      continue;
    }
    const filtered = { ...account, machines: keptMachines };
    if (filtered.provider === "antigravity") {
      antigravityByMachine.set(keptMachines[0], filtered);
    } else {
      codexAccounts.push(filtered);
    }
  }
  for (const account of antigravity.data.accounts) {
    const keptMachines = account.machines.filter((id) => activeMachineIds.has(id));
    if (!keptMachines.length) {
      continue;
    }
    antigravityByMachine.set(keptMachines[0], { ...account, machines: keptMachines });
  }
  const accounts: MachineAccounts["accounts"] = [];
  for (const account of codexAccounts) {
    accounts.push(account);
    for (const machineId of account.machines) {
      const antigravityAccount = antigravityByMachine.get(machineId);
      if (antigravityAccount) {
        antigravityByMachine.delete(machineId);
        accounts.push(antigravityAccount);
      }
    }
  }
  for (const remaining of antigravityByMachine.values()) {
    accounts.push(remaining);
  }
  return {
    accounts,
    machines,
    truncated: codex.data.truncated || antigravity.data.truncated,
  };
};
/** One app-window owner for account refresh; footer and icon subscribers are passive. */
export class MachineAccountsStore {
  private state: State = {
    codexLoading: false,
    data: null,
    failed: false,
    loading: false,
    now: Date.now(),
    owners: 0,
  };
  private listeners = new Set<() => void>();
  private apis = new Set<{ antigravityApi: AntigravityAccountsApi | null; api: AccountsApi }>();
  private generation = 0;
  private sequence = 0;
  private codexFeed: FeedState = emptyFeed();
  private antigravityFeed: FeedState = emptyFeed();
  private antigravityUnsupported = false;
  private clock?: ReturnType<typeof setInterval>;
  private activeOwner() {
    return [...this.apis].at(-1) ?? null;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }
  private publish(now?: number) {
    const data = mergeMachineAccounts(
      this.codexFeed.data
        ? { data: this.codexFeed.data, updatedSeq: this.codexFeed.updatedSeq }
        : null,
      this.antigravityFeed.data
        ? { data: this.antigravityFeed.data, updatedSeq: this.antigravityFeed.updatedSeq }
        : null,
    );
    this.set({
      codexLoading: this.codexFeed.loading,
      data,
      failed: this.codexFeed.failed || this.antigravityFeed.failed,
      loading: this.codexFeed.loading || this.antigravityFeed.loading,
      ...(now === undefined ? {} : { now }),
    });
  }
  start(api: AccountsApi, antigravityApi?: AntigravityAccountsApi) {
    const owner = { antigravityApi: antigravityApi ?? null, api };
    this.apis.add(owner);
    this.set({ owners: this.state.owners + 1 });
    if (this.state.owners === 1) {
      this.codexFeed = emptyFeed();
      this.antigravityFeed = emptyFeed();
      this.antigravityUnsupported = false;
      this.clock = setInterval(() => {
        this.set({ now: Date.now() });
      }, 1000);
      void this.refresh(false);
    }
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.apis.delete(owner);
      this.set({ owners: this.state.owners - 1 });
      if (!this.state.owners) {
        this.generation += 1;
        clearTimeout(this.codexFeed.timer);
        clearTimeout(this.antigravityFeed.timer);
        clearInterval(this.clock);
        this.codexFeed = emptyFeed();
        this.antigravityFeed = emptyFeed();
        this.antigravityUnsupported = false;
        this.set({ codexLoading: false, data: null, failed: false, loading: false });
      }
    };
  }
  private runFeed(
    feed: FeedState,
    call: () => Promise<unknown>,
    options: {
      onSuccess?: (parsed: MachineAccounts) => void;
      onUnsupported?: (error: unknown) => boolean;
      publishStart?: boolean;
      scheduleNext: () => void;
    },
  ): Promise<void> {
    const { generation } = this;
    clearTimeout(feed.timer);
    feed.loading = true;
    if (options.publishStart !== false) {
      this.publish(Date.now());
    }
    const valid = () => generation === this.generation && this.state.owners > 0;
    const run = (async () => {
      // Defer past synchronous React StrictMode mount/cleanup replay before calling RPCs.
      await Promise.resolve();
      let unsupported = false;
      try {
        const raw = valid() ? await call() : null;
        if (!valid()) {
          return;
        }
        const parsed = accountsSchema.parse(raw);
        options.onSuccess?.(parsed);
        feed.data = parsed;
        feed.failed = false;
        this.sequence += 1;
        feed.updatedSeq = this.sequence;
      } catch (error) {
        if (!valid()) {
          return;
        }
        if (options.onUnsupported?.(error)) {
          unsupported = true;
          feed.failed = false;
        } else {
          feed.data = feed.data ? staleAccounts(feed.data) : null;
          feed.failed = true;
        }
      } finally {
        if (valid()) {
          feed.inFlight = null;
          feed.loading = false;
          const now = Date.now();
          this.publish(now);
          if (!unsupported) {
            const success =
              !feed.failed &&
              (!feed.data?.accounts.length ||
                feed.data.accounts.some(
                  (account) => visibleView(account.quota, now).state === "fresh",
                ));
            feed.failures = success ? 0 : feed.failures + 1;
            const delay = success
              ? 60_000
              : Math.min(60_000 * 2 ** Math.min(feed.failures - 1, 3), 300_000);
            feed.nextReadAt = now + delay;
            feed.timer = setTimeout(() => {
              options.scheduleNext();
            }, delay);
          }
        }
      }
    })();
    feed.inFlight = run;
    return run;
  }
  private refreshCodex(
    force: boolean,
    includeActivity: boolean,
    publishStart = true,
  ): { promise: Promise<void>; started: boolean } {
    const feed = this.codexFeed;
    if (feed.inFlight) {
      const pending = feed.inFlight;
      return {
        promise: includeActivity
          ? pending.then(() => this.refreshCodex(force, true).promise)
          : pending,
        started: false,
      };
    }
    const owner = this.activeOwner();
    if (!owner || !this.state.owners) {
      return { promise: Promise.resolve(), started: false };
    }
    if (!force && !includeActivity && Date.now() < feed.nextReadAt) {
      return { promise: Promise.resolve(), started: false };
    }
    const { api } = owner;
    return {
      promise: this.runFeed(feed, () => api({ includeActivity, refresh: force }), {
        onSuccess: (parsed) => {
          // An allowance-only refresh must not overwrite an independently loaded activity observation.
          const old = feed.data;
          if (!includeActivity && old) {
            for (const account of parsed.accounts) {
              const previous = old.accounts.find((value) => value.key === account.key);
              if (previous) {
                account.activity = previous.activity;
              }
            }
          }
        },
        publishStart,
        scheduleNext: () => {
          void this.refreshCodex(false, false).promise;
        },
      }),
      started: true,
    };
  }
  private refreshAntigravity(
    force: boolean,
    publishStart = true,
  ): { promise: Promise<void>; started: boolean } {
    const feed = this.antigravityFeed;
    if (feed.inFlight) {
      return { promise: feed.inFlight, started: false };
    }
    const owner = this.activeOwner();
    if (!owner?.antigravityApi || this.antigravityUnsupported || !this.state.owners) {
      return { promise: Promise.resolve(), started: false };
    }
    if (!force && Date.now() < feed.nextReadAt) {
      return { promise: Promise.resolve(), started: false };
    }
    const { antigravityApi } = owner;
    return {
      promise: this.runFeed(feed, () => antigravityApi({ refresh: force }), {
        onUnsupported: (error) => {
          if (!isUnknownMethodError(error)) {
            return false;
          }
          this.antigravityUnsupported = true;
          return true;
        },
        publishStart,
        scheduleNext: () => {
          void this.refreshAntigravity(false).promise;
        },
      }),
      started: true,
    };
  }
  refresh = (force = true, includeActivity = false): Promise<void> => {
    const codex = this.refreshCodex(force, includeActivity, false);
    const runAntigravity =
      !includeActivity &&
      Boolean(this.activeOwner()?.antigravityApi) &&
      !this.antigravityUnsupported;
    const antigravity = runAntigravity ? this.refreshAntigravity(force, false) : null;
    if (codex.started || antigravity?.started) {
      this.publish(Date.now());
    }
    if (!antigravity) {
      return codex.promise;
    }
    return (async () => {
      await Promise.all([codex.promise, antigravity.promise]);
    })();
  };
}
const pickLowest = (views: readonly QuotaStatus[]) => {
  const candidates = views.flatMap((view) => {
    const remaining = view.snapshot?.bindingRemainingPercent;
    return (view.state === "fresh" || view.state === "stale") &&
      remaining !== null &&
      remaining !== undefined
      ? [{ remaining, view }]
      : [];
  });
  let lowest: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    if (!lowest || candidate.remaining < lowest.remaining) {
      lowest = candidate;
    }
  }
  return { candidates, lowest };
};

const footerView = (provider: QuotaProvider, view: QuotaStatus): QuotaStatus => {
  if (PROVIDER_META[provider].footerWindow !== "weekly" || !view.snapshot) {
    return view;
  }
  const displayWindow = footerDisplayWindow(provider, view.snapshot);
  if (
    !displayWindow ||
    (displayWindow.id === view.snapshot.bindingWindowId &&
      displayWindow.remainingPercent === view.snapshot.bindingRemainingPercent)
  ) {
    return view;
  }
  return {
    ...view,
    snapshot: {
      ...view.snapshot,
      bindingRemainingPercent: displayWindow.remainingPercent,
      bindingWindowId: displayWindow.id,
    },
  };
};

export const footerAllowance = function footerAllowance(
  data: MachineAccounts | null,
  now: number,
  active = true,
) {
  const empty: QuotaStatus = { reason: "unavailable", snapshot: null, state: "unavailable" };
  if (!active || !data) {
    return { known: false, label: "—", providers: [] as ProviderFooterSummary[], view: empty };
  }
  const evaluated = data.accounts.map((account) => ({
    account,
    view: footerView(account.provider, visibleView(account.quota, now)),
  }));
  const providers: ProviderFooterSummary[] = [];
  for (const provider of PROVIDER_ORDER) {
    const matchingViews = evaluated
      .filter(({ account }) => account.provider === provider)
      .map(({ view }) => view);
    if (!matchingViews.length) {
      continue;
    }
    const { lowest: lowestForProvider } = pickLowest(matchingViews);
    providers.push({
      provider,
      remaining: lowestForProvider?.remaining ?? null,
      state: lowestForProvider?.view.state ?? "unavailable",
      view: lowestForProvider?.view ?? empty,
    });
  }
  const { candidates, lowest } = pickLowest(evaluated.map(({ view }) => view));
  const fresh = candidates.filter(({ view }) => view.state === "fresh");
  if (!lowest) {
    return { known: false, label: "—", providers, view: empty };
  }
  const known =
    data.truncated ||
    data.machines.some((machine) => machine.status !== "connected") ||
    fresh.length !== evaluated.length ||
    data.accounts.some((account) => account.identity === "unknown");
  return { known, label: `${Math.round(lowest.remaining)}%`, providers, view: lowest.view };
};
