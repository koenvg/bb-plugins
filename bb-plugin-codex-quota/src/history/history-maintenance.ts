import { lstat } from "node:fs/promises";
import nodePath from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  collectionSchema,
  historyReadinessSchema,
  historyUnavailable,
} from "./history-contract.js";
import type { HistoryReadiness, CollectorAction, LegacyConfirmation } from "./history-contract.js";
import { loadHistoryStorage, inspectHistoryStorage } from "./storage/history-storage.js";
import type { HistoryDatabase, HistoryDatabaseFactory } from "./storage/history-storage.js";
import {
  inspectCollectorAsset,
  readCollectorCompatibility,
  validHostDataDir,
} from "./collection/collector-compatibility.js";
import {
  replaceExistingCollector,
  readControlRecord,
  controlCollector,
  readControl,
  readHistoryControl,
  safeDirectory,
} from "./collection/collector-control.js";
import { reconcileCollector } from "./storage/history-ingest.js";
import {
  collectionView,
  initializeHistory,
  historyObserved,
} from "./storage/history-projection.js";
import { maintainHistory, retentionState } from "./storage/history-retention.js";
import { confirmedCorruption, recoverHistory, saveBoundary } from "./storage/history-recovery.js";
import { pruneCollectorLogs } from "./collection/history-logs.js";
import { maintainLegacy } from "./collection/history-legacy.js";
import type { IdentityBatch } from "./identity/identity-contract.js";
import {
  initializeIdentityStorage,
  acceptIdentityBatch,
  reconcileIdentity,
  identityView,
} from "./identity/identity-storage.js";
import { maintenanceUnavailable, repairResultSchema } from "./collector-maintenance-contract.js";
import type { RepairResult } from "./collector-maintenance-contract.js";

const { join } = nodePath;
export interface HistoryReadContext {
  signal: AbortSignal;
  dataDir: string;
  identities?: IdentityBatch;
}
export interface HistoryDependencies {
  storage?: () => Promise<HistoryDatabaseFactory | null>;
  codexHome?: () => string;
  antigravityHome?: () => string;
  antigravityRead?: () => void;
  antigravityLines?: number;
  nativeRead?: () => void;
  nativeLines?: number;
  agentDir?: () => string;
  collector?: (dataDir: string) => Promise<HistoryReadiness["collector"]>;
  now?: () => number;
  bodyRead?: () => void;
  ingestBytes?: number;
  ingestRows?: number;
  maintenanceRows?: number;
  retirementRows?: number;
  retirementCheckpoint?: (step: string) => void;
}
const missing = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
/** The mutable readiness path. Read-only calendar reports never enter it. */
const stateForReadiness = function stateForReadiness(
  reason: HistoryReadiness["reason"],
): HistoryReadiness["state"] {
  if (reason === "ok") {
    return "available";
  }
  return reason === "not-configured" ? "not-configured" : "unavailable";
};
const inspectExistingStorage = async function inspectExistingStorage(
  factory: HistoryDatabaseFactory,
  directory: string,
  path: string,
): Promise<HistoryReadiness["storage"]> {
  let storage: HistoryReadiness["storage"] = "unconfigured";
  try {
    const folder = await lstat(directory);
    if (!folder.isDirectory() || folder.isSymbolicLink()) {
      storage = "incompatible";
    } else {
      const file = await lstat(path);
      storage =
        !file.isFile() || file.isSymbolicLink()
          ? "incompatible"
          : await inspectHistoryStorage(factory, path);
    }
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
  }
  return storage;
};
const isCaptureAction = function isCaptureAction(
  action: CollectorAction | undefined,
): action is Exclude<CollectorAction, "prepare-legacy" | "retire-legacy"> {
  return action !== undefined && action !== "prepare-legacy" && action !== "retire-legacy";
};
const collectorHealth = function collectorHealth(
  db: HistoryDatabase,
  maintenance: ReturnType<typeof maintainHistory>,
  logs: Awaited<ReturnType<typeof pruneCollectorLogs>>,
  legacy: Awaited<ReturnType<typeof maintainLegacy>>,
): NonNullable<HistoryReadiness["health"]> {
  const gaps = db
    .prepare("SELECT started AS start,ended AS end FROM history_recovery LIMIT 1")
    .all() as {
    start: string;
    end: string;
  }[];
  let health: "recovered" | "maintenance" | "healthy" = "healthy";
  if (gaps.length) {
    health = "recovered";
  } else if (
    maintenance.pending ||
    logs.pending ||
    logs.legacyLogsPending ||
    legacy.failed ||
    (!!legacy.status && legacy.status.phase !== "complete")
  ) {
    health = "maintenance";
  }
  return {
    compactFrom: maintenance.compact,
    detailFrom: maintenance.detail,
    legacyLogsPending: logs.legacyLogsPending,
    legacyRetirement: legacy.status,
    pending:
      maintenance.pending ||
      logs.pending ||
      (!!legacy.status && legacy.status.phase !== "complete"),
    recoveryGaps: gaps,
    state: health,
  };
};
type PreservedCollection = Pick<
  NonNullable<HistoryReadiness["collection"]>,
  "enabled" | "firstObservedAt" | "pauseCount"
