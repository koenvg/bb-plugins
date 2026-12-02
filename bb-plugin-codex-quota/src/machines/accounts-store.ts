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
interface State {
  data: MachineAccounts | null;
  loading: boolean;
  failed: boolean;
  now: number;
  owners: number;
}
/** One app-window owner for account refresh; footer and icon subscribers are passive. */
export class MachineAccountsStore {
  private state: State = { data: null, failed: false, loading: false, now: Date.now(), owners: 0 };
  private listeners = new Set<() => void>();
  private api: AccountsApi | null = null;
  private apis = new Set<{ api: AccountsApi }>();
  private generation = 0;
  private nextReadAt = 0;
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private clock?: ReturnType<typeof setInterval>;
  private inFlight: Promise<void> | null = null;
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
  start(api: AccountsApi) {
    this.api = api;
    const owner = { api };
    this.apis.add(owner);
    this.set({ owners: this.state.owners + 1 });
    if (this.state.owners === 1) {
      this.nextReadAt = 0;
      this.failures = 0;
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
      this.api = [...this.apis].at(-1)?.api ?? null;
      this.set({ owners: this.state.owners - 1 });
      if (!this.state.owners) {
        this.generation += 1;
        clearTimeout(this.timer);
        clearInterval(this.clock);
        this.api = null;
        this.inFlight = null;
        this.set({ data: null, failed: false, loading: false });
      }
    };
  }
  refresh = (force = true, includeActivity = false): Promise<void> => {
    if (this.inFlight) {
      const pending = this.inFlight;
      return includeActivity ? pending.then(() => this.refresh(force, true)) : pending;
    }
    if (!this.api || !this.state.owners) {
      return Promise.resolve();
    }
    if (!force && !includeActivity && Date.now() < this.nextReadAt) {
      return Promise.resolve();
    }
    const { api } = this;
    const { generation } = this;
    clearTimeout(this.timer);
    this.set({ loading: true, now: Date.now() });
    const valid = () => generation === this.generation && this.state.owners > 0;
    const run = Promise.resolve()
      .then(() => (valid() ? api({ includeActivity, refresh: force }) : null))
      .then((raw) => {
        if (!valid()) {
          return;
        }
        const parsed = accountsSchema.parse(raw);
        // An allowance-only refresh must not overwrite an independently loaded activity observation.
        const old = this.state.data;
        if (!includeActivity && old) {
          for (const account of parsed.accounts) {
            const previous = old.accounts.find((value) => value.key === account.key);
            if (previous) {
              account.activity = previous.activity;
            }
          }
        }
        return this.set({ data: parsed, failed: false });
      })
      .catch(() => {
        if (!valid()) {
          return;
        }
        const { data } = this.state;
        this.set({
          data: data
            ? {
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
              }
            : null,
          failed: true,
        });
      })
      .finally(() => {
        if (!valid()) {
          return;
        }
        this.inFlight = null;
        this.set({ loading: false, now: Date.now() });
        const success =
          !this.state.failed &&
          (!this.state.data?.accounts.length ||
            this.state.data.accounts.some(
              (account) => visibleView(account.quota, Date.now()).state === "fresh",
            ));
        this.failures = success ? 0 : this.failures + 1;
        const delay = success
          ? 60_000
          : Math.min(60_000 * 2 ** Math.min(this.failures - 1, 3), 300_000);
        this.nextReadAt = Date.now() + delay;
        this.timer = setTimeout(() => {
          void this.refresh(false);
        }, delay);
      });
    this.inFlight = run;
    return run;
  };
}
const pickLowest = (views: readonly QuotaStatus[]) => {
  const candidates = views.flatMap((view) => {
    const remaining = view.snapshot?.bindingRemainingPercent;
    return (view.state === "fresh" || view.state === "stale") && remaining != null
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
