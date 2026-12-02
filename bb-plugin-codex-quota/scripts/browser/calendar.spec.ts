import {
  test,
  expect,
  sizes,
  viewport,
  noOverflow,
  officialLink,
  capture,
  jsonEvidence,
  runInOrder,
} from "./fixtures.js";
import { chart, calls, rows, tooltip, axFacts, interactions } from "./calendar-driver.js";
import { layout } from "./chart-layout.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

const matrices = {
  calendar: [
    "partial",
    "unknown",
    "inactive",
    "expired",
    "huge",
    "stale",
    "unavailable",
    "loading",
    "retry",
    "latest",
    "offline",
    "cancel",
    "settings",
  ],
  money: [
    "partial",
    "no-prices",
    "tiny",
    "huge",
    "expired",
    "unknown",
    "inactive",
    "stale",
    "unavailable",
    "loading",
  ],
};
for (const [suite, states] of Object.entries(matrices)) {
  for (const width of sizes) {
    for (const state of states) {
      test(`${suite} ${width} ${state} tokens and cost`, async ({ page }, info) => {
        await viewport(page, width);
        await page.goto(`/calendar.html?state=${state}`);
        await expect(page.getByRole("combobox", { name: "Codex host" })).toHaveCount(0);
        await expect(page.getByLabel("Codex allowance")).toContainText("42%");
        await runInOrder(
          ["Report grouping", "Report comparison", "Daily detail"],
          async (label) => {
            await expect(page.getByLabel(label)).toHaveCount(0);
          },
        );
        expect(await page.locator("body").innerText()).not.toContain(
          "Collection and history management",
        );
        await expect(
          page.getByRole("group", { name: "Chart metric" }).getByRole("button"),
        ).toHaveText(["Tokens", "Cost"]);
        const unavailable = ["unavailable", "loading", "retry"].includes(state);
        if (unavailable) {
          await expect(
            page.getByText(
              state === "loading"
                ? "Loading recorded usage…"
                : "No usable recorded history for this range.",
              { exact: false },
            ),
          ).toBeVisible();
          await expect(page.locator(".ts-chart")).toHaveCount(0);
        } else {
          await chart(page);
        }
        if (state === "partial" && suite === "calendar") {
          const allowance = page.getByRole("region", { exact: true, name: "Account allowance" });
          await expect(allowance.getByText("2 resets")).toBeVisible();
          await expect(
            allowance.locator('time[datetime="2026-10-01T14:00:00.000Z"]'),
          ).toBeVisible();
          await expect(page.getByRole("table", { name: "Recorded usage ranking" })).toHaveCount(0);
          await expect(page.getByText("Machine status and collection settings")).toHaveCount(0);
          const allowanceBox = await allowance.boundingBox();
          const chartBox = await page
            .getByRole("region", { exact: true, name: "Recorded usage" })
            .boundingBox();
          expect(
            requireFixtureValue(allowanceBox).y + requireFixtureValue(allowanceBox).height,
          ).toBeLessThan(requireFixtureValue(chartBox).y);
        }
        const facts: unknown[] = [];
        const captures: Awaited<ReturnType<typeof capture>>[] = [];
        await runInOrder(["tokens", "cost"] as const, async (metric) => {
          const before = await calls(page);
          await page
            .getByRole("group", { name: "Chart metric" })
            .getByRole("button", {
              exact: true,
              name: metric === "tokens" ? "Tokens" : "Cost",
            })
            .click();
          expect(await calls(page), "Metric switch must not send an RPC").toEqual(before);
          if (!unavailable) {
            await chart(page);
            const dailyRows = await rows(page);
            expect(dailyRows).toHaveLength(30);
            const values: Record<string, Record<string, string>> = {
              cost: {
                huge: "$9,007,199,254,740,991.00",
                inactive: "Unavailable",
                "no-prices": "Unavailable",
                offline: "$0.80",
                partial: "$287.24",
                tiny: "<$0.01",
                unknown: "Unavailable",
              },
              tokens: {
                huge: "9,007,199,254,740,991",
                inactive: "0",
                offline: "1,200",
                unknown: "Unavailable",
              },
            };
            const expected = values[metric][state] ?? (metric === "cost" ? "$0.40" : "600");
            expect(dailyRows[14][1]).toBe(expected);
            expect(dailyRows[14][metric === "tokens" ? 9 : 2]).toContain(
              state === "inactive" ? "Observed inactivity" : "Partial, coverage gaps",
            );
            if (!["inactive", "unknown"].includes(state)) {
              expect(dailyRows[0][1]).toBe("Unavailable");
              expect(dailyRows[14][metric === "tokens" ? 10 : 3]).toBe(
                state === "offline" ? "4 excluded tokens" : "2 excluded tokens",
              );
            }
            const tip = await tooltip(page, metric, dailyRows);
            const accessibility = await axFacts(page, dailyRows, metric);
            const measurements = await layout(page);
            expect(measurements.x.length).toBeGreaterThanOrEqual(2);
            expect(measurements.axisSpacing).not.toBeNull();
            expect(requireFixtureValue(measurements.axisSpacing).gap).toBeGreaterThanOrEqual(8);
            expect(
              measurements.x.every((label) => /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(label)),
            ).toBe(true);
            expect(requireFixtureValue(measurements.axisSpacing).contained).toBe(true);
            expect(measurements.tooltipContained).toBe(true);
            const theme = measurements.tooltipTheme;
            expect(theme.backgroundAlpha).toBe(1);
            expect(theme.opacity).toBe(1);
            expect(theme.textContrast.length).toBeGreaterThan(0);
            expect(theme.textContrast.every((text) => text.ratio >= 4.5)).toBe(true);
            if (!["Unavailable", "0"].includes(expected)) {
              expect(measurements.y.length).toBeGreaterThanOrEqual(2);
            }
            await expect(page.locator("[data-ts-key='y-label']")).toHaveCount(1);
            expect(await page.locator("[data-ts-key='y-label']").allTextContents()).toContain(
              metric === "cost" ? "USD estimate" : "Tokens",
            );
            await expect(
              page.getByRole("button", { exact: true, name: "Next 30 days" }),
            ).toBeDisabled();
            facts.push({ ...tip, accessibility, layout: measurements, theme });
          }
          await expect(page.locator('input[type="checkbox"]')).toHaveCount(0);
          await expect(page.getByLabel("Estimated token summary")).toHaveCount(0);
          expect(await page.locator("body").innerText()).not.toContain(
            "Preparing history. The chart remains available.",
          );
          if (state === "partial" && metric === "tokens") {
            const requests = await calls(page);
            expect(
              requireFixtureValue(
                requireFixtureValue(
                  requests
                    .filter(
                      (call) =>
                        call.method === "machineReports" &&
                        requireFixtureValue(call.input.query).group === "workspace",
                    )
                    .at(-1),
                ).input.query,
              ).includeUncertain,
            ).toBe(true);
            const visibleRows = await rows(page);
            expect(visibleRows[14][8]).toBe("300");
            expect(
              await page.locator(".ts-chart__bar rect[stroke-dasharray='3 2']").count(),
            ).toBeGreaterThan(0);
          }
          await noOverflow(page);
          captures.push(await capture(page, info, `${suite}-${width}-${state}-${metric}`, false));
        });
        await interactions(page, state, suite);
        await officialLink(page);
        const requests = await calls(page);
        expect(
          requests.every((call) =>
            [
              "machineAccountsV2",
              "machinePreparation",
              "machineReports",
              "machineReportSnapshot",
              "selection",
              "selectHost",
              "historyReadiness",
              "historicalImport",
            ].includes(call.method),
          ),
        ).toBe(true);
        expect(requests.some((call) => call.method === "machineReportSnapshot")).toBe(true);
        for (const call of requests.filter((call) =>
          ["machineReports", "machineReportSnapshot"].includes(call.method),
        )) {
          expect(call.input.query).toMatchObject({ group: "workspace", includeUncertain: true });
          if (call.method === "machineReports") {
            expect(call.input).toMatchObject({ prepare: false, refresh: false });
          } else {
            expect(call.input).toEqual({ query: call.input.query });
          }
          expect(requireFixtureValue(call.input.query).scope).toEqual({ kind: "host" });
          expect(requireFixtureValue(call.input.query).comparison).toBeFalsy();
        }
        expect(await page.evaluate("calendarFixture.errors")).toEqual([]);
        await jsonEvidence(info, "result.json", {
          captures,
          native:
            "Synthetic Chromium only. Not installed BB, screen-reader speech, real collection or billing proof.",
          states: [state],
          status: "passed",
          suite,
          width,
        });
        await jsonEvidence(info, "checks.json", {
          calls: requests,
          facts,
          layout: await layout(page),
          state,
          width,
        });
      });
    }
  }
}
