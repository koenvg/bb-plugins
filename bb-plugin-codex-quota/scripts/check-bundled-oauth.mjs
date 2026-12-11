import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { createBundleFixture } from "./bundle-fixture.mjs";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";

const { join } = nodePath;
const agentDir = createBundleFixture("codex-quota-oauth-");
const refresh = process.argv.includes("--refresh");
const rejected = process.argv.includes("--rejected");
const access = "synthetic-access-token-do-not-log";
const refreshedAccess = `e30.${Buffer.from(
  JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" },
  }),
).toString("base64url")}.synthetic-signature`;
const previousDir = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
let harness;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(agentDir, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(agentDir, "absent-antigravity");
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      "openai-codex": {
        access,
        expires: Date.now() + (refresh ? 1000 : 3_600_000),
        refresh: "synthetic-refresh-token",
        type: "oauth",
      },
    }),
    { mode: 0o600 },
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let quotaCalls = 0;
  let refreshCalls = 0;
  globalThis.fetch = (url, init) => {
    try {
      if (url === "https://auth.openai.com/oauth/token") {
        assert.equal(init?.method, "POST");
        assert.equal(init?.body?.get("grant_type"), "refresh_token");
        assert.equal(init?.body?.get("refresh_token"), "synthetic-refresh-token");
        refreshCalls += 1;
        return Promise.resolve(
          Response.json({
            access_token: refreshedAccess,
            expires_in: 3600,
            refresh_token: "synthetic-rotated-refresh",
          }),
        );
      }
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.equal(init?.method, "GET");
      quotaCalls += 1;
      if (rejected && quotaCalls === 1) {
        assert.equal(init?.headers?.Authorization, `Bearer ${access}`);
        return Promise.resolve(
          Response.json(
            { error: { code: "token_expired", message: "token expired" } },
            { status: 401 },
          ),
        );
      }
      assert.equal(
        init?.headers?.Authorization,
        `Bearer ${refresh || rejected ? refreshedAccess : access}`,
      );
      return Promise.resolve(
        Response.json({
          rate_limit: rejected
            ? {
                primary_window: { limit_window_seconds: 18_000, used_percent: 20 },
                secondary_window: { limit_window_seconds: 604_800, used_percent: 10 },
              }
            : { primary_window: { used_percent: 20 } },
          rate_limit_reset_credits: { available_count: 0 },
        }),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const { default: entry } = await import("../dist/host.js");
  harness = experimental_createHostEntryHarness(entry);
  const result = await harness.experimental_call("quota", { refresh: false });
  if (result.state !== "fresh") {
    console.log(
      "Synthetic failure:",
      result.reason,
      "refresh calls:",
      refreshCalls,
      "quota calls:",
      quotaCalls,
    );
  }
  assert.equal(result.state, "fresh");
  assert.equal(result.snapshot?.general.length, rejected ? 2 : 1);
  assert.equal(result.snapshot?.general[0]?.remainingPercent, 80);
  if (rejected) {
    assert.deepEqual(
      result.snapshot?.general.map((window) => window.name),
      ["5 hours", "7 days"],
    );
  }
  assert.equal(result.snapshot?.bankedResets, 0);
  assert.equal(quotaCalls, rejected ? 2 : 1);
  assert.equal(refreshCalls, refresh || rejected ? 1 : 0);
  const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"))["openai-codex"];
  assert.equal(stored.access, refresh || rejected ? refreshedAccess : access);
  let mode = "fresh-token";
  if (rejected) {
    mode = "401-refresh";
  } else if (refresh) {
    mode = "refresh";
  }
  console.log(`Bundled OAuth ${mode} + bounded quota read: passed (synthetic)`);
} finally {
  await harness?.experimental_dispose();
  if (previousDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousDir;
  }
  globalThis.fetch = previousFetch;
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
