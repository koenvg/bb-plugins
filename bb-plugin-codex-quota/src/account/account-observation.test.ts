import { describe, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";
import { quotaFixture } from "../machines/machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { z } from "zod";
import { fetchNormalizedQuota } from "./feasibility.js";
import { forEachSerial } from "../serial.js";

const legacyWindow = z.strictObject({
  id: z.string(),
  name: z.string(),
  remainingPercent: z.number(),
  resetAt: z.string().datetime().nullable(),
});
const legacySnapshot = z.strictObject({
  additional: z.array(z.strictObject({ name: z.string(), windows: z.array(legacyWindow) })),
  bankedResets: z.number().nullable(),
  bindingRemainingPercent: z.number().nullable(),
  bindingWindowId: z.string().nullable(),
  general: z.array(legacyWindow),
  observedAt: z.string().datetime(),
  plan: z.string().nullable(),
});
const legacyQuota = z.strictObject({
  reason: z.literal("ok"),
  snapshot: legacySnapshot,
  state: z.literal("fresh"),
});
const legacyObservation = z.strictObject({
  activity: z.unknown(),
  proof: z.string().regex(/^[a-f0-9]{64}$/u),
  quota: legacyQuota,
});
const now = Date.UTC(2026, 9, 1, 12);
const token = (account: string, suffix: string, user = "shared-user") =>
  `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: user } })).toString("base64url")}.${suffix}`;
describe("host account observations", () => {
  it("serves old strict quota and observation clients while sharing the paid-credit reading with the dashboard", async () => {
    const upstream = vi.fn(() =>
      resolveSyncFixture(() =>
        Response.json({
          credits: { balance: "0.00", has_credits: false, unlimited: false },
          rate_limit: { primary_window: { used_percent: 37 } },
          rate_limit_reset_credits: { available_count: 2 },
        }),
      ),
    );
    const host = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () =>
          resolveSyncFixture(() => ({
            identity: "account",
            status: "ok",
            token: token("account", "signature"),
          })),
        now: () => now,
        read: (access, signal) => fetchNormalizedQuota(access, signal, upstream, now),
      }),
    );
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: false };
      const quota = legacyQuota.parse(await host.experimental_call("quota", {}));
      expect(quota.snapshot).toMatchObject({ bankedResets: 2, bindingRemainingPercent: 63 });
      const old = legacyObservation.parse(
        await host.experimental_call("accountObservation", request),
      );
      expect(old.quota).toEqual(quota);
      await expect(host.experimental_call("accountObservationV2", request)).resolves.toMatchObject({
        proof: old.proof,
        quota: { snapshot: { ...quota.snapshot, credits: { balance: "0.00", kind: "balance" } } },
      });
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      await host.experimental_dispose();
    }
  });
  it("correlates the same account across token rotations without exposing tokens or account IDs", async () => {
    let suffix = "first";
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () =>
          resolveSyncFixture(() => ({
            identity: suffix,
            status: "ok",
            token: token("private-account-id", suffix),
          })),
        now: () => now,
        read: () =>
          resolveSyncFixture(() => ({ snapshot: quotaFixture(now).snapshot, status: "ok" })),
      }),
    );
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: false };
      const first = await harness.experimental_call("accountObservation", request);
      suffix = "rotated";
      const rotated = await harness.experimental_call("accountObservation", request);
      expect(first.proof).toMatch(/^[a-f0-9]{64}$/u);
      expect(rotated.proof).toBe(first.proof);
      const differentChallenge = await harness.experimental_call("accountObservation", {
        ...request,
        challenge: "d".repeat(64),
      });
      expect(differentChallenge.proof).not.toBe(first.proof);
      expect(JSON.stringify(rotated)).not.toMatch(/private-account-id|header\.|rotated/u);
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("discards observations when the active authentication changes during the quota read", async () => {
    let account = "account-a";
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () =>
          resolveSyncFixture(() => ({
            identity: account,
            status: "ok",
            token: token(account, "signature"),
          })),
        now: () => now,
        read: () =>
          resolveSyncFixture(() => {
            account = "account-b";
            return { snapshot: quotaFixture(now).snapshot, status: "ok" };
          }),
      }),
    );
    try {
      const result = await harness.experimental_call("accountObservation", {
        challenge: "c".repeat(64),
        includeActivity: false,
        refresh: false,
      });
      expect(result).toMatchObject({
        activity: { snapshot: null, state: "unavailable" },
        proof: null,
        quota: { snapshot: null, state: "unavailable" },
      });
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("leaves identity unverified if the credential has no stable account claim", async () => {
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () =>
          Promise.resolve({
            identity: "private-fingerprint",
            status: "ok",
            token: "opaque-secret-token",
          }),
        now: () => now,
        read: () =>
          resolveSyncFixture(() => ({ snapshot: quotaFixture(now).snapshot, status: "ok" })),
      }),
    );
    try {
      const result = await harness.experimental_call("accountObservation", {
        challenge: "c".repeat(64),
        includeActivity: false,
        refresh: false,
      });
      expect(result.proof).toBeNull();
      expect(result.quota.state).toBe("fresh");
      expect(JSON.stringify(result)).not.toMatch(/fingerprint|secret-token/u);
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("does not correlate different users in the same workspace", async () => {
    const proofs: (string | null)[] = [];
    await forEachSerial(["member-a", "member-b"], async (user) => {
      const harness = experimental_createHostEntryHarness(
        createQuotaHostEntry({
          auth: () =>
            resolveSyncFixture(() => ({
              identity: user,
              status: "ok",
              token: token("shared-workspace", "signature", user),
            })),
          now: () => now,
          read: () =>
            resolveSyncFixture(() => ({ snapshot: quotaFixture(now).snapshot, status: "ok" })),
        }),
      );
      try {
        const observation = await harness.experimental_call("accountObservation", {
          challenge: "c".repeat(64),
          includeActivity: false,
          refresh: false,
        });
        proofs.push(observation.proof);
      } finally {
        await harness.experimental_dispose();
      }
    });
    expect(proofs.every((proof) => proof !== null)).toBe(true);
    expect(proofs[0]).not.toBe(proofs[1]);
  });
  it("keeps active credential correlation when allowance data is unavailable", async () => {
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () =>
          resolveSyncFixture(() => ({
            identity: "same",
            status: "ok",
            token: token("account-a", "signature"),
          })),
        now: () => now,
        read: () => Promise.resolve({ snapshot: null, status: "network" }),
      }),
    );
    try {
      const result = await harness.experimental_call("accountObservation", {
        challenge: "c".repeat(64),
        includeActivity: false,
        refresh: false,
      });
      expect(result.proof).toMatch(/^[a-f0-9]{64}$/u);
      expect(result.quota.snapshot).toBeNull();
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("forces an auth refresh and replaces a cached free-plan window when upstream returns 401", async () => {
    let clock = now;
    let activeToken = token("account-a", "free-token");
    let activeIdentity = "free-identity";
    const refreshedToken = token("account-a", "plus-token");
    const authCalls: ({ rejectedToken?: string } | undefined)[] = [];
    const upstream = vi.fn((_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (headers.Authorization === `Bearer ${refreshedToken}`) {
        return resolveSyncFixture(() =>
          Response.json({
            plan_type: "plus",
            rate_limit: {
              primary_window: { limit_window_seconds: 18_000, used_percent: 7 },
              secondary_window: { limit_window_seconds: 604_800, used_percent: 1 },
            },
          }),
        );
      }
      if (clock === now) {
        return resolveSyncFixture(() =>
          Response.json({
            plan_type: "free",
            rate_limit: {
              primary_window: { limit_window_seconds: 2_592_000, used_percent: 34 },
            },
          }),
        );
      }
      return resolveSyncFixture(() =>
        Response.json({ error: { code: "token_expired" } }, { status: 401 }),
      );
    });
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: (_signal, options) => {
          authCalls.push(options);
          if (options?.rejectedToken === activeToken) {
            activeToken = refreshedToken;
            activeIdentity = "plus-identity";
          }
          return resolveSyncFixture(() => ({
            identity: activeIdentity,
            status: "ok",
            token: activeToken,
          }));
        },
        now: () => clock,
        read: (access, signal) => fetchNormalizedQuota(access, signal, upstream, clock),
      }),
    );
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: false };
      const initial = await harness.experimental_call("accountObservationV2", request);
      expect(initial.quota.state).toBe("fresh");
      expect(initial.quota.snapshot?.general.map((window) => window.name)).toEqual(["30 days"]);

      clock += 31_000;
      const recovered = await harness.experimental_call("accountObservationV2", {
        ...request,
        refresh: true,
      });
      expect(recovered.proof).toBe(initial.proof);
      expect(recovered.quota.state).toBe("fresh");
      expect(recovered.quota.snapshot?.plan).toBe("plus");
      expect(recovered.quota.snapshot?.general.map((window) => window.name)).toEqual([
        "5 hours",
        "7 days",
      ]);
      expect(
        authCalls.some((options) => options?.rejectedToken === token("account-a", "free-token")),
      ).toBe(true);
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("clears the stale snapshot and throttles retries when forced refresh after 401 fails", async () => {
    let clock = now;
    const staleToken = token("account-a", "revoked-token");
    let refreshAttempts = 0;
    const upstream = vi.fn(() => {
      if (clock === now) {
        return resolveSyncFixture(() =>
          Response.json({
            plan_type: "free",
            rate_limit: {
              primary_window: { limit_window_seconds: 2_592_000, used_percent: 34 },
            },
          }),
        );
      }
      return resolveSyncFixture(() => Response.json({}, { status: 401 }));
    });
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: (_signal, options) => {
          if (options?.rejectedToken === staleToken) {
            refreshAttempts += 1;
            return resolveSyncFixture(() => ({ status: "oauth-refresh-failed" }));
          }
          return resolveSyncFixture(() => ({
            identity: "revoked-identity",
            status: "ok",
            token: staleToken,
          }));
        },
        now: () => clock,
        read: (access, signal) => fetchNormalizedQuota(access, signal, upstream, clock),
      }),
    );
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: false };
      const initial = await harness.experimental_call("accountObservationV2", request);
      expect(initial.quota.snapshot?.general.map((window) => window.name)).toEqual(["30 days"]);

      clock += 31_000;
      const failed = await harness.experimental_call("accountObservationV2", {
        ...request,
        refresh: true,
      });
      expect(failed.quota).toEqual({
        reason: "oauth-refresh-failed",
        snapshot: null,
        state: "unavailable",
      });
      expect(refreshAttempts).toBe(1);

      clock += 5000;
      const throttled = await harness.experimental_call("accountObservationV2", {
        ...request,
        refresh: true,
      });
      expect(throttled.quota).toEqual({
        reason: "oauth-refresh-failed",
        snapshot: null,
        state: "unavailable",
      });
      expect(refreshAttempts).toBe(1);
    } finally {
      await harness.experimental_dispose();
    }
  });
  it("does not repeatedly rotate tokens when upstream keeps rejecting a newly refreshed token", async () => {
    let clock = now;
    let generation = 0;
    let activeToken = token("account-a", "token-0");
    let refreshAttempts = 0;
    const upstream = vi.fn(() => resolveSyncFixture(() => Response.json({}, { status: 401 })));
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: (_signal, options) => {
          if (options?.rejectedToken === activeToken) {
            refreshAttempts += 1;
            generation += 1;
            activeToken = token("account-a", `token-${generation}`);
          }
          return resolveSyncFixture(() => ({
            identity: `identity-${generation}`,
            status: "ok",
            token: activeToken,
          }));
        },
        now: () => clock,
        read: (access, signal) => fetchNormalizedQuota(access, signal, upstream, clock),
      }),
    );
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: true };
      const first = await harness.experimental_call("accountObservationV2", request);
      expect(first.quota).toEqual({
        reason: "auth-expired",
        snapshot: null,
        state: "unavailable",
      });
      expect(refreshAttempts).toBe(1);

      clock += 60_000;
      const second = await harness.experimental_call("accountObservationV2", request);
      expect(second.quota).toEqual({
        reason: "auth-expired",
        snapshot: null,
        state: "unavailable",
      });
      expect(refreshAttempts).toBe(1);
    } finally {
      await harness.experimental_dispose();
    }
  });
});
