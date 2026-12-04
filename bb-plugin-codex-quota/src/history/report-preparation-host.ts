import type { NativeSourceReader } from "./native/native-common.js";
import { maintainHistory, retentionState } from "./storage/history-retention.js";
import { createHash } from "node:crypto";
import { withRetainedHistory, retainedHistoryReason } from "./storage/retained-history.js";
import type { HistoryReadContext, HistoryDependencies } from "./history-maintenance.js";
import type { hostPreparationSchema } from "./report-preparation-contract.js";
import type { z } from "zod";
import {
  acceptIdentityBatch,
  reconcileIdentity,
  identityView,
} from "./identity/identity-storage.js";
import nodePath from "node:path";
import { forEachSerial } from "../serial.js";
import { reconcileCollector } from "./storage/history-ingest.js";
import { collectorLogNames, collectorDiscoveryProgress } from "./collection/history-logs.js";

const { join } = nodePath;
export const prepareHostReport = async function prepareHostReport(
  context: HistoryReadContext,
  deps: HistoryDependencies,
  sources: readonly NativeSourceReader[] = [],
): Promise<z.infer<typeof hostPreparationSchema>> {
  try {
    let anySourceFailed = false;
    const available = sources.map(() => false);
    await forEachSerial(sources.entries(), async ([index, source]) => {
      try {
        available[index] = await source.available();
      } catch {
        context.signal.throwIfAborted();
        anySourceFailed = true;
      }
    });
    const anyNativeAvailable = available.some(Boolean);
    const now = (deps.now ?? Date.now)();
    return await withRetainedHistory(
      context,
      deps,
      false,
      async (db) => {
        context.signal.throwIfAborted();
        if (!context.identities) {
          return { reason: "identity-unavailable", state: "unavailable" };
        }
        acceptIdentityBatch(db, context.identities);
        const retention = retentionState(db);
        if (!retention.backfill_done) {
          return { reason: "storage-unavailable", state: "unavailable" };
        }
        if (anyNativeAvailable) {
          maintainHistory(db, now, deps.maintenanceRows);
        }
        const nativeProgress = sources.map(() => ({ pending: false, progress: "" }));
        await forEachSerial(sources.entries(), async ([index, source]) => {
          if (!available[index]) {
            return;
          }
          try {
            nativeProgress[index] = await source.prepare(db, context.signal);
          } catch {
            context.signal.throwIfAborted();
            anySourceFailed = true;
          }
        });
        const collector = !!db
          .prepare("SELECT first_observed FROM collector_meta WHERE id=1")
          .get();
        // A stalled native source must not prevent existing Pi logs from draining.
        const collectorPending =
          collector &&
          (await reconcileCollector(db, join(context.dataDir, "history"), {
            bodyRead: deps.bodyRead,
            bytes: deps.ingestBytes,
            now,
            recoveryFloor: db.prepare("SELECT id FROM history_recovery WHERE id=1").get()
              ? retention.detail_cutoff
              : undefined,
            rows: deps.ingestRows,
            signal: context.signal,
          }));
        const ingestionPending = nativeProgress.some((entry) => entry.pending) || collectorPending;
        context.signal.throwIfAborted();
        // A bounded source slice and the durable discovery cursor enter the digest, never bodies.
        const sourceProgress = collector
          ? collectorLogNames(db, now).map((name) =>
              db
                .prepare(
                  "SELECT name,identity,size,stamp,offset,dropping,invalid,stalled FROM collector_sources WHERE name=?",
                )
                .get(name),
            )
          : [];
        reconcileIdentity(db, context.signal);
        if (anySourceFailed) {
          return { reason: "storage-unavailable", state: "unavailable" };
        }
        const receipt = db.prepare("SELECT * FROM identity_receipt WHERE id=1").get();
        // Indexed first-pending markers change after each bounded reconciliation step.
        const pending = db
          .prepare(
            "SELECT event_id,revision FROM identity_usage WHERE revision<(SELECT revision FROM identity_receipt WHERE id=1) ORDER BY revision,event_id LIMIT 1",
          )
          .get();
        const expired = db
          .prepare(
            "SELECT event_id FROM identity_usage WHERE occurred_at<(SELECT compact_cutoff FROM history_retention WHERE id=1) ORDER BY occurred_at,event_id LIMIT 1",
          )
          .get();
        const progress = createHash("sha256")
          .update(
            JSON.stringify([
              receipt,
              pending,
              expired,
              ingestionPending,
              collector ? collectorDiscoveryProgress(db) : null,
              sourceProgress,
              ...nativeProgress,
            ]),
          )
          .digest("hex");
        const attribution = identityView(db);
        return {
          attribution:
            context.identities.total === null
              ? { ...attribution, discovery: "partial" }
              : attribution,
          ingestionPending,
          progress,
          state: "available",
        };
      },
      anyNativeAvailable ? now : undefined,
    );
  } catch (error) {
    return { reason: retainedHistoryReason(error, context.signal), state: "unavailable" };
  }
};
