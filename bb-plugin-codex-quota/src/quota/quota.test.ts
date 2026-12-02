import { describe, expect, it, vi } from "vitest";
import { normalizeQuota } from "./quota.js";
import { fetchNormalizedQuota } from "../account/feasibility.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const observedAt = Date.UTC(2026, 3, 23, 12);
const { signal } = new AbortController();
const token = "synthetic-secret-do-not-return";

describe("Codex quota normalization", () => {
  it("keeps general and additional windows separate and chooses the most restrictive general window", () => {
    const snapshot = normalizeQuota(
      {
        additional_rate_limits: [
          { limit_name: "Code review", rate_limit: { primary_window: { used_percent: 85 } } },
        ],
        plan_type: "plus",
        rate_limit: {
          primary_window: { reset_at: observedAt / 1000 + 3600, used_percent: 0 },
          secondary_window: { reset_after_seconds: 60, used_percent: 100 },
        },
        rate_limit_reset_credits: { available_count: 0 },
      },
      observedAt,
    );
    expect(snapshot).toEqual({
      additional: [
        {
          name: "Code review",
          windows: [{ id: "primary_window", name: "Primary", remainingPercent: 15, resetAt: null }],
        },
      ],
      bankedResets: 0,
      bindingRemainingPercent: 0,
      bindingWindowId: "secondary_window",
      general: [
        {
          id: "primary_window",
          name: "Primary",
          remainingPercent: 100,
          resetAt: new Date(observedAt + 3_600_000).toISOString(),
        },
        {
          id: "secondary_window",
          name: "Secondary",
          remainingPercent: 0,
          resetAt: new Date(observedAt + 60_000).toISOString(),
        },
      ],
      observedAt: new Date(observedAt).toISOString(),
      plan: "plus",
    });
  });

  it("breaks general-window ties in upstream order without counting additional limits", () => {
    const snapshot = normalizeQuota(
      {
        additional_rate_limits: [{ rate_limit: { primary_window: { used_percent: 100 } } }],
        rate_limit: Object.fromEntries([
          ["secondary_window", { used_percent: 70 }],
          ["primary_window", { used_percent: 70 }],
        ]),
      },
      observedAt,
    );
    expect(snapshot?.bindingWindowId).toBe("secondary_window");
    expect(snapshot?.bindingRemainingPercent).toBe(30);
  });

  it("uses unknown instead of zero for invalid percentages, resets, plan, or absent banked count", () => {
    const snapshot = normalizeQuota(
      {
        additional_rate_limits: [
          {
            limit_name: "GPT-5",
            rate_limit: {
              primary_window: { reset_after_seconds: 30, reset_at: -1, used_percent: 33.333 },
            },
          },
        ],
        plan_type: "user@example.com",
        rate_limit: {
          primary_window: { reset_at: "tomorrow", used_percent: "0" },
          secondary_window: { reset_after_seconds: -2, used_percent: 125 },
        },
        rate_limit_reset_credits: { available_count: -1 },
      },
      observedAt,
    );
    expect(snapshot?.general).toEqual([]);
    expect(snapshot?.bindingRemainingPercent).toBeNull();
    expect(snapshot?.bankedResets).toBeNull();
    expect(snapshot?.plan).toBeNull();
    expect(snapshot?.additional[0]?.windows[0]).toEqual({
      id: "primary_window",
      name: "Primary",
      remainingPercent: 66.67,
      resetAt: new Date(observedAt + 30_000).toISOString(),
    });
    expect(
      normalizeQuota({ rate_limit_reset_credits: { available_count: 0.5 } }, observedAt),
    ).toBeNull();
  });

  it("rejects malformed roots and oversized or unrecognized window collections", () => {
    expect(normalizeQuota(null, observedAt)).toBeNull();
    expect(
      normalizeQuota({ rate_limit: { primary_window: { used_percent: Number.NaN } } }, observedAt),
    ).toBeNull();
    const many = Object.fromEntries(
      Array.from({ length: 33 }, (_, i) => [`limit_${i}_window`, { used_percent: 1 }]),
    );
    expect(normalizeQuota({ rate_limit: many }, observedAt)).toBeNull();
    expect(
      normalizeQuota({ rate_limit: { primary_window: { used_percent: Infinity } } }, observedAt),
    ).toBeNull();
  });
});

