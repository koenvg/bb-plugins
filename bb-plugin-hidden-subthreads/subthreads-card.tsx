import {
  experimental_CollapsibleStackCard as CollapsibleStackCard,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  experimental_useRpcQuery,
  type PluginComposerThreadRowStatus,
  useBbNavigate,
  useComposer,
} from "@get-bb/plugin-sdk/app";
import type { MouseEvent } from "react";
import { useMemo } from "react";
import { type HiddenChildStatus, type ParentHiddenRollup, rpcContract } from "./contract";

const EMPTY_BY_PARENT: Readonly<Record<string, ParentHiddenRollup>> = {};
const EMPTY_INPUT = {};

export const useHiddenSubthreadsByParent = (): Readonly<Record<string, ParentHiddenRollup>> => {
  const { data } = experimental_useRpcQuery({
    contract: rpcContract,
    input: EMPTY_INPUT,
    method: "listHiddenSubthreads",
  });
  return data?.byParent ?? EMPTY_BY_PARENT;
};

interface StatusView {
  readonly badgeClassName: string;
  readonly icon: PluginComposerThreadRowStatus["icon"];
  readonly iconClassName: string;
  readonly label: string;
}

const STATUS_VIEW: Readonly<Record<HiddenChildStatus, StatusView>> = {
  active: {
    badgeClassName: "border-primary/20 bg-primary/10 text-primary",
    icon: "Bot",
    iconClassName: "text-primary",
    label: "Active",
  },
  error: {
    badgeClassName: "border-destructive/20 bg-destructive/10 text-destructive",
    icon: "AlertCircle",
    iconClassName: "text-destructive",
    label: "Error",
  },
  pending: {
    badgeClassName: "border-border bg-muted text-muted-foreground",
    icon: "Clock",
    iconClassName: "text-muted-foreground",
    label: "Pending",
  },
  starting: {
    badgeClassName: "border-border bg-muted text-muted-foreground",
    icon: "Clock",
    iconClassName: "text-muted-foreground",
    label: "Starting",
  },
  stopping: {
    badgeClassName: "border-border bg-muted text-muted-foreground",
    icon: "Clock",
    iconClassName: "text-muted-foreground",
    label: "Stopping",
  },
};

const isUnmodifiedPrimaryClick = (event: MouseEvent<HTMLAnchorElement>): boolean =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

export const HiddenSubthreadsBanner = () => {
  const { scope } = useComposer();
  const byParent = useHiddenSubthreadsByParent();
  const { providers } = experimental_useProviders();
  const navigate = useBbNavigate();

  const providerById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  );

  if (scope.kind !== "thread") {
    return null;
  }

  const rollup = byParent[scope.threadId];
  if (!rollup) {
    return null;
  }

  return (
    <CollapsibleStackCard
      icon="Bot"
      isActive={rollup.sidebarRowStatus !== null}
      label="Hidden subthreads"
      title={rollup.cardTitle}
    >
      <ul
        aria-label="Hidden subthreads"
        className="max-h-60 divide-y divide-border overflow-y-auto"
      >
        {rollup.entries.map((entry) => {
          const view = STATUS_VIEW[entry.status];
          const provider = providerById.get(entry.providerId);
          const providerLabel = provider?.displayName ?? entry.providerId;

          return (
            <li key={entry.id}>
              <a
                className="flex items-start gap-2.5 px-3 py-2 text-left hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                href={entry.href}
                onClick={(event) => {
                  if (event.defaultPrevented || !isUnmodifiedPrimaryClick(event)) {
                    return;
                  }
                  event.preventDefault();
                  navigate.toThread(entry.id);
                }}
              >
                <span aria-hidden="true" className="mt-0.5 flex shrink-0 items-center gap-1.5">
                  <Icon className={`size-3.5 ${view.iconClassName}`} name={view.icon} />
                  <ProviderIcon
                    className="size-3.5 shrink-0"
                    provider={provider ?? { id: entry.providerId }}
                    providerKind="agent"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-xs font-medium leading-snug text-foreground">
                    {entry.displayTitle}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] leading-tight text-muted-foreground">
                    <span className="font-mono">{entry.id}</span>
                    <span aria-hidden="true">·</span>
                    <span>{providerLabel}</span>
                  </span>
                </span>
                <span
                  className={`mt-0.5 shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${view.badgeClassName}`}
                >
                  {view.label}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </CollapsibleStackCard>
  );
};
