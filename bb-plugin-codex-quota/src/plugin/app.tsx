import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server.js";
import { QuotaBattery } from "../quota/quota-view.js";
import { PROVIDER_META } from "../quota/provider.js";
import { ProviderIcon } from "../quota/provider-icon.js";
import { QuotaFooterRuntime } from "../footer/footer-runtime.js";
import type { FooterTarget } from "../footer/footer-adapter.js";
import { HistoryReadinessSection } from "../history/history-view.js";
import { MachineAccountsStore, footerAllowance } from "../machines/accounts-store.js";
import type {
  AccountsApi,
  AntigravityAccountsApi,
  ProviderFooterSummary,
} from "../machines/accounts-store.js";
import { AccountsTooltip, AccountsActivity, accountDetails } from "../machines/accounts-view.js";
import { LOW_QUOTA_THRESHOLD } from "../machines/account-presentation.js";
import { AccountAllowance } from "../machines/account-allowance.js";
import { MachineReportPanel } from "../machines/report-view.js";
import type { Machine } from "../machines/machines-contract.js";

const shared = new MachineAccountsStore();
const footer = new QuotaFooterRuntime();
const QUOTA_ICON = "codex-quota-battery";
const useAccounts = function useAccounts() {
  return useSyncExternalStore(shared.subscribe, shared.getSnapshot);
};
const useAccountsOwner = function useAccountsOwner() {
  const rpc = useRpc<typeof rpcContract>();
  const reference = useRef(rpc);
  useLayoutEffect(() => {
    reference.current = rpc;
  }, [rpc]);
  useEffect(() => {
    const api: AccountsApi = (input) => reference.current.call("machineAccountsV2", input);
    const antigravityApi: AntigravityAccountsApi = (input) =>
      reference.current.call("machineAntigravityAccounts", input);
    return shared.start(api, antigravityApi);
  }, []);
  return useAccounts();
};
const QuotaRefreshOwner = () => {
  useAccountsOwner();
  useEffect(() => {
    const resume = () => {
      void shared.refresh(false);
    };
    const visible = () => {
      if (document.visibilityState === "visible") {
        resume();
      }
    };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  return null;
};
const MachineManagement = ({ machines }: { machines: Machine[] }) => {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState<string | null>(null);
  const [selection, setSelection] = useState<{
    value: { hostId: string | null; generation: number };
    revision: number;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  const revision = useRef(0);
  const current = useRef(open);
  useLayoutEffect(() => {
    current.current = open;
  }, [open]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      revision.current += 1;
    };
  }, []);
  const manage = async (id: string) => {
    if (!mounted.current || !details.current?.open) {
      return;
    }
    revision.current += 1;
    const request = revision.current;
    setSelection(null);
    setFailed(false);
    if (open === id) {
      setOpen(null);
      return;
    }
    setOpen(id);
    try {
      const next = await rpc.call("selectHost", { hostId: id });
      if (mounted.current && details.current?.open && request === revision.current) {
        if (next.hostId === id) {
          setSelection({ revision: request, value: next });
        } else {
          setFailed(true);
        }
      }
    } catch {
      if (mounted.current && request === revision.current) {
        setFailed(true);
      }
    }
  };
  return (
    <details
      ref={details}
      className="mt-6 border-t border-border pt-4 text-sm"
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          revision.current += 1;
          setOpen(null);
          setSelection(null);
        }
      }}
    >
      <summary className="min-h-9 cursor-pointer rounded-sm text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
        Machine status and collection settings
      </summary>
      {machines.map((machine) => (
        <section key={machine.id} className="border-b border-border py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm [overflow-wrap:anywhere]">{machine.name}</p>
              <p className="mt-1 text-xs text-muted-foreground">{machine.status}</p>
            </div>
            <button
              type="button"
              aria-expanded={open === machine.id}
              disabled={machine.status !== "connected"}
              onClick={() => {
                void manage(machine.id);
              }}
              className="min-h-9 shrink-0 rounded-md border border-border px-3 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            >
              Manage history
            </button>
          </div>
          {open === machine.id && (
            <div className="mt-3">
              {failed && (
                <p className="text-xs text-muted-foreground">
                  Machine history could not be opened. Close and try again.
                </p>
              )}
              {!failed && selection && (
                <HistoryReadinessSection
                  selection={selection.value}
                  selectionRevision={selection.revision}
                  isActive={() =>
                    mounted.current &&
                    details.current?.open === true &&
                    current.current === machine.id &&
                    machine.status === "connected"
                  }
                />
              )}
              {!failed && !selection && (
                <p className="text-xs text-muted-foreground">Opening machine history…</p>
              )}
            </div>
          )}
        </section>
      ))}
      <p className="mt-3 text-xs text-muted-foreground">
        Collector changes and transcript imports require explicit actions on their owning machine.
        Offline summaries are not proof of current collection.
      </p>
    </details>
  );
};
const QuotaPage = () => {
  const state = useAccountsOwner();
  const [refreshRevision, setRefreshRevision] = useState(0);
  const rpc = useRpc<typeof rpcContract>();
  const reference = useRef(rpc);
  useLayoutEffect(() => {
    reference.current = rpc;
  }, [rpc]);
  const reports = useMemo(
    () => ({
      prepare: (input: { refresh: boolean }) =>
        reference.current.call("machinePreparation", { refresh: input.refresh }),
      read: (input: Parameters<typeof rpc.call<"machineReports">>[1]) =>
        reference.current.call("machineReports", input),
      snapshot: (input: Parameters<typeof rpc.call<"machineReportSnapshot">>[1]) =>
        reference.current.call("machineReportSnapshot", input),
    }),
    [],
  );
  const machines = state.data?.machines ?? [];
  return (
    <main className="flex h-full flex-col overflow-y-auto bg-background text-foreground">
      <div className="mx-auto flex min-h-full w-full max-w-[116rem] flex-1 flex-col px-5 py-4 md:px-8 md:py-6">
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h1 className="text-xl font-semibold tracking-tight">Quota</h1>
            <span className="text-xs text-muted-foreground tabular-nums">
              {state.data
                ? `${machines.filter((machine) => machine.status === "connected").length} of ${machines.length} machines`
                : "Status unknown"}
              {state.data?.truncated ? " · machine list incomplete" : ""}
              {state.failed ? " · account refresh failed" : ""}
            </span>
          </div>
          <button
            type="button"
            className="min-h-8 pointer-coarse:min-h-11 shrink-0 rounded-md border border-border px-2.5 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            disabled={state.codexLoading}
            onClick={() => {
              void shared.refresh(true);
              setRefreshRevision((value) => value + 1);
            }}
          >
            Refresh
          </button>
        </header>
        <AccountAllowance data={state.data} now={state.now} loading={state.loading} />
        <section className="mt-6 flex min-h-0 flex-1 flex-col" aria-label="Recorded usage">
          <MachineReportPanel
            now={state.now}
            snapshot={reports.snapshot}
            read={reports.read}
            prepare={reports.prepare}
            refreshRevision={refreshRevision}
          />
        </section>
      </div>
    </main>
  );
};
const UsageSettings = () => {
  const state = useAccountsOwner();
  return (
    <section className="min-w-0" aria-label="Usage collection settings">
      <button
        type="button"
        disabled={state.codexLoading}
        className="min-h-8 pointer-coarse:min-h-11 rounded-md border border-border px-2.5 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        onClick={() => {
          void shared.refresh(true);
        }}
      >
        Refresh
      </button>
      <div className="mt-4 min-w-0">
        <AccountAllowance data={state.data} now={state.now} loading={state.loading} />
      </div>
      <AccountsActivity
        data={state.data}
        now={state.now}
        loading={state.codexLoading}
        refresh={() => {
          void shared.refresh(true, true);
        }}
      />
      <MachineManagement machines={state.data?.machines ?? []} />
    </section>
  );
};
const quotaAccessibleLabel = function quotaAccessibleLabel(
  summary: {
    known: boolean;
    label: string;
    providers: readonly ProviderFooterSummary[];
  },
  detail: string,
): string {
  const compact =
    summary.providers.length > 1
      ? summary.providers
          .map(
            (item) =>
              `${PROVIDER_META[item.provider].name} ${item.remaining === null ? "unavailable" : `${Math.round(item.remaining)}%`}`,
          )
          .join(", ")
      : summary.label;
  return `${summary.known ? "Lowest known" : "Lowest"} account allowance; ${compact}${summary.known ? "; some accounts unavailable or unverified" : ""}. ${detail}`;
};
const SidebarQuotaBadge = ({ descriptionId }: { descriptionId?: string }) => {
  const state = useAccounts();
  const summary = footerAllowance(state.data, state.now, state.owners > 0);
  const detail = accountDetails(state.data, state.now).join(". ");
  const label = quotaAccessibleLabel(summary, detail);
  const singleRemaining = summary.providers[0]?.remaining ?? null;
  const singleLow = singleRemaining !== null && singleRemaining <= LOW_QUOTA_THRESHOLD;
  return (
    <>
      {summary.providers.length > 1 ? (
        <span
          className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-semibold tabular-nums text-foreground"
          aria-label={label}
          title={label}
        >
          {summary.providers.map((item, index) => {
            const isLow = item.remaining !== null && item.remaining <= LOW_QUOTA_THRESHOLD;
            return (
              <Fragment key={item.provider}>
                {index > 0 && (
                  <span className="font-normal text-muted-foreground" aria-hidden="true">
                    ·
                  </span>
                )}
                <span
                  className={`inline-flex items-center gap-1 ${isLow ? "text-destructive" : ""}`}
                >
                  <ProviderIcon provider={item.provider} />
                  <span>{item.remaining === null ? "—" : `${Math.round(item.remaining)}%`}</span>
                </span>
              </Fragment>
            );
          })}
        </span>
      ) : (
        <span
          className={`inline-flex min-w-[4ch] whitespace-nowrap items-baseline gap-1.5 text-left text-xs font-semibold tabular-nums ${
            singleLow ? "text-destructive" : "text-foreground"
          }`}
          aria-label={label}
          title={label}
        >
          {summary.label}
        </span>
      )}
      {descriptionId && (
        <span id={descriptionId} className="sr-only">
          {label}
        </span>
      )}
    </>
  );
};
const useQuotaNavigationBadge = function useQuotaNavigationBadge() {
  const state = useAccounts();
  const summary = footerAllowance(state.data, state.now, state.owners > 0);
  const detail = accountDetails(state.data, state.now).join(". ");
  return {
    label: quotaAccessibleLabel(summary, detail),
    text: summary.label,
  };
};
const QuotaBatteryIcon = ({ className }: { className?: string }) => {
  const state = useAccounts();
  const summary = footerAllowance(state.data, state.now, state.owners > 0);
  return (
    <QuotaBattery
      view={summary.view}
      now={state.now}
      ready={state.owners > 0}
      className={className}
    />
  );
};
const FooterQuotaBadge = ({ target }: { target: FooterTarget }) => {
  const state = useAccounts();
  const [position, setPosition] = useState<{ left: number; bottom: number } | null>(null);
  const over = useRef(false);
  useLayoutEffect(() => target.commit(), [target]);
  useEffect(() => {
    const button = target.trigger;
    const document = button.ownerDocument;
    const window = document.defaultView;
    if (!window) {
      throw new Error("Quota footer requires a window.");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dismissed = false;
    const show = () => {
      clearTimeout(timer);
      if (dismissed) {
        return;
      }
      const box = button.getBoundingClientRect();
      setPosition({
        bottom: window.innerHeight - box.top + 8,
        left: Math.max(8, Math.min(box.left - 8, window.innerWidth - 304)),
      });
    };
    const hide = () => {
      dismissed = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!over.current && document.activeElement !== button) {
          setPosition(null);
        }
      }, 120);
    };
    const dismiss = () => {
      dismissed = true;
      over.current = false;
      clearTimeout(timer);
      setPosition(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss();
      }
    };
    button.addEventListener("mouseenter", show);
    button.addEventListener("mouseleave", hide);
    button.addEventListener("focus", show);
    button.addEventListener("blur", hide);
    button.addEventListener("click", dismiss);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", dismiss);
    document.addEventListener("scroll", dismiss, true);
    return () => {
      clearTimeout(timer);
      button.removeEventListener("mouseenter", show);
      button.removeEventListener("mouseleave", hide);
      button.removeEventListener("focus", show);
      button.removeEventListener("blur", hide);
      button.removeEventListener("click", dismiss);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", dismiss, true);
    };
  }, [target]);
  return (
    <>
      {createPortal(<SidebarQuotaBadge descriptionId={target.descriptionId} />, target.container)}
      {position &&
        createPortal(
          <div
            className="fixed z-[60]"
            style={position}
            onMouseEnter={() => {
              over.current = true;
            }}
            onMouseLeave={() => {
              over.current = false;
              setPosition(null);
            }}
          >
            <div role="tooltip">
              <AccountsTooltip data={state.data} now={state.now} />
            </div>
          </div>,
          target.container.ownerDocument.body,
        )}
    </>
  );
};
const QuotaFooter = function QuotaFooter() {
  const navigate = useBbNavigate();
  const targets = useSyncExternalStore(footer.subscribe, footer.getSnapshot);
  useLayoutEffect(() => footer.bindNavigation(() => navigate.toPluginPanel("quota")), [navigate]);
  return targets.map((target) => <FooterQuotaBadge key={target.container.id} target={target} />);
};
export default definePluginApp((app) => {
  app.experimental_icons.register({ component: QuotaBatteryIcon, name: QUOTA_ICON });
  app.contentScripts.register({
    id: "quota-footer",
    mount: ({ pluginId, signal }) => footer.mount(pluginId, signal),
  });
  app.experimental_sidebarFooter.register({
    icon: QUOTA_ICON,
    id: "quota",
    kind: "action",
    label: "Quota",
    onActivate: footer.activate,
  });
  app.slots.experimental_appOverlay({ component: QuotaFooter, id: "quota-footer" });
  app.slots.experimental_appOverlay({ component: QuotaRefreshOwner, id: "quota-refresh" });
  app.slots.settingsSection({
    component: UsageSettings,
    id: "usage-settings",
    title: "Usage collection",
  });
  app.slots.navPanel({
    component: QuotaPage,
    experimental_useBadge: useQuotaNavigationBadge,
    icon: QUOTA_ICON,
    id: "quota",
    path: "quota",
    title: "Quota",
  });
});
