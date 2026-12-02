// Isolated synthetic preview. No host, credentials, transcripts, installation or network.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { QuotaDashboard } from "../src/quota/quota-view.js";
import { AccountActivity } from "../src/activity/activity-view.js";
import { HistoryReadinessPanel } from "../src/history/history-view.js";
import type { HistoryReadiness } from "../src/history/history-contract.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const missing: HistoryReadiness = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
};
const parameters = new URLSearchParams(location.search);
const previewState = parameters.get("state") ?? "recovered";
const legacyPhase = parameters.get("legacy");
let history: HistoryReadiness = missing;
const now = Date.now();
const Preview = () => {
  const [hostId, setHostId] = useState<string | null>("synthetic-host");
  return (
    <>
      <p className="px-5 py-2 text-sm">
        Synthetic collector preview. No live installed acceptance.
      </p>
      <QuotaDashboard
        now={now}
        view={{
          reason: "ok",
          snapshot: {
            additional: [],
            bankedResets: 0,
            bindingRemainingPercent: 42,
            bindingWindowId: "primary_window",
            general: [
              {
                id: "primary_window",
                name: "5 hours",
                remainingPercent: 42,
                resetAt: new Date(now + 3600000).toISOString(),
              },
            ],
            observedAt: new Date(now).toISOString(),
            plan: "plus",
          },
          state: "fresh",
        }}
        selectedHostId={hostId}
        hosts={[{ id: "synthetic-host", name: "Synthetic host", status: "connected" }]}
        onHostChange={setHostId}
        onRefresh={() => undefined}
        history={
          <HistoryReadinessPanel
            selection={{ generation: 1, hostId }}
            read={() => Promise.resolve(history)}
            onOpenThread={(threadId) => {
              document.body.dataset.openedThread = threadId;
            }}
            importCall={fixtureReply(({ command }) => {
              document.body.dataset.importAction = command.action;
              return {
                configuration: {
                  bbRoot: "/synthetic/provider-sessions",
                  ordinaryRoots: [],
                  workspaces: ["/synthetic/shared-workspace/" + "long-path-".repeat(16)],
                },
                generation:
                  parameters.get("job") === "configured"
                    ? null
                    : {
                        bytes: 128,
                        candidates: 12,
                        coverage: "partial",
                        diagnostics: ["unresolved-overlap"],
                        endAt: "2026-10-01T00:00:00.000Z",
                        finished: 4,
                        id: "00000000-0000-4000-8000-000000000077",
                        omissions: 1,
                        records: 1,
                        replayed: 3,
                        sourceRoots: ["/synthetic/provider-sessions"],
                        startAt: "2026-08-01T00:00:00.000Z",
                        state:
                          parameters.get("job") === "completed"
                            ? "completed"
                            : parameters.get("job") === "canceled"
                              ? "canceled"
                              : "stopped",
                        workspaces: ["/synthetic/shared-workspace"],
                      },
                reason: "ok",
              };
            })}
            control={({ action, confirmation }) => {
              try {
                if (confirmation) {
                  document.body.dataset.legacyConfirmation = JSON.stringify(confirmation);
                }
                document.body.dataset.collectorActions = String(
                  Number(document.body.dataset.collectorActions ?? "0") + 1,
                );
                history = {
                  collection: {
                    attribution: {
                      backlog: false,
                      discovery: "complete",
                      grades: [{ events: 1, grade: "exact-thread", totalTokens: 5 }],
                      threads: [
                        {
                          events: 1,
                          label: "Synthetic verified thread",
                          state: "available",
                          threadId: "thr_synthetic",
                          totalTokens: 5,
                        },
                      ],
                      truncated: false,
                    },
                    backlog: true,
                    conflictingEntries: 1,
                    enabled:
                      action !== "pause" &&
                      action !== "prepare-legacy" &&
                      action !== "retire-legacy",
                    firstObservedAt: "2026-10-01T00:00:00.000Z",
                    invalidRecords: 2,
                    pauseCount: 1,
                    truncated: false,
                    unconfirmedEvents: 3,
                    workspaces: [
                      {
                        events: 2,
                        totalTokens: Number.MAX_SAFE_INTEGER,
                        workspace: "/synthetic/shared-workspace/" + "long-path-".repeat(16),
                      },
                    ],
                  },
                  collector: "compatible-v1",
                  health: {
                    compactFrom: "2026-06-22T00:00:00.000Z",
                    detailFrom: "2026-08-17T12:00:00.000Z",
                    legacyLogsPending: true,
                    pending: true,
                    recoveryGaps: [
                      { end: "2026-10-01T12:00:00.000Z", start: "2026-06-22T00:00:00.000Z" },
                    ],
                    state: "recovered",
                  },
                  reason: "ok",
                  state: "available",
                  storage: "compatible",
                  writer: "observed",
                };
                if (previewState === "healthy" || previewState === "maintenance") {
                  history.health = {
                    ...requireFixtureValue(history.health),
                    legacyLogsPending: previewState === "maintenance",
                    pending: previewState === "maintenance",
                    recoveryGaps: [],
                    state: previewState,
                  };
                }
                if (
                  history.health &&
                  (legacyPhase || action === "prepare-legacy" || action === "retire-legacy")
                ) {
                  const phase =
                    action === "prepare-legacy"
                      ? "awaiting-confirmation"
                      : action === "retire-legacy"
                        ? "ingesting"
                        : legacyPhase;
                  if (
                    [
                      "required",
                      "awaiting-confirmation",
                      "ingesting",
                      "retaining",
                      "complete",
                      "blocked",
                    ].includes(requireFixtureValue(phase))
                  ) {
                    history.health.legacyRetirement = {
                      phase: phase as NonNullable<
                        NonNullable<HistoryReadiness["health"]>["legacyRetirement"]
                      >["phase"],
                      ...(phase === "awaiting-confirmation"
                        ? {
                            expiresAt: new Date(now + 15 * 60000).toISOString(),
                            token: "00000000-0000-4000-8000-000000000123",
                          }
                        : {}),
                      ...(phase === "blocked" ? { reason: "source-changed" as const } : {}),
                    };
                    if (phase === "blocked") {
                      history.state = "unavailable";
                      history.reason = "retirement-incomplete";
                    }
                    requireFixtureValue(history.collection).enabled = false;
                    history.health.legacyLogsPending = phase !== "complete";
                  }
                }
                if (previewState === "unavailable" || previewState === "incompatible") {
                  history = {
                    collector: "compatible-v1",
                    reason:
                      previewState === "incompatible"
                        ? "storage-incompatible"
                        : "storage-unavailable",
                    state: "unavailable",
                    storage: previewState === "incompatible" ? "incompatible" : "unavailable",
                    writer: "unconfirmed",
                  };
                }
                return Promise.resolve(history);
              } catch (error) {
                return Promise.reject(error);
              }
            }}
          />
        }
      >
        <AccountActivity
          selection={{ generation: 1, hostId }}
          read={() =>
            Promise.resolve({ reason: "unsupported", snapshot: null, state: "unavailable" })
          }
        />
      </QuotaDashboard>
    </>
  );
};
createRoot(requireFixtureValue(document.getElementById("root"))).render(<Preview />);
