import { createRoot } from "react-dom/client";
import { QuotaDashboard } from "../src/quota/quota-view.js";
import { HistoryReadinessPanel } from "../src/history/history-view.js";
import type { ImportView } from "../src/history/import/import-contract.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const view: ImportView = {
  configuration: {
    bbRoot: "/synthetic/custom-bb-root",
    ordinaryRoots: ["/synthetic/pi/workspace-sessions"],
    workspaces: [`/synthetic/workspace/${"long-path-".repeat(12)}`],
  },
  generation: {
    bytes: 8_388_608,
    candidates: 256,
    coverage: "partial",
    diagnostics: ["unresolved-ancestry", "oversize-record"],
    endAt: "2026-10-03T00:00:00.000Z",
    finished: 32,
    id: "00000000-0000-4000-8000-000000000022",
    omissions: 2,
    records: 100,
    replayed: 20,
    sourceRoots: [
      `/synthetic/resolved-custom-bb-root/${"long-root-".repeat(12)}`,
      "/synthetic/pi/workspace-sessions",
    ],
    startAt: "2026-06-24T00:00:00.000Z",
    state: "stopped",
    workspaces: [`/synthetic/workspace/${"long-path-".repeat(12)}`],
  },
  reason: "ok",
};
createRoot(requireFixtureValue(document.querySelector("#root"))).render(
  <QuotaDashboard
    now={Date.now()}
    selectedHostId="synthetic-host"
    hosts={[{ id: "synthetic-host", name: "Synthetic host", status: "connected" }]}
    onHostChange={() => undefined}
    onRefresh={() => undefined}
    view={{ reason: "auth-required", snapshot: null, state: "unavailable" }}
    history={
      <HistoryReadinessPanel
        selection={{ generation: 1, hostId: "synthetic-host" }}
        read={() =>
          Promise.resolve({
            collector: "missing",
            reason: "not-configured",
            state: "not-configured",
            storage: "compatible",
            writer: "unconfirmed",
          })
        }
        importCall={fixtureReply((input) => {
          document.body.dataset.action = input.command.action;
          return view;
        })}
      />
    }
  />,
);
