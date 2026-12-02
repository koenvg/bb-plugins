// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSyncFixture } from "../machines/machines.test-support.js";
import { dashboardFixture } from "../machines/app.test-support.js";
import { AccountActivity, ActivityPanel } from "./activity-view.js";
import { normalizeActivity } from "./activity.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const snapshot = () =>
  requireFixtureValue(
    normalizeActivity(
      { stats: { daily_usage_buckets: [{ date: "2026-04-20", tokens: 5 }], lifetime_tokens: 42 } },
      Date.now(),
    ),
  );
const fresh = () => ({ reason: "ok" as const, snapshot: snapshot(), state: "fresh" as const });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const toggle = async function toggle(container: HTMLElement, open: boolean) {
  await act(() =>
    resolveSyncFixture(() => {
      const candidates = container.querySelectorAll("details");
      let details: HTMLDetailsElement | undefined;
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates.item(index);
        if (candidate.querySelector("summary")?.textContent === "Account details and activity") {
          details = candidate;
          break;
        }
      }
      const target = requireFixtureValue(details);
      target.open = open;
      fireEvent(target, new Event("toggle"));
    }),
  );
};
describe("account activity disclosure and presentation", () => {
  it("renders each unknown separately, scopes every table, and expires numbers without a request", () => {
    const view = fresh();
    const refresh = vi.fn();
    const page = render(<ActivityPanel view={view} now={Date.now()} onRefresh={refresh} />);
    expect(page.getAllByText("Unknown")).toHaveLength(4);
    expect(page.getByText(/not selected-host Pi usage/u)).toBeTruthy();
    expect(page.getByText(/do not fill local gaps or set prices/u)).toBeTruthy();
    const table = page.getByRole("region", { name: "Account-wide daily token table" });
    expect(within(table).getByRole("columnheader", { name: "Tokens" })).toBeTruthy();
    fireEvent.change(page.getByRole("combobox"), { target: { value: "weekly" } });
    expect(page.getByRole("region", { name: "Account-wide weekly token table" })).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
    page.rerender(
      <ActivityPanel
        view={view}
        now={Date.parse(view.snapshot.observedAt) + 86_400_000}
        onRefresh={refresh}
      />,
    );
    expect(page.queryByText("42")).toBeNull();
    expect(page.getByRole("status").textContent).toContain("expired");
  });
  it("does not request while collapsed, coalesces/manual-throttles, and disposes its timer/listeners on close", async () => {
    const set = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    const remove = vi.spyOn(window, "removeEventListener");
    const read = vi.fn(() => resolveSyncFixture(fresh));
    const page = render(<AccountActivity selection={{ generation: 1, hostId: "a" }} read={read} />);
    expect(requireFixtureValue(page.container.querySelector("details")).open).toBe(false);
    expect(read).not.toHaveBeenCalled();
    await toggle(page.container, true);
    await waitFor(() => expect(page.getByText("42")).toBeTruthy());
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(page.getByRole("button", { name: "Refresh activity" }));
    fireEvent(window, new Event("focus"));
    expect(read).toHaveBeenCalledTimes(1);
    const id = set.mock.results[0].value;
    await toggle(page.container, false);
    expect(clear).toHaveBeenCalledWith(id);
    expect(remove).toHaveBeenCalledWith("focus", expect.any(Function));
    expect(page.queryByText("42")).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("keeps the open activity view and uses a replacement reader on the next refresh", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const read = vi.fn(() => resolveSyncFixture(fresh));
    const replacement = vi.fn(() =>
      resolveSyncFixture(() => {
        const view = fresh();
        return {
          ...view,
          snapshot: { ...view.snapshot, summary: { ...view.snapshot.summary, lifetimeTokens: 84 } },
        };
      }),
    );
    const selection = { generation: 1, hostId: "a" };
    const page = render(<AccountActivity selection={selection} read={read} />);
    await toggle(page.container, true);
    await page.findByText("42");

    await act(() =>
      resolveSyncFixture(() => {
        page.rerender(<AccountActivity selection={{ ...selection }} read={replacement} />);
      }),
    );
    expect(page.getByText("42")).toBeTruthy();
    expect(replacement).not.toHaveBeenCalled();

    now += 31_000;
    fireEvent.click(page.getByRole("button", { name: "Refresh activity" }));
    await page.findByText("84");
    expect(read).toHaveBeenCalledTimes(1);
    expect(replacement).toHaveBeenCalledExactlyOnceWith(
      { ...selection, refresh: true },
      expect.any(AbortSignal),
    );
  });
  it("hides stale identity on host changes and ignores delayed output after disposal", async () => {
    let resolvePending!: (result: ReturnType<typeof fresh>) => void;
    const read = vi.fn((_input: unknown, _signal: AbortSignal) => {
      const gate = Promise.withResolvers<ReturnType<typeof fresh>>();
      resolvePending = gate.resolve;
      return gate.promise;
    });
    const page = render(<AccountActivity selection={{ generation: 1, hostId: "a" }} read={read} />);
    await toggle(page.container, true);
    expect(read).toHaveBeenCalledTimes(1);
    const first = resolvePending;
    page.rerender(<AccountActivity selection={{ generation: 2, hostId: "b" }} read={read} />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await act(() => resolveSyncFixture(() => first(fresh())));
    expect(page.queryByText("42")).toBeNull();
    expect(read.mock.calls[0][1].aborted).toBe(true);
    page.unmount();
    await act(() => resolveSyncFixture(() => resolvePending(fresh())));
    expect(read.mock.calls[1][1].aborted).toBe(true);
  });
  it("stops scheduling while hidden and rechecks on visibility resume", async () => {
    let visible = true;
    const clear = vi.spyOn(globalThis, "clearInterval");
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      visible ? "visible" : "hidden",
    );
    const read = vi.fn(() => resolveSyncFixture(fresh));
    const page = render(<AccountActivity selection={{ generation: 1, hostId: "a" }} read={read} />);
    await toggle(page.container, true);
    await waitFor(() => expect(page.getByText("42")).toBeTruthy());
    await act(() =>
      resolveSyncFixture(() => {
        visible = false;
        fireEvent(document, new Event("visibilitychange"));
      }),
    );
    expect(clear).toHaveBeenCalled();
    expect(page.queryByText("42")).toBeNull();
    await act(() =>
      resolveSyncFixture(() => {
        visible = true;
        fireEvent(document, new Event("visibilitychange"));
      }),
    );
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });
  it("keeps allowance and the official link visible through account activity failure", async () => {
    const f = await dashboardFixture();
    let reads = 0;
    f.machineAccounts.mockImplementation((input) =>
      resolveSyncFixture(() => {
        if ((input as { includeActivity: boolean }).includeActivity) {
          reads += 1;
        }
        return f.data;
      }),
    );
    const page = f.settings();
    const q = within(page.container);
    await q.findByText("63%");
    fireEvent.click(q.getAllByRole("button", { name: "Refresh account activity" })[0]);
    await waitFor(() => expect(reads).toBe(1));
    expect(q.getByText("63%")).toBeTruthy();
    expect(q.getByRole("link", { name: "Open Codex Usage" }).getAttribute("href")).toBe(
      "https://chatgpt.com/settings/usage?tab=overview",
    );
    expect(f.collectorControl).not.toHaveBeenCalled();
  });
  it.each(["settled", "pending"] as const)(
    "stops activity requests when settings unmount with a %s read",
    async (mode) => {
      const f = await dashboardFixture();
      let reads = 0;
      let finish!: (value: unknown) => void;
      f.machineAccounts.mockImplementation((input) => {
        if (!(input as { includeActivity: boolean }).includeActivity) {
          return Promise.resolve(f.data);
        }
        reads += 1;
        if (mode === "pending") {
          const gate = Promise.withResolvers<unknown>();
          finish = gate.resolve;
          return gate.promise;
        }
        return Promise.resolve(f.data);
      });
      const settings = f.settings();
      const q = within(settings.container);
      await q.findByRole("region", { name: "Account allowance" });
      fireEvent.click(q.getAllByRole("button", { name: "Refresh account activity" })[0]);
      await waitFor(() => expect(reads).toBe(1));
      settings.lifecycle.unmount();
      if (mode === "pending") {
        await act(() =>
          resolveSyncFixture(() => {
            finish(f.data);
          }),
        );
      }
      const reopened = f.settings();
      await within(reopened.container).findByRole("region", { name: "Account allowance" });
      expect(reads).toBe(1);
      reopened.lifecycle.unmount();
    },
  );
});
