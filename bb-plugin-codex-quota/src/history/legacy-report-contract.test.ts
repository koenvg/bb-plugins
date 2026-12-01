import { expect, it } from "vitest";
import { calendarSnapshot } from "./calendar/calendar-test-support.js";
import { calendarReportSchema } from "./calendar/calendar-contract.js";
import { combineReports } from "../machines/combined-report.js";
import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

it("publishes scalar totals and rejects obsolete fields on the strict new contract", () => {
  const report = calendarSnapshot({
    comparison: true,
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-02",
    timezone: "UTC",
  });
  const decoded = calendarReportSchema.parse(report);
  if (decoded.state === "unavailable") {
    throw new Error(decoded.reason);
  }
  expect(decoded.summary.totalTokens).toBe(600);
  expect(decoded.days[14].totalTokens).toBe(600);
  if (decoded.comparison?.prior.state === "unavailable") {
    throw new Error("Missing comparison");
  }
  expect(decoded.comparison?.prior.summary.totalTokens).toBe(600);
  expect(JSON.stringify(decoded)).not.toMatch(/speedTokens|otherSpeedTokens/);
  for (const speedTokens of [
    { fast: 0, normal: 1, ultrafast: 0 },
    { fast: -1, normal: 600, ultrafast: 1 },
    { fast: 0, normal: 600 },
    null,
  ]) {
    expect(
      calendarReportSchema.safeParse({ ...report, summary: { ...report.summary, speedTokens } })
        .success,
    ).toBe(false);
  }
});

it.each(["day", "model", "overflow", "prior"])(
  "rejects obsolete %s fields on new report writes",
  (target) => {
    const report = calendarSnapshot({
      comparison: true,
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-02",
      timezone: "UTC",
    });
    if (target === "day") {
      Object.assign(report.days[14], { speedTokens: { fast: 0, normal: 600, ultrafast: 0 } });
    }
    if (target === "model") {
      Object.assign(report.days[14], {
        models: {
          named: [
            {
              model: "named",
              speedTokens: { fast: 0, normal: 600, ultrafast: 0 },
              totalTokens: 600,
            },
          ],
          otherTokens: 0,
        },
      });
    }
    if (target === "overflow") {
      Object.assign(report.days[14], {
        models: {
          named: [],
          otherSpeedTokens: { fast: 0, normal: 600, ultrafast: 0 },
          otherTokens: 600,
        },
      });
    }
    if (target === "prior") {
      const { prior } = requireFixtureValue(report.comparison);
      if (prior.state === "unavailable") {
        throw new Error("Expected a prior report fixture");
      }
      Object.assign(prior.summary, { speedTokens: { fast: 0, normal: 600, ultrafast: 0 } });
    }
    expect(calendarReportSchema.safeParse(report).success).toBe(false);
  },
);

const inspectRemovedSpeedFeature = async function inspectRemovedSpeedFeature(
  folder: string,
): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      await inspectRemovedSpeedFeature(path);
    } else if (/\.(?:ts|tsx)$/u.test(path) && !path.includes(".test.")) {
      const source = await readFile(path, "utf8");
      expect(source, path).not.toMatch(
        /\b(?:SpeedMode|SpeedTokens|SpeedEvidence|SpeedTotals|normalizeSpeed|normalTokens|sumSpeed|withSpeed|recordSpeed|jointModels)\b/,
      );
    }
  }
};

it("keeps the removed feature API absent from runtime modules", async () => {
  const root = resolve(import.meta.dirname, "..");
  for (const path of ["history/usage-speed.ts", "history/calendar/speed-totals.tsx"]) {
    await expect(readFile(join(root, path), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  }
  await inspectRemovedSpeedFeature(root);
});
it("combines aligned offline dates and does not deduplicate equal reports from separate machines", () => {
  const query = {
    group: "workspace" as const,
    scope: { kind: "host" as const },
    startDate: "2026-09-02",
    timezone: "UTC",
  };
  const report = calendarSnapshot({ ...query, startDate: "2026-09-01" });
  const result = requireFixtureValue(
    combineReports(
      {
        cache: "saved",
        machines: ["one", "two"].map((id) => ({
          cached: true,
          machine: { id, name: id, status: "disconnected" as const },
          preparation: { progress: "fixture", state: "settled" as const },
          report,
        })),
        truncated: false,
      },
      query,
    ),
  );
  expect(result.summary.totalTokens).toBe(1200);
  expect(result.days[13].totalTokens).toBe(1200);
  expect(JSON.stringify(result)).not.toMatch(/speedTokens|otherSpeedTokens/);
});
it("keeps native-private imports inside history", async () => {
  const root = resolve(import.meta.dirname, "..");
  const history = resolve(root, "history");
  const inspect = async function inspect(folder: string): Promise<void> {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        await inspect(path);
        continue;
      }
      if (!/\.(?:ts|tsx)$/u.test(path) || path.startsWith(history + "/")) {
        continue;
      }
      const source = await readFile(path, "utf8");
      for (const match of source.matchAll(
        /(?:from\s*|import\s*\()?["']([^"']+native\/[^"']+)["']/gu,
      )) {
        const target = resolve(dirname(path), match[1]);
        expect(target.startsWith(join(history, "native")), path).toBe(false);
      }
    }
  };
  await inspect(root);
});
