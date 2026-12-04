import { describe, expect, it, vi } from "vitest";
import { quotaSnapshotSchema } from "../quota/contract.js";
import { formatCompactCountdown } from "../quota/reset-countdown.js";
import { normalizeAntigravityQuota, readAntigravityQuota } from "./antigravity-quota.js";
import { forEachSerial } from "../serial.js";

const observedAt = Date.UTC(2026, 9, 15, 14, 30, 0);
const { signal } = new AbortController();

const capturedPayload = () => ({
  command: {
    data: {
      groups: [
        {
          buckets: [
            {
              id: "gemini-5h",
              name: "5-hour",
              remaining_fraction: 0.99,
              reset_time: "2026-10-15T19:21:00Z",
              window: "5h",
            },
            {
              id: "gemini-weekly",
              name: "Weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
              window: "weekly",
            },
          ],
          name: "Gemini Models",
        },
        {
          buckets: [
            {
              id: "claude-gpt-5h",
              name: "5-hour",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
              window: "5h",
            },
            {
              id: "claude-gpt-weekly",
              name: "Weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
              window: "weekly",
            },
          ],
          name: "Claude and GPT models",
        },
      ],
    },
    name: "usage",
  },
  status: "SUCCESS",
});

describe("Antigravity quota normalization", () => {
  it("maps Gemini Models to general windows and remaining groups to additional with untouched epoch resets cleared", () => {
    const snapshot = normalizeAntigravityQuota(capturedPayload(), observedAt);
    expect(quotaSnapshotSchema.parse(snapshot)).toEqual({
      additional: [
        {
          name: "Claude and GPT models",
          windows: [
            { id: "primary_window", name: "5 hours", remainingPercent: 100, resetAt: null },
            { id: "secondary_window", name: "7 days", remainingPercent: 100, resetAt: null },
          ],
        },
      ],
      bankedResets: null,
      bindingRemainingPercent: 99,
      bindingWindowId: "primary_window",
      general: [
        {
          id: "primary_window",
          name: "5 hours",
          remainingPercent: 99,
          resetAt: "2026-10-15T19:21:00.000Z",
        },
        {
          id: "secondary_window",
          name: "7 days",
          remainingPercent: 100,
          resetAt: null,
        },
      ],
      observedAt: "2026-10-15T14:30:00.000Z",
      plan: null,
    });
  });

  it("handles active additional resets, rounding, clamping, custom windows, and out-of-range dates", () => {
    const snapshot = normalizeAntigravityQuota(
      {
        command: {
          data: {
            groups: [
              {
                buckets: [
                  {
                    id: "claude-5h",
                    name: "5h",
                    remaining_fraction: 0.84,
                    reset_time: "2026-10-15T16:44:00Z",
                    window: "5h",
                  },
                  {
                    id: "claude-custom",
                    name: "Daily burst",
                    remaining_fraction: 0.33334,
                    reset_time: "2030-01-01T00:00:00Z",
                    window: "24h-burst",
                  },
                ],
                name: "Claude and GPT models",
              },
              {
                buckets: [
                  {
                    id: "g-5h",
                    name: "5h",
                    remaining_fraction: 1.05,
                    reset_time: "2026-10-15T18:00:00Z",
                    window: "5h",
                  },
                  {
                    id: "g-weekly",
                    name: "weekly",
                    remaining_fraction: -0.05,
                    reset_time: "2026-10-18T00:00:00Z",
                    window: "weekly",
                  },
                ],
                name: "google gemini tier",
              },
            ],
          },
          name: "usage",
        },
        status: "SUCCESS",
      },
      observedAt,
    );
    expect(quotaSnapshotSchema.parse(snapshot)).toEqual({
      additional: [
        {
          name: "Claude and GPT models",
          windows: [
            {
              id: "primary_window",
              name: "5 hours",
              remainingPercent: 84,
              resetAt: "2026-10-15T16:44:00.000Z",
            },
            {
              id: "w_24h_burst_window",
              name: "Daily burst",
              remainingPercent: 33.33,
              resetAt: null,
            },
          ],
        },
      ],
      bankedResets: null,
      bindingRemainingPercent: 0,
      bindingWindowId: "secondary_window",
      general: [
        {
          id: "primary_window",
          name: "5 hours",
          remainingPercent: 100,
          resetAt: "2026-10-15T18:00:00.000Z",
        },
        {
          id: "secondary_window",
          name: "7 days",
          remainingPercent: 0,
          resetAt: "2026-10-18T00:00:00.000Z",
        },
      ],
      observedAt: "2026-10-15T14:30:00.000Z",
      plan: null,
    });
  });

  it("rejects malformed payloads, wrong status, and oversized window sets without throwing", () => {
    expect(normalizeAntigravityQuota(null, observedAt)).toBeNull();
    expect(normalizeAntigravityQuota({ status: "ERROR" }, observedAt)).toBeNull();
    expect(
      normalizeAntigravityQuota(
        { command: { data: { groups: [] }, name: "other" }, status: "SUCCESS" },
        observedAt,
      ),
    ).toBeNull();
    expect(
      normalizeAntigravityQuota(
        {
          command: {
            data: {
              groups: [
                {
                  buckets: [{ remaining_fraction: Number.NaN, window: "5h" }],
                  name: "Gemini Models",
                },
              ],
            },
            name: "usage",
          },
          status: "SUCCESS",
        },
        observedAt,
      ),
    ).toBeNull();
    expect(
      normalizeAntigravityQuota(
        {
          command: {
            data: {
              groups: [
                {
                  buckets: Array.from({ length: 33 }, (_, i) => ({
                    remaining_fraction: 0.5,
                    window: `w${i}`,
                  })),
                  name: "Gemini Models",
                },
              ],
            },
            name: "usage",
          },
          status: "SUCCESS",
        },
        observedAt,
      ),
    ).toBeNull();
  });
});

