import { visibleView } from "../account/freshness.js";
import { resetCountdown } from "../quota/reset-countdown.js";
import { PROVIDER_META } from "../quota/provider.js";
import { ActivityPanel } from "../activity/activity-view.js";
import { footerAllowance } from "./accounts-store.js";
import { ProviderDot } from "./account-allowance.js";
import {
  LOW_QUOTA_THRESHOLD,
  countdownReading,
  footerDisplayWindow,
  formatPercent,
  isFullInactiveWindow,
  providerReasonText,
  resolveAccountIdentity,
  shortWindowTag,
} from "./account-presentation.js";
import type { MachineAccounts } from "./machines-contract.js";

const remainingTone = (remaining: number | null | undefined): string => {
  if (typeof remaining !== "number") {
    return "text-muted-foreground";
  }
  return remaining <= LOW_QUOTA_THRESHOLD ? "text-destructive" : "text-foreground";
};

export const accountDetails = function accountDetails(data: MachineAccounts | null, now: number) {
  if (!data) {
    return ["Account allowance unavailable"];
  }
  return data.accounts.map((account) => {
    const meta = PROVIDER_META[account.provider];
    const view = visibleView(account.quota, now);
    const displayWindow = footerDisplayWindow(account.provider, view.snapshot);
    const identity = resolveAccountIdentity(account, data.accounts, data.machines, data.truncated);
    const reason = providerReasonText(account.provider, view.reason);
    const countdown =
      displayWindow && isFullInactiveWindow(displayWindow)
        ? "Full, no active window"
        : resetCountdown(displayWindow?.resetAt ?? null, now);
    const heading = identity.title ? `${meta.name} ${identity.title}` : meta.name;
    const remaining = displayWindow?.remainingPercent ?? view.snapshot?.bindingRemainingPercent;
    const remainingText = typeof remaining === "number" ? formatPercent(remaining) : "unknown%";
    return `${heading}; ${identity.machineLabels.join(", ")}; ${view.state}${reason ? `; ${reason}` : ""}; ${remainingText} remaining; ${displayWindow?.name ?? "window unknown"}; ${countdown}; ${view.snapshot ? `observed ${new Date(view.snapshot.observedAt).toLocaleString()}` : "no observation"}${account.identity === "unknown" ? "; account identity unverified" : ""}`;
  });
};

export const AccountsTooltip = ({ data, now }: { data: MachineAccounts | null; now: number }) => {
  const summary = footerAllowance(data, now);
  const accounts = data?.accounts ?? [];
  const machines = data?.machines ?? [];
  const truncated = data?.truncated ?? false;
  return (
    <div className="max-h-[60vh] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border border-border bg-popover p-3 text-xs text-popover-foreground shadow-md">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">Allowance</p>
        {summary.known && <span className="text-xs text-muted-foreground">Partial</span>}
      </div>
      {accounts.length ? (
        <div className="divide-y divide-border border-t border-border">
          {accounts.map((account) => {
            const meta = PROVIDER_META[account.provider];
            const view = visibleView(account.quota, now);
            const displayWindow = footerDisplayWindow(account.provider, view.snapshot);
            const identity = resolveAccountIdentity(account, accounts, machines, truncated);
            const reason = providerReasonText(account.provider, view.reason);
            const remaining =
              displayWindow?.remainingPercent ?? view.snapshot?.bindingRemainingPercent;
            const hasRemaining = typeof remaining === "number";
            return (
              <div
                key={account.key}
                className="flex items-start justify-between gap-3 py-2 first:pt-2 last:pb-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <ProviderDot provider={account.provider} />
                    <span className="font-semibold text-foreground">{meta.name}</span>
                    {identity.title && (
                      <>
                        <span className="text-muted-foreground" aria-hidden="true">
                          ·
                        </span>
                        <span className="truncate font-medium text-foreground">
                          {identity.title}
                        </span>
                      </>
                    )}
                  </div>
                  <p className="mt-0.5 pl-3.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {identity.subline}
                  </p>
                </div>
                <div className="min-w-0 max-w-[55%] text-right">
                  <p
                    className={`font-semibold tabular-nums ${remainingTone(remaining)}`}
                    aria-label={hasRemaining ? undefined : "Unavailable"}
                  >
                    {hasRemaining ? formatPercent(remaining) : "—"}
                  </p>
                  {displayWindow && (
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {shortWindowTag(displayWindow)} · {countdownReading(displayWindow, now).text}
                    </p>
                  )}
                  {view.state !== "fresh" && (
                    <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {view.state}
                      {reason ? ` · ${reason}` : ""}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-muted-foreground">Allowance unavailable</p>
      )}
    </div>
  );
};

export const AccountsActivity = ({
  data,
  now,
  loading,
  refresh,
}: {
  data: MachineAccounts | null;
  now: number;
  loading: boolean;
  refresh: () => void;
}) => {
  const accounts = data?.accounts ?? [];
  const machines = data?.machines ?? [];
  const truncated = data?.truncated ?? false;
  const codexAccounts = accounts.filter(
    (account) => PROVIDER_META[account.provider].supportsAccountActivity,
  );
  return (
    <section className="mt-6 border-t border-border pt-4 text-sm" aria-label="Codex activity">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Codex activity</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">Verified Pi Codex accounts only.</p>
        </div>
        <button
          type="button"
          className="min-h-8 pointer-coarse:min-h-11 rounded-md border border-border px-2.5 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          onClick={refresh}
          disabled={loading}
        >
          Refresh account activity
        </button>
      </div>
      {codexAccounts.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">No connected Codex accounts available.</p>
      ) : (
        <div className="mt-3 divide-y divide-border border-y border-border">
          {codexAccounts.map((account) => {
            const identity = resolveAccountIdentity(account, accounts, machines, truncated);
            return (
              <div key={account.key} className="py-3">
                <div className="flex items-center gap-1.5 text-xs">
                  <ProviderDot provider="codex" />
                  <h3 className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <span>Codex</span>
                    {identity.title && (
                      <>
                        <span className="font-normal text-muted-foreground" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-medium">{identity.title}</span>
                      </>
                    )}
                  </h3>
                </div>
                <ActivityPanel
                  view={account.activity}
                  now={now}
                  loading={loading}
                  onRefresh={refresh}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
