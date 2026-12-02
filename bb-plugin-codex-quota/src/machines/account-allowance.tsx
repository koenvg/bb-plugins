import { Fragment, useMemo, useState } from "react";
import { visibleView } from "../account/freshness.js";
import type { QuotaWindow } from "../quota/quota.js";
import { PROVIDER_META, type QuotaProvider } from "../quota/provider.js";
import {
  LOW_QUOTA_THRESHOLD,
  countdownReading,
  formatPercent,
  formatUtcClock,
  formatUtcStamp,
  isFullInactiveWindow,
  providerReasonText,
  resolveAccountIdentity,
} from "./account-presentation.js";
import type { MachineAccounts } from "./machines-contract.js";

const LEDGER_GRID =
  "@min-[44rem]:grid-cols-[minmax(13rem,1.4fr)_minmax(6.5rem,0.75fr)_minmax(6.5rem,0.75fr)_minmax(11rem,1.2fr)]";
const integerFormat = new Intl.NumberFormat("en-US");

const isFiveHourName = (window: QuotaWindow) => window.name === "5 hours";
const isWeeklyName = (window: QuotaWindow) => window.name === "7 days";

const splitGeneralWindows = function splitGeneralWindows(windows: readonly QuotaWindow[]) {
  const fiveHour =
    windows.find(isFiveHourName) ??
    windows.find(
      (window) =>
        !isWeeklyName(window) && (window.id.includes("5h") || window.id.includes("primary")),
    ) ??
    windows.find(
      (window) =>
        !isWeeklyName(window) && !window.id.includes("secondary") && !window.id.includes("7d"),
    );
  const weekly =
    windows.find((window) => window !== fiveHour && isWeeklyName(window)) ??
    windows.find(
      (window) =>
        window !== fiveHour &&
        !isFiveHourName(window) &&
        (window.id.includes("7d") || window.id.includes("secondary")),
    ) ??
    windows.find((window) => window !== fiveHour && !isFiveHourName(window));
  const extra = windows.filter((window) => window !== fiveHour && window !== weekly);
  return { extra, fiveHour, weekly };
};

const wholeCreditGroups = function wholeCreditGroups(balance: string): string[] {
  const [whole, fraction = ""] = balance.split(".");
  const integer = (whole ?? "0").replace(/^0+(?=\d)/, "");
  return integer === "0" && /[1-9]/.test(fraction) ? ["<1"] : integer.split(/(?=(?:\d{3})+$)/);
};

const shortAdditionalName = function shortAdditionalName(name: string): string {
  return name === "Claude and GPT models" ? "Claude & GPT" : name;
};

const additionalSummary = function additionalSummary(windows: readonly QuotaWindow[]): string {
  if (windows.length > 0 && windows.every(isFullInactiveWindow)) {
    return "100%";
  }
  return windows.map((window) => formatPercent(window.remainingPercent)).join(" / ");
};

export const ProviderDot = ({ provider }: { provider: QuotaProvider }) => (
  <span
    aria-hidden="true"
    className="size-2 shrink-0 rounded-full"
    style={{ backgroundColor: PROVIDER_META[provider].dotColor }}
  />
);

