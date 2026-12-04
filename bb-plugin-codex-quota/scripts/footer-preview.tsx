import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { createRoot } from "react-dom/client";
import { emptyActivity } from "../src/activity/activity-contract.js";
import { footerFixture } from "../src/footer/footer-fixture.test-support.js";
import { accountsFixture, quotaFixture } from "../src/machines/machines.test-support.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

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
const scenario = new URLSearchParams(location.search).get("state") ?? "fresh";
const data = accountsFixture(now);
data.machines = [data.machines[0]];
data.accounts[0].machines = [data.machines[0].id];
const [account] = data.accounts;
switch (scenario) {
  case "fresh": {
    break;
  }
  case "aged": {
    requireFixtureValue(account.quota.snapshot).observedAt = new Date(now - 300_000).toISOString();
    break;
  }
  case "expired": {
    requireFixtureValue(account.quota.snapshot).observedAt = new Date(
      now - 86_400_000,
    ).toISOString();
    break;
  }
  case "network": {
    account.quota = { ...account.quota, reason: "network", state: "stale" };
    break;
  }
  case "auth": {
    account.identity = "unknown";
    account.quota = { reason: "auth-required", snapshot: null, state: "unavailable" };
    break;
  }
  case "credentials": {
    account.identity = "unknown";
    account.quota = { reason: "credential-store-failed", snapshot: null, state: "unavailable" };
    break;
  }
  case "offline": {
    data.machines[0].status = "disconnected";
    account.quota = { reason: "host-offline", snapshot: null, state: "unavailable" };
    break;
  }
  case "dual": {
    data.accounts.push({
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_one",
      machines: [data.machines[0].id],
      provider: "antigravity",
      quota: quotaFixture(now, 99),
    });
    break;
  }
  case "dual-degraded": {
    account.quota = quotaFixture(now, 12);
    data.accounts.push({
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_one",
      machines: [data.machines[0].id],
      provider: "antigravity",
      quota: { reason: "auth-required", snapshot: null, state: "unavailable" },
    });
    break;
  }
  default: {
    throw new Error("Unknown synthetic footer scenario");
  }
}

document.title = "Quota footer fixture";
document.body.dataset.bbPlugin = "codex-quota";
document.body.style.cssText = "background:var(--background);color:var(--foreground)";
const { sidebar, button } = footerFixture();
sidebar.style.cssText = "position:fixed;left:16px;bottom:16px;width:240px";
button.style.cssText =
  "display:flex;align-items:center;min-height:40px;background:var(--muted);color:var(--foreground);border:1px solid var(--border);border-radius:6px";
const app = await loadPluginApp(() => import("../src/plugin/app.js"));
const iconContainer = document.createElement("span");
requireFixtureValue(button.querySelector("svg")).replaceWith(iconContainer);
const icon = createRoot(iconContainer);
const Battery = app.icons[0].component;
icon.render(<Battery className="size-5" />);
const options = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
const owners = ["quota-refresh", "quota-footer"].map((id) => {
  const owner = renderSlot(
    requireFixtureValue(app.appOverlays.find((slot) => slot.id === id)),
    {},
    options,
  );
  requireFixtureValue(document.querySelector("#root")).append(owner.container);
  return owner;
});
window.addEventListener(
  "pagehide",
  () => {
    for (let index = owners.length - 1; index >= 0; index -= 1) {
      owners[index].lifecycle.unmount();
    }
    icon.unmount();
    void scripts.lifecycle.dispose();
  },
  { once: true },
);
