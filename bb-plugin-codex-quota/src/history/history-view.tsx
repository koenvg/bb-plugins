import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../plugin/server.js";
import { historyReadinessSchema, historyUnavailable } from "./history-contract.js";
import type {
  HistoryReadiness,
  CollectorAction,
  HistoryRequest,
  CollectorRequest,
  LegacyConfirmation,
} from "./history-contract.js";
import { ImportPanel } from "./import/import-view.js";
import type { ImportCommand } from "./import/import-contract.js";
import { IdentityTotals } from "./identity/identity-view.js";

interface Selection {
  hostId: string | null;
  generation: number;
}
interface Props {
  importCall?: (
    input: HistoryRequest & {
      command: ImportCommand;
    },
  ) => Promise<unknown>;
  onOpenThread?: (threadId: string) => void;
  selection: Selection;
  selectionPending?: boolean;
  selectionRevision?: number;
  isActive?: () => boolean;
  read: (input: HistoryRequest) => Promise<unknown>;
  control?: (input: CollectorRequest) => Promise<unknown>;
}
const reasonText: Record<HistoryReadiness["reason"], string> = {
  "collector-incompatible": "Collector is incompatible on this host. Quota still works.",
  "foreign-host": "History request does not match the selected host.",
  "host-offline": "Selected host is offline. History readiness is unavailable.",
  "no-selection": "Select a host to check history readiness.",
  "not-configured": "History not configured on this host.",
  ok: "History storage and collector asset are compatible. Writer activation is not confirmed.",
  "retirement-incomplete":
    "Legacy retirement is incomplete. Check the stop confirmation and storage status. Quota still works.",
  "selection-changed": "Host selection changed. Check readiness again.",
  "storage-incompatible": "History storage is incompatible. Existing data is unchanged.",
  "storage-unavailable": "History storage is unavailable on this host. Quota still works.",
  unsupported: "History readiness is unavailable in this plugin or host version.",
};
const storageText = {
  compatible: "compatible",
  incompatible: "incompatible",
  unavailable: "unavailable",
  unchecked: "not checked",
  unconfigured: "compatible, no database yet",
};
const collectorText = {
  "compatible-v1": "compatible asset, fenced writer protocol 2",
  incompatible: "incompatible",
  missing: "missing",
  unchecked: "not checked",
};
const collectorActionLabels = {
  install: "Install collector",
  pause: "Pause capture",
  repair: "Repair collector",
  resume: "Resume capture",
};
const readinessStatus = function readinessStatus(
  selectionPending: boolean,
  hostId: string | null,
  current: HistoryReadiness | null,
): string {
  let readiness = reasonText["no-selection"];
  if (selectionPending) {
    readiness = "Changing selected host. History readiness is pending.";
  } else if (hostId) {
    readiness = "Checking selected-host history readiness…";
    if (current) {
      readiness =
        current.reason === "ok" && current.writer === "observed"
          ? "History storage and collector asset are compatible. Coverage is partial."
          : reasonText[current.reason];
    }
  }
  return readiness;
};
type ReadinessInputs = Omit<Props, "importCall" | "onOpenThread"> & {
  selectionPending: boolean;
  selectionRevision: number;
};
const useReadiness = function useReadiness({
  selection,
  read,
  control,
  selectionPending,
  selectionRevision,
  isActive,
}: ReadinessInputs) {
  const key = `${selection.hostId ?? ""}:${selection.generation}:${selectionRevision}:${selectionPending}`;
  const [attempt, setAttempt] = useState(0);
  const [observation, setObservation] = useState<{
    key: string;
    attempt: number;
    view: HistoryReadiness;
  } | null>(null);
  const readRef = useRef(read);
  const controlRef = useRef(control);
  const activeRef = useRef(isActive);
  const [controlling, setControlling] = useState<string | null>(null);
  const [acknowledgment, setAcknowledgment] = useState<string | null>(null);
  const scope = `${key}:${attempt}`;
  const latestScope = useRef(scope);
  useLayoutEffect(() => {
    readRef.current = read;
    controlRef.current = control;
    activeRef.current = isActive;
    latestScope.current = scope;
  }, [read, control, isActive, scope]);
  useEffect(() => {
    if (selectionPending || !selection.hostId) {
      return;
    }
    let active = true;
    const valid = () => active && latestScope.current === scope && (activeRef.current?.() ?? true);
    const input = { generation: selection.generation, hostId: selection.hostId };
    void Promise.resolve()
      .then(() => (valid() ? readRef.current(input) : null))
      .then((value) => {
        const parsed = historyReadinessSchema.safeParse(value);
        if (!valid()) {
          return;
        }
        return setObservation({
          attempt,
          key,
          view: parsed.success ? parsed.data : historyUnavailable("unsupported"),
        });
      })
      .catch(() => {
        if (valid()) {
          setObservation({ attempt, key, view: historyUnavailable("unsupported") });
        }
      });
    return () => {
      active = false;
    };
  }, [scope, key, attempt, selection.hostId, selection.generation, selectionPending]);
  const mounted = useRef(true);
  const activate = (action: CollectorAction, confirmation?: LegacyConfirmation) => {
    if (selectionPending || !selection.hostId || controlling === key || !controlRef.current) {
      return;
    }
    const capturedScope = latestScope.current;
    const valid = () =>
      mounted.current && latestScope.current === capturedScope && (activeRef.current?.() ?? true);
    const input = {
      action,
      generation: selection.generation,
      hostId: selection.hostId,
      ...(confirmation ? { confirmation } : {}),
    };
    setAcknowledgment(null);
    setControlling(key);
    void Promise.resolve()
      .then(() => (valid() ? controlRef.current?.(input) : null))
      .then((value) => {
        if (!valid()) {
          return;
        }
        const parsed = historyReadinessSchema.safeParse(value);
        return setObservation({
          attempt,
          key,
          view: parsed.success ? parsed.data : historyUnavailable("unsupported"),
        });
      })
      .catch(() => {
        if (valid()) {
          setObservation({ attempt, key, view: historyUnavailable("unsupported") });
        }
      })
      .finally(() => {
        if (valid()) {
          setControlling(null);
        }
      });
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current =
    !selectionPending && observation?.key === key && observation.attempt === attempt
      ? observation.view
      : null;
  const loading = selectionPending || (!!selection.hostId && !current);
  const retirement = current?.health?.legacyRetirement;
  const confirmationScope = `${scope}:${retirement?.token ?? ""}`;
  const retirementDisabled =
    loading || controlling === key || current?.collection?.enabled !== false;
  const readiness = readinessStatus(selectionPending, selection.hostId, current);
  return {
    acknowledgment,
    activate,
    confirmationScope,
    controlling,
    current,
    key,
    loading,
    readiness,
    retirement,
    retirementDisabled,
    setAcknowledgment,
    setAttempt,
  };
};
type Health = NonNullable<HistoryReadiness["health"]>;
const retirementInProgress = function retirementInProgress(
  retirement: Health["legacyRetirement"],
): boolean {
  return (
    retirement?.phase === "ingesting" ||
    retirement?.phase === "retaining" ||
    retirement?.phase === "complete"
  );
};
const StorageHealth = ({
  health,
  retirement,
  controllable,
  retirementDisabled,
  acknowledgment,
  setAcknowledgment,
  confirmationScope,
  activate,
}: {
  health: Health;
  retirement: Health["legacyRetirement"];
  controllable: boolean;
  retirementDisabled: boolean;
  acknowledgment: string | null;
  setAcknowledgment: (key: string | null) => void;
  confirmationScope: string;
  activate: (action: CollectorAction, confirmation?: LegacyConfirmation) => void;
}) => (
  <details className="mt-3 min-w-0 text-muted-foreground">
    <summary className="cursor-pointer focus-visible:outline-2 focus-visible:outline-ring">
      Storage health and retention
    </summary>
    <p className="mt-2">Storage health: {health.state}. Quota is independent of history storage.</p>
    <p className="mt-2 break-words">
      Detailed records from {health.detailFrom}. Compact tokens and captured costs from{" "}
      {health.compactFrom}. Older token classes are unavailable, not zero.
    </p>
    <p className="mt-2">
      {health.pending
        ? "Bounded retention or backfill work remains. Check readiness to continue."
        : "No pending database retention work."}
    </p>
    {(health.legacyLogsPending || retirement) && (
      <div className="mt-3 min-w-0">
        <p>
          Legacy retirement: {retirement?.phase ?? "required"}. Capture must be paused before
          preparing the stop proof.
        </p>
        <p className="mt-2">
          Fence old writers, then confirm that every legacy process exited or loaded the new writer.
          Quiet files, repair and one new event are not stop proof. No session restarts
          automatically.
        </p>
        {retirement?.reason && (
          <p className="mt-2">
            Retirement work is incomplete: {retirement.reason}. No missing data is treated as zero.
          </p>
        )}
        {retirement?.expiresAt && (
          <p className="mt-2 break-words">Stop confirmation expires at {retirement.expiresAt}.</p>
        )}
        {controllable && (
          <div className="mt-3 flex flex-col items-start gap-2">
            <button
              type="button"
              className="rounded-md border border-border px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              disabled={retirementDisabled || retirementInProgress(retirement)}
              onClick={() => activate("prepare-legacy")}
            >
              Prepare legacy stop proof
            </button>
            {retirement?.phase === "awaiting-confirmation" && (
              <>
                <label className="flex min-w-0 items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    disabled={retirementDisabled}
                    checked={acknowledgment === confirmationScope}
                    onChange={(event) =>
                      setAcknowledgment(event.target.checked ? confirmationScope : null)
                    }
                  />
                  <span>
                    Every legacy process has exited or loaded the new writer. I confirm that no
                    legacy writer can still append.
                  </span>
                </label>
                <button
                  type="button"
                  className="rounded-md border border-border px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                  disabled={
                    retirementDisabled || acknowledgment !== confirmationScope || !retirement.token
                  }
                  onClick={() =>
                    retirement.token &&
                    activate("retire-legacy", {
                      legacyWritersStopped: true,
                      token: retirement.token,
                    })
                  }
                >
                  Retire stopped legacy logs
                </button>
              </>
            )}
            <p>
              Only expired records in fixed plugin-owned legacy logs are removed. Retained event
              bodies and confirmations stay available. Check readiness to continue bounded work.
            </p>
          </div>
        )}
      </div>
    )}
    {health.recoveryGaps.map((gap) => (
      <p key={gap.start} className="mt-2 break-words">
        Recovery gap: {gap.start} to {gap.end}. Retained sources cannot prove complete
        reconstruction. Missing history is not zero usage.
      </p>
    ))}
    <p className="mt-2">
      Only confirmed corruption moves this plugin&apos;s database and sidecars into quarantine.
      Newer schemas and unrelated storage stay unchanged. No transcript scan runs.
    </p>
  </details>
);
const WorkspaceCollection = ({
  collection,
  onOpenThread,
}: {
  collection: NonNullable<HistoryReadiness["collection"]>;
  onOpenThread: Props["onOpenThread"];
}) => (
  <div className="mt-3 min-w-0">
    <h3 className="font-semibold">Selected-host workspace totals</h3>
    <p className="mt-2">
      Capture {collection.enabled ? "enabled" : "paused"}. First observation boundary:{" "}
      {collection.firstObservedAt}.
    </p>
    <p className="mt-2 text-muted-foreground">
      Partial coverage. Other sessions may not have loaded the writer. {collection.pauseCount} pause
      intervals. {collection.invalidRecords} invalid records. {collection.conflictingEntries}{" "}
      conflicting entries excluded from totals. {collection.unconfirmedEvents} events lack entry
      confirmation.{" "}
      {collection.backlog
        ? "Reconciliation backlog remains. Check readiness to continue."
        : "No current reconciliation backlog."}
    </p>
    <p className="mt-2 text-muted-foreground">
      Shared workspace paths count once. These are not per-thread totals or complete account
      history.
    </p>
    {!collection.workspaces.length && (
      <p className="mt-2">No captured usage yet. Unknown coverage is not zero usage.</p>
    )}
    <ul className="mt-2 space-y-2">
      {collection.workspaces.map((row) => (
        <li key={row.workspace} className="break-words">
          <span className="[overflow-wrap:anywhere]">{row.workspace}</span>:{" "}
          {row.totalTokens.toLocaleString()} recorded tokens, {row.events} events
        </li>
      ))}
    </ul>
    {collection.truncated && <p>Only the first 50 workspace rows are shown.</p>}
    {collection.attribution && (
      <IdentityTotals view={collection.attribution} onOpenThread={onOpenThread} />
    )}
  </div>
);
export const HistoryReadinessPanel = ({
  selection,
  read,
  control,
  importCall,
  onOpenThread,
  selectionPending = false,
  selectionRevision = 0,
  isActive,
}: Props) => {
  const {
    key,
    loading,
    readiness,
    current,
    retirement,
    retirementDisabled,
    controlling,
    acknowledgment,
    setAcknowledgment,
    confirmationScope,
    activate,
    setAttempt,
  } = useReadiness({ control, isActive, read, selection, selectionPending, selectionRevision });
  return (
    <section
      className="mt-4 min-w-0 border-t border-border pt-4 text-sm"
      aria-label="History readiness"
      aria-busy={loading}
    >
      <h2 className="font-semibold">History readiness</h2>
      <p className="mt-2 text-muted-foreground" aria-live="polite">
        {readiness}
      </p>
      {current && (
        <div className="mt-3 text-muted-foreground">
          <p>Storage: {storageText[current.storage]}.</p>
          <p>Collector: {collectorText[current.collector]}.</p>
          <p>
            Writer activation:{" "}
            {current.writer === "observed" ? "observed in captured records" : "unconfirmed"}. This
            is not proof of complete history.
          </p>
        </div>
      )}
      {current?.health && (
        <StorageHealth
          health={current.health}
          retirement={retirement}
          controllable={!!control}
          retirementDisabled={retirementDisabled}
          acknowledgment={acknowledgment}
          setAcknowledgment={setAcknowledgment}
          confirmationScope={confirmationScope}
          activate={activate}
        />
      )}
      {current?.collection && (
        <WorkspaceCollection collection={current.collection} onOpenThread={onOpenThread} />
      )}
      <button
        type="button"
        className="mt-3 rounded-md border border-border px-3 py-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        disabled={!selection.hostId || loading || controlling === key}
        onClick={() => setAttempt((value) => value + 1)}
      >
        Check readiness
      </button>
      <details className="mt-4 text-muted-foreground">
        <summary className="cursor-pointer focus-visible:outline-2 focus-visible:outline-ring">
          Collection and privacy
        </summary>
        <p className="mt-2">
          This check does not install a collector or import history. It does not read transcripts or
          use account credentials.
        </p>
        <p className="mt-2">
          Installation enables new capture. Restart existing Pi sessions yourself to load or repair
          this extension. No session restarts automatically.
        </p>
        <p className="mt-2">
          The installed Pi extension can outlive BB&apos;s UI or plugin. Closing this page or
          disabling BB does not stop capture. Pause on the selected host to stop new writes.
          Already-owned writes can finish.
        </p>
        <p className="mt-2">
          Repair preserves earlier events, the first boundary, and paused state. Unknown or zero
          prices stay missing. Captured costs are not subscription spending.
        </p>
        {control && (
          <div className="mt-3 flex flex-wrap gap-2">
            {(["install", "repair", "pause", "resume"] as const).map((action) => (
              <button
                key={action}
                type="button"
                className="rounded-md border border-border px-3 py-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                disabled={
                  !selection.hostId ||
                  loading ||
                  controlling === key ||
                  (action === "install" && !!current?.collection) ||
                  ((action === "pause" || action === "resume") && !current?.collection) ||
                  (action === "pause" && current?.collection?.enabled === false) ||
                  (action === "resume" && current?.collection?.enabled === true)
                }
                onClick={() => activate(action)}
              >
                {collectorActionLabels[action]}
              </button>
            ))}
          </div>
        )}
        {controlling === key && (
          <output className="block">Updating selected-host collector…</output>
        )}
      </details>
      {importCall && (
        <ImportPanel
          isActive={isActive}
          selection={selection}
          selectionPending={selectionPending}
          selectionRevision={selectionRevision}
          call={importCall}
        />
      )}
      {current?.attribution && (
        <IdentityTotals view={current.attribution} onOpenThread={onOpenThread} />
      )}
    </section>
  );
};
export const HistoryReadinessSection = ({
  selection,
  selectionPending,
  selectionRevision,
  isActive,
}: Omit<Props, "read" | "control">) => {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const rpcRef = useRef(rpc);
  useLayoutEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);
  const history = useMemo(
    () => ({
      control: (input: CollectorRequest) => rpcRef.current.call("collectorControl", input),
      importCall: (
        input: HistoryRequest & {
          command: ImportCommand;
        },
      ) => rpcRef.current.call("historicalImport", input),
      read: (input: HistoryRequest) => rpcRef.current.call("historyReadiness", input),
    }),
    [],
  );
  return (
    <HistoryReadinessPanel
      isActive={isActive}
      importCall={history.importCall}
      onOpenThread={(threadId) => navigate.toThread(threadId)}
      selection={selection}
      selectionPending={selectionPending}
      selectionRevision={selectionRevision}
      read={history.read}
      control={history.control}
    />
  );
};
