import { visibleView } from "../account/freshness.js";
import { resetCountdown } from "../quota/reset-countdown.js";
import { QuotaOtherLimits } from "../quota/quota-view.js";
import { ActivityPanel } from "../activity/activity-view.js";
import { footerAllowance } from "./accounts-store.js";
import type { MachineAccounts } from "./machines-contract.js";
import type { QuotaStatus } from "../quota/contract.js";

export const quotaReasonText: Record<QuotaStatus["reason"], string | null> = {
  aged: "Observation at least 5 minutes old",
  "auth-check-failed": "Pi Codex sign-in check failed",
  "auth-derivation-failed": "Pi Codex account could not be checked",
  "auth-expired": "Pi Codex sign-in expired",
  "auth-no-token": "Pi Codex sign-in unavailable",
  "auth-required": "Pi Codex sign-in required",
  "auth-runtime-failed": "Pi Codex sign-in check failed",
  "auth-unavailable": "Pi Codex sign-in unavailable",
  "credential-store-failed": "Pi Codex sign-in could not be read",
  expired: "Observation expired",
  "foreign-host": "Machine unavailable",
  "host-offline": "Machine offline",
  "identity-changed": "Account sign-in changed",
  "identity-unavailable": "Account identity unavailable",
  network: "Allowance refresh failed",
  "no-selection": "No machine selected",
  "oauth-refresh-failed": "Pi Codex sign-in refresh failed",
  "oauth-resolution-failed": "Pi Codex sign-in unavailable",
  "oauth-short-lived": "Pi Codex sign-in expires too soon",
  ok: null,
  "runtime-unavailable": "Pi runtime unavailable",
  "selection-changed": "Machine selection changed",
  service: "Codex service unavailable",
  unavailable: "Allowance unavailable",
  unsupported: "Allowance response unsupported",
};

export const accountDetails = function accountDetails(data: MachineAccounts | null, now: number) {
  if (!data) {
    return ["Account allowance unavailable"];
  }
  return data.accounts.map((account, index) => {
    const view = visibleView(account.quota, now);
    const binding = view.snapshot?.general.find(
      (window) => window.id === view.snapshot?.bindingWindowId,
    );
    const machines = account.machines
      .map((id) => data.machines.find((machine) => machine.id === id)?.name ?? "Machine")
      .join(", ");
    return `${data.accounts.length === 1 && account.identity === "verified" ? "Shared account" : `Account ${index + 1}`}; ${machines}; ${view.state}${quotaReasonText[view.reason] ? `; ${quotaReasonText[view.reason]}` : ""}; ${view.snapshot?.bindingRemainingPercent ?? "unknown"}% remaining; ${binding?.name ?? "window unknown"}; ${resetCountdown(binding?.resetAt ?? null, now)}; ${view.snapshot ? `observed ${new Date(view.snapshot.observedAt).toLocaleString()}` : "no observation"}${account.identity === "unknown" ? "; account identity unverified" : ""}`;
  });
};
const accountStatusLabels = { fresh: "Fresh", stale: "Stale", unavailable: "Unavailable" };
export const AccountsTooltip = ({ data, now }: { data: MachineAccounts | null; now: number }) => {
  const summary = footerAllowance(data, now);
  const lowestAllowance = summary.known
    ? "Lowest known account allowance"
    : "Lowest account allowance";
  return (
    <div className="max-h-[60vh] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border border-border bg-popover p-4 text-xs text-popover-foreground shadow-md">
      <p className="font-medium">
        {data?.accounts.length === 1 && !summary.known ? "Account allowance" : lowestAllowance}
      </p>
      <p className="mt-1 text-muted-foreground">
        {summary.known
          ? "Some account allowance is unavailable or unverified."
          : "Shared accounts count once. Percentages are not added."}
      </p>
      {data?.accounts.map((account, index) => {
        const view = visibleView(account.quota, now);
        const binding = view.snapshot?.general.find(
          (window) => window.id === view.snapshot?.bindingWindowId,
        );
        return (
          <div key={account.key} className="mt-3 flex gap-3 border-t border-border pt-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {data.accounts.length === 1 && account.identity === "verified"
                  ? "Shared account"
                  : `Account ${index + 1}`}
              </p>
              <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
                {account.machines
                  .map(
                    (id) => data.machines.find((machine) => machine.id === id)?.name ?? "Machine",
                  )
                  .join(" · ")}
              </p>
            </div>
            <div className="min-w-0 max-w-[60%] text-right [overflow-wrap:anywhere]">
              <p className="font-semibold tabular-nums">
                {view.snapshot?.bindingRemainingPercent === null ||
                view.snapshot?.bindingRemainingPercent === undefined
                  ? "Unavailable"
                  : `${view.snapshot.bindingRemainingPercent}%`}
              </p>
              <p className="text-muted-foreground">
                {view.state}
                {quotaReasonText[view.reason] ? ` · ${quotaReasonText[view.reason]}` : ""}
              </p>
              <p className="mt-1 text-muted-foreground">{binding?.name ?? "Window unknown"}</p>
              <p className="text-muted-foreground tabular-nums">
                {resetCountdown(binding?.resetAt ?? null, now)}
              </p>
            </div>
          </div>
        );
      })}
      <p className="mt-3 text-muted-foreground">Click to open all-machine usage.</p>
    </div>
  );
};
export const CodexUsageLink = () => {
  return (
    <>
      <a
        className="w-fit rounded-sm text-inherit underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
        href="https://chatgpt.com/settings/usage?tab=overview"
        target="_blank"
        rel="noreferrer"
      >
        Open Codex Usage
      </a>
      <p className="text-muted-foreground">
        Your browser sign-in can differ from the machines’ Pi accounts.
      </p>
    </>
  );
};
interface AccountAllowanceProps {
  account: MachineAccounts["accounts"][number];
  index: number;
  machines: MachineAccounts["machines"];
  single: boolean;
  now: number;
  loading: boolean;
}

