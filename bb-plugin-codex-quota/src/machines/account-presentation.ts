import type { QuotaStatus } from "../quota/contract.js";
import type { QuotaSnapshot, QuotaWindow } from "../quota/quota.js";
import { PROVIDER_META } from "../quota/provider.js";
import type { QuotaProvider } from "../quota/provider.js";
import { formatCompactCountdown } from "../quota/reset-countdown.js";
import type { Machine, MachineAccounts } from "./machines-contract.js";

export const LOW_QUOTA_THRESHOLD = 15;

export const formatPercent = (value: number): string => `${Math.round(value)}%`;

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

export const providerReasonText = function providerReasonText(
  provider: QuotaProvider,
  reason: QuotaStatus["reason"],
): string | null {
  return PROVIDER_META[provider].reasonText[reason] ?? quotaReasonText[reason];
};

const utcStamp = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  month: "short",
  timeZone: "UTC",
});

const utcClock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  timeZone: "UTC",
});

export const formatUtcStamp = function formatUtcStamp(iso: string): string {
  return `${utcStamp.format(new Date(iso))} UTC`;
};

export const formatUtcClock = function formatUtcClock(iso: string): string {
  return `${utcClock.format(new Date(iso))} UTC`;
};

export const isFullInactiveWindow = function isFullInactiveWindow(window: QuotaWindow): boolean {
  return window.remainingPercent === 100 && window.resetAt === null;
};

const isFiveHourName = (window: QuotaWindow) => window.name === "5 hours";
const isWeeklyName = (window: QuotaWindow) => window.name === "7 days";

export const splitGeneralWindows = function splitGeneralWindows(windows: readonly QuotaWindow[]) {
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

const isWeeklyWindow = (window: QuotaWindow) =>
  isWeeklyName(window) || window.id.includes("7d") || window.id.includes("secondary");

export const footerDisplayWindow = function footerDisplayWindow(
  provider: QuotaProvider,
  snapshot: QuotaSnapshot | null,
): QuotaWindow | undefined {
  if (!snapshot) {
    return undefined;
  }
  if (PROVIDER_META[provider].footerWindow === "weekly") {
    const { weekly } = splitGeneralWindows(snapshot.general);
    if (weekly && isWeeklyWindow(weekly)) {
      return weekly;
    }
  }
  return snapshot.general.find((window) => window.id === snapshot.bindingWindowId);
};

export const shortWindowTag = function shortWindowTag(window: QuotaWindow): string {
  if (window.name === "5 hours") {
    return "5h";
  }
  if (window.name === "7 days") {
    return "7d";
  }
  return window.name;
};

export const countdownReading = function countdownReading(
  window: QuotaWindow,
  now: number,
): { text: string; title: string } {
  const text = formatCompactCountdown(window.resetAt, window.remainingPercent, now);
  if (isFullInactiveWindow(window)) {
    return { text, title: "Full · no active window" };
  }
  if (!window.resetAt || text === "Unknown") {
    return { text: "Unknown", title: "Reset time unknown" };
  }
  const stamp = formatUtcStamp(window.resetAt);
  if (text === "Reset due") {
    return { text, title: `Reset due · ${stamp}` };
  }
  return { text, title: `Resets ${stamp}` };
};

const shortMachineId = function shortMachineId(id: string): string {
  return id.length <= 12 ? id : id.slice(-8);
};

export const machineDisplayLabel = function machineDisplayLabel(
  machine: Machine,
  allMachines: readonly Machine[],
): string {
  const repeated = allMachines.filter((item) => item.name === machine.name).length > 1;
  return repeated ? `${machine.name} (${shortMachineId(machine.id)})` : machine.name;
};

export interface AccountIdentity {
  readonly ariaLabel: string;
  readonly hasDisconnected: boolean;
  readonly machineLabels: readonly string[];
  readonly subline: string;
  readonly title: string | null;
}

export const resolveAccountIdentity = function resolveAccountIdentity(
  account: MachineAccounts["accounts"][number],
  accounts: readonly MachineAccounts["accounts"][number][],
  machines: readonly Machine[],
  truncated: boolean,
): AccountIdentity {
  const meta = PROVIDER_META[account.provider];
  const resolved = account.machines.map((id) => machines.find((machine) => machine.id === id));
  const machineLabels = resolved.map((machine) =>
    machine ? machineDisplayLabel(machine, machines) : "Machine",
  );
  const hasDisconnected = resolved.some((machine) => machine && machine.status !== "connected");
  const machineScope = machineLabels.join(" · ");
  const subline = machineScope || meta.sourceCaption;

  if (account.provider === "codex") {
    const codexAccounts = accounts.filter((item) => item.provider === "codex");
    const codexIndex = codexAccounts.indexOf(account);
    const title = codexAccounts.length > 1 || truncated ? `Account ${codexIndex + 1}` : null;
    return {
      ariaLabel: `${title ?? meta.name} allowance`,
      hasDisconnected,
      machineLabels,
      subline,
      title,
    };
  }

  return {
    ariaLabel: machineScope ? `${meta.name} ${machineScope} allowance` : `${meta.name} allowance`,
    hasDisconnected,
    machineLabels,
    subline,
    title: null,
  };
};
