import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBundleFixture } from "./bundle-fixture.mjs";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";

// Actual self-contained host artifact, synthetic isolated Pi auth only. All network is stubbed.
const agentDir = createBundleFixture("codex-activity-");
const previousDir = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
const previousNow = Date.now;
let harness;
let now = previousNow();
const writeAuth = (token) =>
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      "openai-codex": {
        access: token,
        expires: now + 3_600_000,
        refresh: "synthetic-refresh",
        type: "oauth",
      },
    }),
    { mode: 0o600 },
  );
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(agentDir, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(agentDir, "absent-antigravity");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  Date.now = () => now;
  writeAuth("synthetic-account-a");
  let calls = 0;
  let fail = false;
  let switchDuringRead = false;
  globalThis.fetch = (url, init) => {
    try {
      assert.equal(init.method, "GET");
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        return Promise.resolve(
          new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 20 } } })),
        );
      }
      assert.equal(url, "https://chatgpt.com/backend-api/wham/profiles/me");
      assert.equal(init.redirect, "error");
      calls += 1;
      if (switchDuringRead) {
        writeAuth("synthetic-account-b");
      }
      return Promise.resolve(
        fail
          ? new Response("synthetic-private-error", { status: 500 })
          : new Response(
              JSON.stringify({
                email: "synthetic-private@example.invalid",
                stats: {
                  daily_usage_buckets: [{ start_date: "2026-04-20", tokens: 12 }],
                  lifetime_tokens: 123,
                  peak_daily_tokens: 42,
                },
              }),
            ),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const { default: entry } = await import("../dist/host.js");
  harness = experimental_createHostEntryHarness(entry);
  const activity = await harness.experimental_call("activity", {});
  assert.equal(activity.state, "fresh");
  assert.equal(activity.snapshot.summary.lifetimeTokens, 123);
  assert.equal(activity.snapshot.summary.currentStreakDays, null);
  assert(!JSON.stringify(activity).includes("synthetic-private"));
  const observedAt = activity.snapshot.observedAt;
  await harness.experimental_call("activity", {});
  assert.equal(calls, 1);
  now += 300_000;
  fail = true;
  const stale = await harness.experimental_call("activity", { refresh: true });
  assert.equal(stale.state, "stale");
  assert.equal(stale.reason, "service");
  assert.equal(stale.snapshot.observedAt, observedAt);
  const response = await harness.experimental_call("quota", {});
  assert.equal(response.state, "fresh");
  now += 30_000;
  fail = false;
  switchDuringRead = true;
  const changed = await harness.experimental_call("activity", { refresh: true });
  assert.equal(changed.snapshot, null);
  assert.equal(changed.reason, "identity-changed");
  await harness.experimental_dispose();
  await assert.rejects(harness.experimental_call("activity", {}), /disposed/i);
  console.log(
    "Bundled activity normalization/cache/account-race/disposal + quota failure isolation passed, synthetic only.",
  );
} finally {
  await harness?.experimental_dispose();
  if (previousDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousDir;
  }
  globalThis.fetch = previousFetch;
  Date.now = previousNow;
  if (previousCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = previousCodexHome;
  }
  if (previousAntigravityHome === undefined) {
    delete process.env.ANTIGRAVITY_CLI_HOME;
  } else {
    process.env.ANTIGRAVITY_CLI_HOME = previousAntigravityHome;
  }
}