const DisclosureChevron = ({ expanded }: { expanded: boolean }) => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    aria-hidden="true"
    className={`shrink-0 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const ExternalLinkIcon = () => (
  <svg
    width="11"
    height="11"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    aria-hidden="true"
  >
    <path d="M7 17 17 7M9 7h8v8" />
  </svg>
);

const UsageLink = ({ href, providerName }: { href: string; providerName: string }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    aria-label={`Open ${providerName} Usage`}
    title={`Open ${providerName} Usage (browser sign-in may differ)`}
    className="inline-flex items-center gap-0.5 rounded-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
  >
    <span>Usage</span>
    <ExternalLinkIcon />
  </a>
);

const WindowMetricCell = ({
  label,
  defaultName,
  window,
  now,
  compact = false,
}: {
  label: string;
  defaultName: string;
  window: QuotaWindow | undefined;
  now: number;
  compact?: boolean;
}) => {
  if (!window) {
    return (
      <div className="min-w-0">
        <span className="block text-xs text-muted-foreground @min-[44rem]:hidden">{label}</span>
        <p
          className={`${compact ? "text-sm" : "text-xl"} leading-tight font-semibold text-muted-foreground tabular-nums`}
          aria-label={`${label} unavailable`}
        >
          —
        </p>
      </div>
    );
  }
  const isLow = window.remainingPercent <= LOW_QUOTA_THRESHOLD;
  const countdown = countdownReading(window, now);
  const customLabel = window.name !== defaultName ? window.name : null;
  return (
    <div className="min-w-0">
      <span
        className={
          customLabel
            ? "block text-xs text-muted-foreground [overflow-wrap:anywhere]"
            : "block text-xs text-muted-foreground @min-[44rem]:hidden"
        }
      >
        {customLabel ?? label}
      </span>
      <p
        className={`${compact ? "text-sm" : "text-xl"} leading-tight font-semibold tabular-nums ${
          isLow ? "text-destructive" : "text-foreground"
        }`}
      >
        {formatPercent(window.remainingPercent)}
      </p>
      <p
        className="mt-0.5 text-xs leading-tight text-muted-foreground tabular-nums"
        title={countdown.title}
      >
        {window.resetAt ? <time dateTime={window.resetAt}>{countdown.text}</time> : countdown.text}
      </p>
    </div>
  );
};

export const AccountAllowance = ({
  data,
  now,
  loading,
}: {
  data: MachineAccounts | null;
  now: number;
  loading: boolean;
}) => {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const accounts = useMemo(() => data?.accounts ?? [], [data?.accounts]);
  const machines = data?.machines ?? [];
  const truncated = data?.truncated ?? false;

  const toggleExpanded = (key: string) => {
    setExpandedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const views = useMemo(
    () => accounts.map((account) => visibleView(account.quota, now)),
    [accounts, now],
  );

  const latestObservedAt = useMemo(() => {
    let latestIso: string | null = null;
    let latestMs = -Infinity;
    for (const view of views) {
      const observedAt = view.snapshot?.observedAt;
      if (!observedAt) {
        continue;
      }
      const parsed = Date.parse(observedAt);
      if (Number.isFinite(parsed) && parsed > latestMs) {
        latestMs = parsed;
        latestIso = observedAt;
      }
    }
    return latestIso;
  }, [views]);

  const onlyAccount = accounts.length === 1 ? accounts[0] : undefined;
  const onlyView = accounts.length === 1 ? views[0] : undefined;
  const uniformUnavailableReason = useMemo(() => {
    if (!accounts.length || latestObservedAt) {
      return null;
    }
    const reasons = new Set(
      accounts.map((account, index) => providerReasonText(account.provider, views[index]!.reason)),
    );
    if (reasons.size === 1) {
      return [...reasons][0] ?? null;
    }
    return null;
  }, [accounts, latestObservedAt, views]);

  const statusTitle = latestObservedAt ? `Observed ${formatUtcStamp(latestObservedAt)}` : undefined;

  return (
    <section className="@container min-w-0" aria-label="Account allowance">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-semibold">Allowance</h2>
        <p role="status" className="text-xs text-muted-foreground tabular-nums" title={statusTitle}>
          {onlyView && onlyAccount ? (
            onlyView.snapshot ? (
              <>
                {onlyView.state === "stale" && "Stale · "}
                Observed{" "}
                <time dateTime={onlyView.snapshot.observedAt}>
                  {formatUtcClock(onlyView.snapshot.observedAt)}
                </time>
                {loading && " · Refreshing…"}
              </>
            ) : (
              <>
                {providerReasonText(onlyAccount.provider, onlyView.reason) ?? "Unavailable"}
                {loading && " · Refreshing…"}
              </>
            )
          ) : latestObservedAt ? (
            <>
              Observed <time dateTime={latestObservedAt}>{formatUtcClock(latestObservedAt)}</time>
              {loading && " · Refreshing…"}
            </>
          ) : loading ? (
            "Refreshing…"
          ) : accounts.length > 0 ? (
            (uniformUnavailableReason ?? "Unavailable")
          ) : null}
        </p>
      </div>

      {!accounts.length && !loading && (
        <p className="text-sm text-muted-foreground">
          Account allowance unavailable. Enroll a persistent machine with Pi Codex or Antigravity
          CLI sign-in.
        </p>
      )}

      {accounts.length > 0 && (
        <>
          <div
            aria-hidden="true"
            className={`hidden border-b border-border pb-1.5 text-xs font-medium text-muted-foreground @min-[44rem]:grid @min-[44rem]:items-center @min-[44rem]:gap-x-4 ${LEDGER_GRID}`}
          >
            <span>Account</span>
            <span>5-hour</span>
            <span>Weekly</span>
            <span>Extras</span>
          </div>

          <div className="divide-y divide-border border-y border-border @min-[44rem]:border-t-0">
            {accounts.map((account, index) => {
              const meta = PROVIDER_META[account.provider];
              const view = views[index]!;
              const snapshot = view.snapshot;
              const identity = resolveAccountIdentity(account, accounts, machines, truncated);
              const { extra, fiveHour, weekly } = snapshot
                ? splitGeneralWindows(snapshot.general)
                : { extra: [], fiveHour: undefined, weekly: undefined };
              const additional = snapshot?.additional ?? [];
              const expanded = expandedKeys.has(account.key);
              const reasonText = providerReasonText(account.provider, view.reason);

              const statusBadge =
                view.state === "stale"
                  ? {
                      label: "Stale",
                      title: [
                        snapshot ? `Observed ${formatUtcStamp(snapshot.observedAt)}` : null,
                        reasonText,
                        account.identity === "unknown" ? "Identity unverified" : null,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    }
                  : view.state === "unavailable" &&
                      (view.reason === "host-offline" || identity.hasDisconnected)
                    ? {
                        label: "Offline",
                        title: reasonText ?? "Machine offline",
                      }
                    : null;

              const hasCredits =
                Boolean(snapshot) &&
                meta.supportsCredits &&
                (snapshot?.credits?.kind === "balance" || snapshot?.credits?.kind === "unlimited");
              const hasBankedResets =
                Boolean(snapshot) &&
                meta.supportsBankedResets &&
                snapshot?.bankedResets != null &&
                snapshot.bankedResets > 0;

              return (
                <section key={account.key} aria-label={identity.ariaLabel}>
                  <div
                    className={`flex flex-col gap-2 py-3 @min-[44rem]:grid @min-[44rem]:items-center @min-[44rem]:gap-x-4 @min-[44rem]:py-2.5 ${LEDGER_GRID}`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <ProviderDot provider={account.provider} />
                        <span className="font-semibold text-foreground">{meta.name}</span>
                        {identity.title && (
                          <>
                            <span className="text-muted-foreground" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                              {identity.title}
                            </span>
                          </>
                        )}
                        {statusBadge && (
                          <span
                            title={statusBadge.title}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none font-medium text-muted-foreground"
                          >
                            {statusBadge.label}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 pl-3.5 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                        {identity.subline}
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-3 pl-3.5 @min-[44rem]:contents">
                      <WindowMetricCell
                        label="5-hour"
                        defaultName="5 hours"
                        window={fiveHour}
                        now={now}
                      />
                      <WindowMetricCell
                        label="Weekly"
                        defaultName="7 days"
                        window={weekly}
                        now={now}
                      />
                    </div>

                    <div className="flex min-w-0 flex-col items-start gap-1 pl-3.5 text-xs @min-[44rem]:pl-0">
                      {snapshot ? (
                        <>
                          {(hasCredits || hasBankedResets || meta.usageUrl) && (
                            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground tabular-nums">
                              {hasCredits && snapshot.credits?.kind === "balance" && (
                                <span
                                  data-credit-balance=""
                                  className="min-w-0 max-w-full [overflow-wrap:anywhere]"
                                >
                                  {wholeCreditGroups(snapshot.credits.balance).map(
                                    (group, groupIndex, groups) => (
                                      <Fragment key={groupIndex}>
                                        {groupIndex > 0 && <wbr />}
                                        {group}
                                        {groupIndex < groups.length - 1 && "\u202f"}
                                      </Fragment>
                                    ),
                                  )}{" "}
                                  credits
                                </span>
                              )}
                              {hasCredits && snapshot.credits?.kind === "unlimited" && (
                                <span>Unlimited credits</span>
                              )}
                              {hasCredits && hasBankedResets && <span aria-hidden="true">·</span>}
                              {hasBankedResets && snapshot.bankedResets != null && (
                                <span>
                                  {integerFormat.format(snapshot.bankedResets)}{" "}
                                  {snapshot.bankedResets === 1 ? "reset" : "resets"}
                                </span>
                              )}
                              {meta.usageUrl && (
                                <UsageLink href={meta.usageUrl} providerName={meta.name} />
                              )}
                            </div>
                          )}
                          {additional.length > 0 && (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => toggleExpanded(account.key)}
                              className="inline-flex min-h-7 pointer-coarse:min-h-11 items-center gap-1 rounded-sm bg-transparent text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring tabular-nums"
                            >
                              <span className="[overflow-wrap:anywhere]">
                                {additional
                                  .map(
                                    (limit) =>
                                      `${shortAdditionalName(limit.name)} ${additionalSummary(limit.windows)}`,
                                  )
                                  .join(" · ")}
                              </span>
                              <DisclosureChevron expanded={expanded} />
                            </button>
                          )}
                        </>
                      ) : (
                        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {reasonText ?? "Unavailable"}
                          </p>
                          {meta.usageUrl && (
                            <UsageLink href={meta.usageUrl} providerName={meta.name} />
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {extra.length > 0 && (
                    <div className="border-t border-border/60 bg-muted/20">
                      <div className="flex flex-wrap gap-x-6 gap-y-2 py-2 pl-3.5">
                        {extra.map((window) => (
                          <WindowMetricCell
                            key={window.id}
                            label={window.name}
                            defaultName=""
                            window={window}
                            now={now}
                            compact
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  {expanded && additional.length > 0 && (
                    <div className="border-t border-border/60 bg-muted/30">
                      {additional.map((limit, limitIndex) => {
                        const addWindows = splitGeneralWindows(limit.windows);
                        return (
                          <Fragment key={`${limit.name}-${limitIndex}`}>
                            <div
                              className={`flex flex-col gap-1.5 py-2 @min-[44rem]:grid @min-[44rem]:items-center @min-[44rem]:gap-x-4 ${LEDGER_GRID}`}
                            >
                              <p className="pl-3.5 text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                                {limit.name}
                              </p>
                              <div className="grid grid-cols-2 gap-3 pl-3.5 @min-[44rem]:contents">
                                <WindowMetricCell
                                  label="5-hour"
                                  defaultName="5 hours"
                                  window={addWindows.fiveHour}
                                  now={now}
                                  compact
                                />
                                <WindowMetricCell
                                  label="Weekly"
                                  defaultName="7 days"
                                  window={addWindows.weekly}
                                  now={now}
                                  compact
                                />
                              </div>
                              <p className="hidden text-xs text-muted-foreground @min-[44rem]:block">
                                Additional limit
                              </p>
                            </div>
                            {addWindows.extra.length > 0 && (
                              <div className="flex flex-wrap gap-x-6 gap-y-2 pb-2 pl-3.5">
                                {addWindows.extra.map((window) => (
                                  <WindowMetricCell
                                    key={window.id}
                                    label={window.name}
                                    defaultName=""
                                    window={window}
                                    now={now}
                                    compact
                                  />
                                ))}
                              </div>
                            )}
                          </Fragment>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
};