>;
const validDirectory = async (target: string) => {
  const stat = await lstat(target);
  return stat.isDirectory() && !stat.isSymbolicLink();
};
const recheckRepairStorage = async function recheckRepairStorage(
  factory: HistoryDatabaseFactory,
  dataDir: string,
  directory: string,
  path: string,
  backlog: boolean,
  preserved: PreservedCollection,
): Promise<"storage-ineligible" | "collection-invalid" | undefined> {
  if (!(await validDirectory(dataDir)) || !(await validDirectory(directory))) {
    return "storage-ineligible";
  }
  const file = await lstat(path);
  if (
    !file.isFile() ||
    file.isSymbolicLink() ||
    (await inspectHistoryStorage(factory, path)) !== "compatible"
  ) {
    return "storage-ineligible";
  }
  const db = factory(path, true);
  try {
    const currentEnabled = await readHistoryControl(db, directory);
    if (currentEnabled === null) {
      return "collection-invalid";
    }
    const current = collectionView(db, currentEnabled, backlog);
    if (
      !collectionSchema.safeParse(current).success ||
      current.enabled !== preserved.enabled ||
      current.firstObservedAt !== preserved.firstObservedAt ||
      current.pauseCount !== preserved.pauseCount
    ) {
      return "collection-invalid";
    }
  } finally {
    db.close();
  }
  return undefined;
};
const verifyRepair = async function verifyRepair(
  factory: HistoryDatabaseFactory,
  directory: string,
  path: string,
  dataDir: string,
  agentDir: string,
  published: Awaited<ReturnType<typeof replaceExistingCollector>>,
  preserved: PreservedCollection,
  readiness: HistoryReadiness & {
    collection: NonNullable<HistoryReadiness["collection"]>;
  },
  signal: AbortSignal,
): Promise<RepairResult | undefined> {
  if (
    (await inspectHistoryStorage(factory, path)) !== "compatible" ||
    (await inspectCollectorAsset(agentDir, dataDir, true)) !== "compatible" ||
    JSON.stringify(await readControlRecord(directory)) !== JSON.stringify(published)
  ) {
    return undefined;
  }
  const verified = factory(path, true);
  try {
    const actualEnabled = await readHistoryControl(verified, directory);
    if (actualEnabled === null) {
      return undefined;
    }
    const collection = collectionView(verified, actualEnabled, readiness.collection.backlog);
    const result = repairResultSchema.safeParse({
      kind: "repaired",
      preserved,
      readiness: {
        ...readiness,
        collection: {
          ...collection,
          attribution: readiness.collection.attribution,
        },
        collector: "compatible-v1",
        reason: "ok",
        state: "available",
      },
    });
    signal.throwIfAborted();
    return result.success ? result.data : undefined;
  } finally {
    verified.close();
  }
};
const handleReadFailure = async function handleReadFailure(
  context: HistoryReadContext,
  error: unknown,
  factory: HistoryDatabaseFactory | null,
  directory: string,
  now: number,
  retried: boolean,
  retry: () => Promise<HistoryReadiness>,
): Promise<HistoryReadiness> {
  const { signal, dataDir } = context;
  if (
    !retried &&
    !signal.aborted &&
    factory &&
    validHostDataDir(dataDir) &&
    confirmedCorruption(error)
  ) {
    try {
      await recoverHistory(factory, directory, now, signal, true);
      return retry();
    } catch {
      /* Fixed public diagnostic below. */
    }
  }
  return signal.aborted
    ? historyUnavailable("selection-changed")
    : { ...historyUnavailable("storage-unavailable"), storage: "unavailable" };
};
export const createHistoryMaintenance = function createHistoryMaintenance(
  deps: HistoryDependencies = {},
) {
  const agent = deps.agentDir ?? getAgentDir;
  const changeCapture = async function changeCapture(
    factory: HistoryDatabaseFactory,
    directory: string,
    path: string,
    context: HistoryReadContext,
    action: Exclude<CollectorAction, "prepare-legacy" | "retire-legacy">,
    now: number,
  ): Promise<void> {
    const { dataDir, signal } = context;
    await safeDirectory(dataDir);
    signal.throwIfAborted();
    await safeDirectory(directory);
    signal.throwIfAborted();
    const db = factory(path);
    try {
      const initialSetup =
        !db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='collector_meta'")
          .get() || !db.prepare("SELECT first_observed FROM collector_meta WHERE id=1").get();
      if (initialSetup && action !== "install") {
        throw new Error("Collector control unavailable");
      }
      if (initialSetup) {
        initializeHistory(db, new Date(now).toISOString());
      }
      await controlCollector(
        action,
        db,
        dataDir,
        agent(),
        new Date(now).toISOString(),
        signal,
        initialSetup,
      );
    } finally {
      db.close();
    }
  };
  const reconcileHistory = async function reconcileHistory(
    db: HistoryDatabase,
    directory: string,
    now: number,
    detail: string,
    backfilling: boolean,
    signal: AbortSignal,
    action: CollectorAction | undefined,
    confirmation: LegacyConfirmation | undefined,
  ) {
    const legacyAction =
      action === "prepare-legacy" || action === "retire-legacy" ? action : undefined;
    const legacy = backfilling
      ? { failed: !!legacyAction, status: undefined }
      : await maintainLegacy(
          db,
          directory,
          now,
          {
            checkpoint: deps.retirementCheckpoint,
            recoveryFloor: db.prepare("SELECT id FROM history_recovery WHERE id=1").get()
              ? detail
              : undefined,
            rows: deps.retirementRows ?? deps.ingestRows,
            signal,
          },
          legacyAction,
          confirmation,
        );
    const backlog =
      backfilling ||
      (!legacy.failed &&
        (await reconcileCollector(db, directory, {
          bodyRead: deps.bodyRead,
          bytes: deps.ingestBytes,
          now,
          recoveryFloor: db.prepare("SELECT id FROM history_recovery WHERE id=1").get()
            ? detail
            : undefined,
          rows: deps.ingestRows,
          signal,
        })));
    return { backlog, legacy };
  };
  const refreshCollection = async function refreshCollection(
    db: HistoryDatabase,
    directory: string,
    context: HistoryReadContext,
    now: number,
    action: CollectorAction | undefined,
    confirmation: LegacyConfirmation | undefined,
  ) {
    const { identities, signal } = context;
    initializeIdentityStorage(db);
    if (identities) {
      acceptIdentityBatch(db, identities);
    }
    // A v1 migration must finish before replay decisions use the new compact index.
    const maintenance = maintainHistory(db, now, deps.maintenanceRows);
    const backfilling = !retentionState(db).backfill_done;
    const { legacy, backlog } = await reconcileHistory(
      db,
      directory,
      now,
      maintenance.detail,
      backfilling,
      signal,
      action,
      confirmation,
    );
    signal.throwIfAborted();
    const logs =
      backfilling || legacy.failed
        ? { legacyLogsPending: !!legacy.status, pending: true }
        : await pruneCollectorLogs(db, directory, now, signal);
    await saveBoundary(db, directory, now, signal);
    const latestEnabled = await readControl(directory);
    if (latestEnabled === null) {
      throw new Error("Collector control unavailable");
    }
    const collection = collectionView(db, latestEnabled, backlog);
    reconcileIdentity(db, signal);
    const attribution = identityView(db);
    if (!identities || identities.total === null) {
      attribution.discovery = identities ? "partial" : "unknown";
      attribution.grades = [];
      attribution.threads = [];
    }
    const writer: HistoryReadiness["writer"] = historyObserved(db) ? "observed" : "unconfirmed";
    return {
      details: {
        collection: { ...collection, attribution },
        health: collectorHealth(db, maintenance, logs, legacy),
        writer,
      },
      retirementFailed: legacy.failed,
    };
  };
  const refreshImportOnly = function refreshImportOnly(
    db: HistoryDatabase,
    context: HistoryReadContext,
    now: number,
  ) {
    const { signal, identities } = context;
    initializeIdentityStorage(db);
    const maintenance = maintainHistory(db, now, deps.maintenanceRows);
    const health = {
      compactFrom: maintenance.compact,
      detailFrom: maintenance.detail,
      legacyLogsPending: false,
      pending: maintenance.pending,
      recoveryGaps: [],
      state: maintenance.pending ? ("maintenance" as const) : ("healthy" as const),
    };
    if (identities) {
      acceptIdentityBatch(db, identities);
    }
    reconcileIdentity(db, signal);
    const attribution = identities
      ? identityView(db)
      : { ...identityView(db), discovery: "unknown" as const, grades: [], threads: [] };
    return { attribution, health };
  };
  const assembleReadiness = async function assembleReadiness(
    factory: HistoryDatabaseFactory,
    directory: string,
    path: string,
    context: HistoryReadContext,
    now: number,
    storage: HistoryReadiness["storage"],
    action: CollectorAction | undefined,
    confirmation: LegacyConfirmation | undefined,
  ): Promise<HistoryReadiness> {
    const { dataDir, signal } = context;
    const collector = await (deps.collector
      ? deps.collector(dataDir)
      : readCollectorCompatibility(
          agent(),
          dataDir,
          Number(process.versions.node.split(".")[0]) >= 22,
        ));
    signal.throwIfAborted();
    let reason: HistoryReadiness["reason"];
    if (collector === "incompatible") {
      reason = "collector-incompatible";
    } else if (storage === "unconfigured" || collector === "missing") {
      reason = "not-configured";
    } else {
      reason = "ok";
    }
    let details: Pick<HistoryReadiness, "attribution" | "collection" | "health" | "writer"> = {
      writer: "unconfirmed",
    };
    if (storage === "compatible") {
      const db = factory(path);
      try {
        const enabled = await readHistoryControl(db, directory);
        signal.throwIfAborted();
        if (enabled !== null) {
          const { details: refreshedDetails, retirementFailed } = await refreshCollection(
            db,
            directory,
            context,
            now,
            action,
            confirmation,
          );
          if (retirementFailed) {
            reason = "retirement-incomplete";
          }
          details = refreshedDetails;
        } else if (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='import_config'")
            .get()
        ) {
          details = { ...refreshImportOnly(db, context, now), writer: "unconfirmed" };
        }
      } finally {
        db.close();
      }
    }
    return { collector, reason, state: stateForReadiness(reason), storage, ...details };
  };
  const perform = async function perform(
    context: HistoryReadContext,
    action?: CollectorAction,
    retried = false,
    confirmation?: LegacyConfirmation,
  ): Promise<HistoryReadiness> {
    const { signal, dataDir } = context;
    if (signal.aborted) {
      return historyUnavailable("selection-changed");
    }
    let factory: HistoryDatabaseFactory | null = null;
    const directory = join(dataDir, "history");
    const path = join(directory, "usage-v1.sqlite");
    const now = (deps.now ?? Date.now)();
    let storage: HistoryReadiness["storage"] = "unavailable";
    try {
      factory = await (deps.storage ?? loadHistoryStorage)();
      signal.throwIfAborted();
      if (!factory || !validHostDataDir(dataDir)) {
        return { ...historyUnavailable("storage-unavailable"), storage };
      }
      storage = await inspectExistingStorage(factory, directory, path);
      if (storage === "unavailable") {
        return { ...historyUnavailable("storage-unavailable"), storage };
      }
      signal.throwIfAborted();
      // Check versions before consulting a saved recovery receipt or opening for write.
      if (storage === "incompatible") {
        return { ...historyUnavailable("storage-incompatible"), storage };
      }
      if (await recoverHistory(factory, directory, now, signal)) {
        storage = "compatible";
      }
      if (action && action !== "install" && storage === "unconfigured") {
        return {
          collector: "missing",
          reason: "not-configured",
          state: "not-configured",
          storage,
          writer: "unconfirmed",
        };
      }
      if (storage === "compatible") {
        const db = factory(path);
        try {
          initializeHistory(db, new Date(now).toISOString(), false);
        } finally {
          db.close();
        }
      }
      if (isCaptureAction(action)) {
        await changeCapture(factory, directory, path, context, action, now);
        storage = "compatible";
      }
      return await assembleReadiness(
        factory,
        directory,
        path,
        context,
        now,
        storage,
        action,
        confirmation,
      );
    } catch (error) {
      return handleReadFailure(context, error, factory, directory, now, retried, () =>
        perform(context, undefined, true),
      );
    }
  };
  const repairExisting = async function repairExisting(
    context: HistoryReadContext,
  ): Promise<RepairResult> {
    const { dataDir, signal } = context;
    const unavailable = () =>
      maintenanceUnavailable(signal.aborted ? "canceled" : "verification-failed", "may-have-run");
    const preflight = await perform(context);
    if (signal.aborted) {
      return unavailable();
    }
    const parsed = historyReadinessSchema.safeParse(preflight);
    const readiness = parsed.success ? parsed.data : historyUnavailable("unsupported");
    const refuse = (
      reason: Extract<
        RepairResult,
        {
          kind: "refused";
        }
      >["reason"],
    ): RepairResult => ({ kind: "refused", readiness, reason });
    if (!parsed.success) {
      return refuse("collection-invalid");
    }
    if (readiness.storage !== "compatible") {
      return refuse("storage-ineligible");
    }
    const agentDir = agent();
    const asset = await inspectCollectorAsset(
      agentDir,
      dataDir,
      Number(process.versions.node.split(".")[0]) >= 22,
    );
    if (signal.aborted) {
      return unavailable();
    }
    if (asset === "missing") {
      return refuse("collector-missing");
    }
    if (asset === "unsafe") {
      return refuse("unsafe-collector");
    }
    if (asset === "runtime-unsupported") {
      return refuse("runtime-unsupported");
    }
    if (!readiness.collection) {
      return refuse("collection-invalid");
    }
    if (asset === "compatible") {
      const result = repairResultSchema.safeParse({
        kind: "unchanged",
        readiness,
        reason: "collector-compatible",
      });
      return result.success ? result.data : refuse("readiness-ineligible");
    }
    if (
      readiness.state !== "unavailable" ||
      readiness.reason !== "collector-incompatible" ||
      readiness.collector !== "incompatible"
    ) {
      return refuse("readiness-ineligible");
    }
    const { enabled, firstObservedAt, pauseCount } = readiness.collection;
    const preserved = { enabled, firstObservedAt, pauseCount };
    const directory = join(dataDir, "history");
    const path = join(directory, "usage-v1.sqlite");
    try {
      const factory = await (deps.storage ?? loadHistoryStorage)();
      if (!factory) {
        return refuse("storage-ineligible");
      }
      const refusal = await recheckRepairStorage(
        factory,
        dataDir,
        directory,
        path,
        readiness.collection.backlog,
        preserved,
      );
      if (refusal) {
        return refuse(refusal);
      }
      signal.throwIfAborted();
      // Asset and control publication are separate durable writes. Never recover or retry this command.
      const published = await replaceExistingCollector(dataDir, agentDir, enabled, signal);
      signal.throwIfAborted();
      return (
        (await verifyRepair(
          factory,
          directory,
          path,
          dataDir,
          agentDir,
          published,
          preserved,
          {
            ...readiness,
            collection: readiness.collection,
          },
          signal,
        )) ?? unavailable()
      );
    } catch {
      return unavailable();
    }
  };
  return Object.assign(
    (context: HistoryReadContext, action?: CollectorAction, confirmation?: LegacyConfirmation) =>
      perform(context, action, false, confirmation),
    { repairExisting },
  );
};
