import { createRoot } from "react-dom/client";
import { useState } from "react";
import { CalendarReportPanel } from "../src/history/calendar/calendar-panel.js";
import { MachineReportPanel } from "../src/machines/report-view.js";
import type { CalendarQuery, CalendarSnapshot } from "../src/history/calendar/calendar-contract.js";
import type { MachineReports } from "../src/machines/machines-contract.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

declare const __NATIVE_USAGE_REPORTS__: CalendarSnapshot[];
const reports = __NATIVE_USAGE_REPORTS__;
const now = Date.parse("2026-10-01T12:00:00Z");
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args: [] | [string | number]) {
    super(args.length ? args[0] : now);
  }
  static now() {
    return now;
  }
} as DateConstructor;
const state = new URLSearchParams(location.search).get("state");
const calls: string[] = [];
const pending: (() => void)[] = [];
let first = true;
let retryBlocked = state === "retry";
const report = function report(query: CalendarQuery) {
  const value = reports.find(
    (candidateValue) =>
      candidateValue.query.startDate === query.startDate &&
      candidateValue.query.group === query.group,
  );
  if (!value) {
    throw new Error("Fixture query unavailable");
  }
  return structuredClone(value);
};
const read = async function read(query: CalendarQuery) {
  calls.push(JSON.stringify(query));
  if (first && state === "loading") {
    const gate = Promise.withResolvers<undefined>();
    pending.push(() => {
      gate.resolve(undefined);
    });
    await gate.promise;
  }
  if (retryBlocked) {
    first = false;
    return { reason: "host-offline" as const, state: "unavailable" as const };
  }
  first = false;
  return report(query);
};
const settled = () => Promise.resolve({ progress: "backend-fixture", state: "settled" as const });
const Preview = () => {
  const [scope, setScope] = useState(new URLSearchParams(location.search).get("scope") ?? "all");
  return (
    <main className="mx-auto max-w-5xl p-5 text-foreground">
      <h1 className="text-xl font-semibold">Recorded native usage fixture</h1>
      <p className="mt-2 text-xs text-muted-foreground">
        Synthetic public backend reports. Not installed collector acceptance.
      </p>
      <nav aria-label="Fixture machine scope" className="mt-3 flex flex-wrap gap-3">
        <button type="button" onClick={() => setScope("all")} aria-pressed={scope === "all"}>
          All machines
        </button>
        <button type="button" onClick={() => setScope("host")} aria-pressed={scope === "host"}>
          Host fixture
        </button>
        <button
          type="button"
          onClick={() => {
            for (const resolve of pending.splice(0)) {
              resolve();
            }
          }}
        >
          Release loading
        </button>
        {state === "retry" && (
          <button
            type="button"
            onClick={() => {
              retryBlocked = false;
            }}
          >
            Reconnect fixture
          </button>
        )}
      </nav>
      {scope === "host" ? (
        <CalendarReportPanel
          now={now}
          selection={{ generation: 1, hostId: "host_fixture" }}
          prepare={settled}
          read={({ query }) => read(query)}
        />
      ) : (
        <MachineReportPanel
          now={now}
          prepare={settled}
          read={async ({ query }): Promise<MachineReports> => {
            const result = await read(query);
            return {
              cache: "saved",
              machines: ["a", "b"].map((id) => ({
                cached: state === "offline" && id === "b",
                machine: {
                  id: `host_${id}`,
                  name: `Host ${id.toUpperCase()}`,
                  status: state === "offline" && id === "b" ? "disconnected" : "connected",
                },
                preparation: { progress: "backend-fixture", state: "settled" },
                report: result,
              })),
              truncated: false,
            };
          }}
        />
      )}
    </main>
  );
};
Object.assign(window, { nativeUsageFixture: { calls, reports } });
createRoot(requireFixtureValue(document.querySelector("#root"))).render(<Preview />);