const RemainingAllowance = ({
  remaining,
  single,
}: {
  remaining: number | null | undefined;
  single: boolean;
}) => {
  const known = remaining !== null && remaining !== undefined;
  return (
    <p className={`${single ? "text-2xl" : "mt-3 text-xl"} font-semibold tabular-nums`}>
      {known ? `${remaining}%` : "Unavailable"}{" "}
      {known && <span className="text-xs font-normal text-muted-foreground">remaining</span>}
    </p>
  );
};

const AccountIdentity = ({
  account,
  index,
  machines,
}: Pick<AccountAllowanceProps, "account" | "index" | "machines">) => {
  return (
    <>
      <h3 className="text-sm font-medium">
        {account.identity === "unknown" ? "Account identity unavailable" : `Account ${index + 1}`}
      </h3>
      <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {account.machines
          .map((id) => machines.find((machine) => machine.id === id)?.name ?? "Machine")
          .join(" · ")}
      </p>
    </>
  );
};

const AccountAllowance = ({
  account,
  index,
  machines,
  single,
  now,
  loading,
}: AccountAllowanceProps) => {
  const view = visibleView(account.quota, now);
  const { snapshot } = view;
  const remaining = snapshot?.bindingRemainingPercent;
  const individualSnapshot = single ? undefined : snapshot;
  const binding = snapshot?.general.find((window) => window.id === snapshot.bindingWindowId);
  return (
    <section
      aria-label={single ? "Shared account allowance" : `Account ${index + 1} allowance`}
      className={
        single
          ? "flex flex-wrap items-center gap-x-6 gap-y-2 border-y border-border py-3"
          : "min-w-0 rounded-md border border-border p-4"
      }
    >
      {!single && <AccountIdentity account={account} index={index} machines={machines} />}
      <RemainingAllowance remaining={remaining} single={single} />
      <div className={single ? "text-xs" : "mt-2 text-xs"}>
        {binding && (
          <p className="tabular-nums">
            {binding.name} window · {resetCountdown(binding.resetAt, now)}
          </p>
        )}
        {snapshot?.general
          .filter((window) => window.id !== binding?.id)
          .map((window) => (
            <p key={window.id} className="mt-1 text-muted-foreground tabular-nums">
              {window.name}: {window.remainingPercent}% remaining ·{" "}
              {resetCountdown(window.resetAt, now)}
            </p>
          ))}
        <output
          className="block mt-1 text-muted-foreground"
          title={
            snapshot ? `Observed ${new Date(snapshot.observedAt).toLocaleString()}` : view.reason
          }
        >
          {accountStatusLabels[view.state]}
          {loading ? " · updating" : ""}
          {individualSnapshot
            ? ` · observed ${new Date(individualSnapshot.observedAt).toLocaleString()}`
            : ""}
        </output>
        {individualSnapshot && (
          <p className="mt-1 text-muted-foreground">
            Banked resets: {individualSnapshot.bankedResets ?? "Unknown"}
          </p>
        )}
      </div>
      {!!snapshot?.additional.length && (
        <div className="w-full">
          <QuotaOtherLimits view={view} now={now} />
        </div>
      )}
    </section>
  );
};

export const AccountsOverview = ({
  data,
  now,
  loading = false,
}: {
  data: MachineAccounts | null;
  now: number;
  loading?: boolean;
}) => {
  const single =
    data?.accounts.length === 1 && data.accounts[0].identity === "verified" && !data.truncated;
  return (
    <section className="mt-7 min-w-0" aria-label="Account allowance">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Account allowance</h2>
        <span className="text-xs text-muted-foreground">
          Account-wide, separate from recorded usage
        </span>
      </div>
      {data?.accounts.length ? (
        <div className={single ? "" : "grid grid-cols-1 gap-3 sm:grid-cols-2"}>
          {data.accounts.map((account, index) => (
            <AccountAllowance
              key={account.key}
              account={account}
              index={index}
              machines={data.machines}
              single={single}
              now={now}
              loading={loading}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Account allowance unavailable. Enroll a persistent machine with Pi Codex sign-in.
        </p>
      )}
      <div className="mt-3 grid gap-1 text-xs text-muted-foreground">
        <CodexUsageLink />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Account activity is counted once per account and is not added to the recorded usage chart.
      </p>
      {!!data?.machines.some((machine) => machine.status !== "connected") && (
        <p className="mt-1 text-xs text-muted-foreground">
          Account bindings for offline machines are last-known. Their current sign-in cannot be
          verified.
        </p>
      )}
    </section>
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
  return (
    <section className="mt-5 text-sm" aria-label="Account-wide activity">
      <h2 className="font-medium">Account-wide activity</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Each verified account appears once. Activity does not fill gaps in recorded machine usage.
      </p>
      <button
        type="button"
        className="mt-3 min-h-9 rounded-md border border-border px-3 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        onClick={refresh}
        disabled={loading}
      >
        Refresh account activity
      </button>
      {data?.accounts.map((account, index) => (
        <div key={account.key} className="mt-4">
          <h3 className="text-xs font-medium">
            {data.accounts.length === 1 ? "Shared account" : `Account ${index + 1}`}
          </h3>
          <ActivityPanel view={account.activity} now={now} loading={loading} onRefresh={refresh} />
        </div>
      ))}
    </section>
  );
};
