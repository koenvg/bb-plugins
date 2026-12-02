// Isolated synthetic preview only. No BB connection, auth, collectors, transcript reads, or live network.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { QuotaDashboard } from "../src/quota/quota-view.js";
import { AccountActivity } from "../src/activity/activity-view.js";
import { normalizeActivity } from "../src/activity/activity.js";
import type { ActivityApi } from "../src/activity/activity-request-state.js";
import { HistoryReadinessPanel } from "../src/history/history-view.js";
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

const now = Date.now();
let activityCalls = 0;
const read: ActivityApi = fixtureReply(() => {
  activityCalls += 1;
  document.body.dataset.activityCalls = String(activityCalls);
  return {
    reason: "ok",
    snapshot: normalizeActivity(
      {
        stats: {
          current_streak_days: 4,
          daily_usage_buckets: Array.from({ length: 30 }, (_, index) => ({
            date: new Date(Date.UTC(2026, 8, index + 1)).toISOString().slice(0, 10),
            tokens: Number.MAX_SAFE_INTEGER,
          })),
          lifetime_tokens: Number.MAX_SAFE_INTEGER,
          longest_running_turn_sec: 12.5,
          peak_daily_tokens: 150_000,
        },
      },
      now,
    ),
    state: "fresh",
  };
});
const Preview = () => {
  const [hostId, setHostId] = useState<string | null>("synthetic-host");
  return (
    <>
      <p className="bg-accent px-5 py-2 text-sm">
        Synthetic preview. No live installed acceptance.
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
              { id: "primary_window", name: "5 hours", remainingPercent: 42, resetAt: null },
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
            read={() =>
              Promise.resolve({
                collector: "missing",
                reason: "not-configured",
                state: "not-configured",
                storage: "unconfigured",
                writer: "unconfirmed",
              })
            }
          />
        }
      >
        <AccountActivity selection={{ generation: 1, hostId }} read={read} />
      </QuotaDashboard>
    </>
  );
};
createRoot(requireFixtureValue(document.querySelector("#root"))).render(<Preview />);
