// Synthetic UI only. No SDK, host state, credentials or transcripts.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { QuotaDashboard } from "../src/quota/quota-view.js";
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

export const syntheticHistory: HistoryReadiness = {
  collection: {
    attribution: {
      backlog: false,
      discovery: "complete",
      grades: [
        { events: 4, grade: "exact-thread", totalTokens: 12 },
        { events: 1, grade: "workspace-only", totalTokens: 3 },
        { events: 1, grade: "ambiguous", totalTokens: 3 },
        { events: 0, grade: "unattributed", totalTokens: 0 },
      ],
      threads: [
        {
          events: 1,
          label: `Synthetic verified title ${"long-title-".repeat(16)}`,
          state: "available",
          threadId: "thr_exact",
          totalTokens: 3,
        },
        {
          events: 1,
          label: "Archived thread thr_archived",
          state: "archived",
          threadId: "thr_archived",
          totalTokens: 3,
        },
        {
          events: 1,
          label: "Deleted thread thr_deleted",
          state: "deleted",
          threadId: "thr_deleted",
          totalTokens: 3,
        },
        {
          events: 1,
          label: "Unavailable thread thr_missing",
          state: "missing",
          threadId: "thr_missing",
          totalTokens: 3,
        },
      ],
      truncated: false,
    },
    backlog: false,
    conflictingEntries: 0,
    enabled: true,
    firstObservedAt: "2026-10-01T00:00:00.000Z",
    invalidRecords: 0,
    pauseCount: 0,
    truncated: false,
    unconfirmedEvents: 0,
    workspaces: [
      { events: 6, totalTokens: 18, workspace: `/synthetic/shared/${"long-path-".repeat(12)}` },
    ],
  },
  collector: "compatible-v1",
  reason: "ok",
  state: "available",
  storage: "compatible",
  writer: "observed",
};
const Preview = ({ now }: { now: number }) => {
  const [hostId, setHostId] = useState<string | null>("synthetic-host");
  return (
    <>
      <p>Synthetic attribution preview. No installed acceptance.</p>
      <QuotaDashboard
        now={now}
        selectedHostId={hostId}
        hosts={[
          { id: "synthetic-host", name: "Synthetic host", status: "connected" },
          { id: "partial-host", name: "Partial host", status: "connected" },
        ]}
        onHostChange={setHostId}
        onRefresh={() => undefined}
        view={{ reason: "auth-required", snapshot: null, state: "unavailable" }}
        history={
          <HistoryReadinessPanel
            selection={{ generation: 1, hostId }}
            read={fixtureReply(() =>
              hostId === "partial-host"
                ? {
                    ...syntheticHistory,
                    collection: {
                      ...requireFixtureValue(syntheticHistory.collection),
                      attribution: {
                        backlog: true,
                        discovery: "partial",
                        grades: [],
                        threads: [],
                        truncated: false,
                      },
                    },
                  }
                : syntheticHistory,
            )}
            onOpenThread={(id) => {
              document.body.dataset.openedThread = id;
            }}
          />
        }
      />
    </>
  );
};
createRoot(requireFixtureValue(document.querySelector("#root"))).render(
  <Preview now={Date.now()} />,
);