describe("Antigravity CLI reader", () => {
  it("runs the CLI with fixed json arguments and normalizes the returned payload", async () => {
    const exec = vi.fn(() =>
      Promise.resolve({
        stderr: "",
        stdout: JSON.stringify(capturedPayload()),
      }),
    );
    const result = await readAntigravityQuota(signal, {
      binary: "/custom/bin/antigravity",
      exec,
      now: () => observedAt,
    });
    expect(exec).toHaveBeenCalledWith(
      "/custom/bin/antigravity",
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"],
      { maxBuffer: 512 * 1024, signal, timeout: 20_000 },
    );
    expect(result.status).toBe("ok");
    expect(result.snapshot?.bindingRemainingPercent).toBe(99);
  });

  it("maps ENOENT, auth failures, timeouts, generic exits, and malformed output without leaking stderr", async () => {
    const secret = "bearer-secret-never-leak";
    const cases: [() => Promise<{ stderr: string; stdout: string }>, string][] = [
      [
        () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
        "runtime-unavailable",
      ],
      [
        () =>
          Promise.reject(
            Object.assign(new Error("exit 1"), {
              code: 1,
              stderr: `Authentication required for ${secret}`,
              stdout: "",
            }),
          ),
        "auth-required",
      ],
      [
        () =>
          Promise.resolve({
            stderr: "",
            stdout: JSON.stringify({
              error: { message: `Please sign in (${secret})` },
              status: "ERROR",
            }),
          }),
        "auth-required",
      ],
      [
        () =>
          Promise.reject(
            Object.assign(new Error("killed"), { killed: true, stderr: "", stdout: "" }),
          ),
        "network",
      ],
      [
        () =>
          Promise.reject(
            Object.assign(new Error("exit 1"), {
              code: 1,
              stderr: `backend 503 ${secret}`,
              stdout: "",
            }),
          ),
        "service",
      ],
      [() => Promise.resolve({ stderr: "", stdout: "not json" }), "unsupported"],
    ];

    await forEachSerial(cases, async ([execImpl, expectedStatus]) => {
      const result = await readAntigravityQuota(signal, {
        binary: "antigravity",
        exec: execImpl,
        now: () => observedAt,
      });
      expect(result).toEqual({ snapshot: null, status: expectedStatus });
      expect(JSON.stringify(result)).not.toContain(secret);
    });
  });
});

describe("compact countdown formatting", () => {
  it("formats full, unknown, due, and tabular durations", () => {
    expect(formatCompactCountdown(null, 100, observedAt)).toBe("Full");
    expect(formatCompactCountdown(null, 80, observedAt)).toBe("Unknown");
    expect(formatCompactCountdown("not-a-date", 80, observedAt)).toBe("Unknown");
    expect(formatCompactCountdown(new Date(observedAt).toISOString(), 80, observedAt)).toBe(
      "Reset due",
    );
    expect(
      formatCompactCountdown(new Date(observedAt + 45_000).toISOString(), 80, observedAt),
    ).toBe("<1m");
    expect(
      formatCompactCountdown(new Date(observedAt + 42 * 60_000).toISOString(), 80, observedAt),
    ).toBe("42m");
    expect(
      formatCompactCountdown(
        new Date(observedAt + (3 * 60 + 18) * 60_000).toISOString(),
        80,
        observedAt,
      ),
    ).toBe("3h 18m");
    expect(
      formatCompactCountdown(new Date(observedAt + 2 * 3_600_000).toISOString(), 80, observedAt),
    ).toBe("2h");
    expect(
      formatCompactCountdown(
        new Date(observedAt + (4 * 24 + 6) * 3_600_000).toISOString(),
        80,
        observedAt,
      ),
    ).toBe("4d 6h");
    expect(
      formatCompactCountdown(new Date(observedAt + 3 * 86_400_000).toISOString(), 80, observedAt),
    ).toBe("3d");
  });
});