describe("bounded quota GET", () => {
  it.each([
    [undefined, undefined],
    [
      { balance: "12345678901234567890.125", has_credits: true, unlimited: false },
      { balance: "12345678901234567890.125", kind: "balance" },
    ],
    [
      { balance: "0.00", has_credits: false, unlimited: false },
      { balance: "0.00", kind: "balance" },
    ],
    [{ has_credits: true, unlimited: true }, { kind: "unlimited" }],
    [{ has_credits: false, unlimited: false }, undefined],
    [{ balance: 9.99, has_credits: true, unlimited: false }, undefined],
    [{ balance: "1e2", has_credits: true, unlimited: false }, undefined],
    [{ balance: "-1.25", has_credits: true, unlimited: false }, undefined],
    [{ balance: "2\n", has_credits: true, unlimited: false }, undefined],
    [{ balance: "10", has_credits: true, unlimited: "true" }, undefined],
  ])(
    "projects paid credits from WHAM %j without changing quota windows",
    async (credits, expected) => {
      const get = fixtureReply(() =>
        Response.json({
          credits,
          rate_limit: { primary_window: { used_percent: 35 } },
        }),
      );
      const result = await fetchNormalizedQuota(token, signal, get, observedAt);
      expect(result.snapshot?.bindingRemainingPercent).toBe(65);
      expect(result.snapshot?.credits).toEqual(expected);
    },
  );
  it.each([
    [
      { balance: "740.25", has_credits: true, unlimited: false },
      undefined,
      { bankedResets: null, credits: { balance: "740.25", kind: "balance" } },
    ],
    [undefined, 0, { bankedResets: 0 }],
    [{ balance: "invalid", has_credits: true, unlimited: false }, -1, null],
  ])(
    "keeps independently valid allowance when windows are absent (%j, %j)",
    async (credits, count, expected) => {
      const result = await fetchNormalizedQuota(
        token,
        signal,
        fixtureReply(() =>
          Response.json({
            credits,
            rate_limit: null,
            rate_limit_reset_credits: { available_count: count },
          }),
        ),
        observedAt,
      );
      if (expected === null) {
        expect(result).toEqual({ snapshot: null, status: "unsupported" });
      } else {
        expect(result).toMatchObject({
          snapshot: {
            ...expected,
            additional: [],
            bindingRemainingPercent: null,
            bindingWindowId: null,
            general: [],
          },
          status: "ok",
        });
      }
    },
  );
  it("returns only normalized values and fixed status on request failures", async () => {
    const response = Response.json({ rate_limit: { primary_window: { used_percent: 35 } } });
    const get = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(response));
    const success = await fetchNormalizedQuota(token, signal, get, observedAt);
    expect(success.status).toBe("ok");
    expect(success.snapshot?.bindingRemainingPercent).toBe(65);
    expect(JSON.stringify(success)).not.toContain(token);
    expect(get).toHaveBeenCalledWith(
      "https://chatgpt.com/backend-api/wham/usage",
      expect.objectContaining({ method: "GET", signal }),
    );
    await (
      [
        [new Response("denied", { status: 401 }), "auth-expired"],
        [new Response("down", { status: 503 }), "service"],
        [new Response("{}"), "unsupported"],
        [new Response("x".repeat(65_537)), "unsupported"],
      ] as const
    ).reduce(async (previous, [failure, status]) => {
      await previous;
      const result = await fetchNormalizedQuota(
        token,
        signal,
        () => Promise.resolve(failure),
        observedAt,
      );
      expect(result).toEqual({ snapshot: null, status });
    }, Promise.resolve());
    expect(
      await fetchNormalizedQuota(
        token,
        signal,
        fixtureReply(() => {
          throw new Error(token);
        }),
        observedAt,
      ),
    ).toEqual({ snapshot: null, status: "network" });
  });
});
