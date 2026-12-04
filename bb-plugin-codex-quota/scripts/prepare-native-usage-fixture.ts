import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHostHistory } from "../src/history/history-host.js";
import { initializeHistory } from "../src/history/storage/history-projection.js";
import { openHistoryDatabase } from "../src/history/storage/history-storage.js";
import type { CalendarQuery } from "../src/history/calendar/calendar-contract.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

const { join } = nodePath;
export const prepareNativeUsageFixture = async function prepareNativeUsageFixture(
  fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url)),
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-browser-history-")));
  const home = join(root, "codex");
  const dataDir = join(root, "data");
  const now = Date.parse("2026-10-01T12:00:00Z");
  const history = createHostHistory({
    antigravityHome: () => join(root, "absent-antigravity"),
    codexHome: () => home,
    now: () => now,
  });
  try {
    await mkdir(join(home, "sessions"), { recursive: true });
    await mkdir(join(home, "archived_sessions"));
    await mkdir(join(dataDir, "history"), { recursive: true });
    await writeFile(
      join(home, "sessions", "rollout.jsonl"),
      await readFile(join(fixtures, "native-legacy-usage.jsonl")),
    );
    const db = requireFixtureValue(
      await openHistoryDatabase(join(dataDir, "history", "usage-v1.sqlite")),
    );
    initializeHistory(db, new Date(now).toISOString());
    db.close();
    await writeFile(
      join(dataDir, "history", "collector-control-v1.json"),
      JSON.stringify({
        enabled: false,
        protocol: 2,
        revision: "00000000-0000-4000-8000-000000000099",
      }),
    );
    await writeFile(
      join(dataDir, "history", "events-v1-2026-10-01.jsonl"),
      await readFile(join(fixtures, "pi-legacy-usage.jsonl")),
    );
    const context = {
      dataDir,
      identities: {
        generation: 1,
        hostId: "host_fixture",
        offset: 0,
        rows: [
          {
            provider: "codex-native" as const,
            providerIdentity: "native-speed-fixture",
            state: "available" as const,
            threadId: "thr_native_fixture",
            title: "Native fixture",
          },
          {
            providerIdentity: "pi-speed",
            state: "available" as const,
            threadId: "thr_pi_fixture",
            title: "Pi fixture",
          },
        ],
        total: 2,
      },
      signal: new AbortController().signal,
    };
    const settlePreparation = async function settlePreparation(remaining: number): Promise<void> {
      const result = await requireFixtureValue(history.prepare)(context);
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      if (!result.ingestionPending && !result.attribution.backlog) {
        return;
      }
      if (remaining === 1) {
        throw new Error("Native usage fixture did not settle");
      }
      await settlePreparation(remaining - 1);
    };
    await settlePreparation(30);
    const query: CalendarQuery = {
      group: "workspace",
      includeUncertain: true,
      scope: { kind: "host" },
      startDate: "2026-09-02",
      timezone: "UTC",
    };
    const readReport = async function readReport(group: CalendarQuery["group"], startDate: string) {
      const report = await history.report(
        { ...query, group, includeUncertain: group === "workspace", startDate },
        context,
      );
      if (report.state === "unavailable") {
        throw new Error(report.reason);
      }
      return report;
    };
    return [
      await readReport("workspace", "2026-09-02"),
      await readReport("workspace", "2026-08-03"),
      await readReport("thread", "2026-09-02"),
      await readReport("thread", "2026-08-03"),
    ];
  } finally {
    history.dispose();
    await rm(root, { force: true, recursive: true });
  }
};
