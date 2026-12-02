// Actual Tasks/native Ticket UI on a harness-only production host adapter.
import * as React from "react";
import { createRoot } from "react-dom/client";
import { collectPluginAppRegistrations } from "@get-bb/plugin-sdk/internal/plugin-app-collector";
import type { NavigationFixture } from "./local-backend.js";
import { createLocalHost } from "./local-host.js";
import { footerFixture } from "../../../bb-plugin-codex-quota/src/footer/footer-fixture.test-support.js";
import { mountFooterAdapter } from "../../../bb-plugin-codex-quota/src/footer/footer-adapter.js";
import { QuotaBadge } from "../../../bb-plugin-codex-quota/src/quota/quota-view.js";
// @ts-expect-error Existing benchmark helper has no declaration file.
import { installQualificationObservers } from "./qualification.mjs";
// @ts-expect-error Existing benchmark helper has no declaration file.
import { createProbe, readNativeTicket } from "./probe.mjs";
// @ts-expect-error Local Node/browser helper.
import { readFullTicket, qualifiesContent } from "./local-identity.mjs";

declare global {
  interface Window {
    lab: typeof lab;
  }
}
if (process.env.NODE_ENV !== "production" || React.act !== undefined) {
  throw new Error("Production React is required");
}
const fixture: NavigationFixture = await fetch("/fixture.json").then((response) => response.json());
const qualification = installQualificationObservers(
  window,
  Object.fromEntries(fixture.tasks.map((task) => [task.key, task.revision])),
);
const { default: appDefinition } = await import("../../app.js");
const app = collectPluginAppRegistrations(appDefinition);
const [panel] = app.navPanels;
const ticketRegistration = app.tabs.find(
  (tab): tab is Extract<typeof tab, { context: { kind: "nav-panel" }; availability: "fixed" }> =>
    tab.id === "ticket" &&
    tab.availability === "fixed" &&
    tab.context.kind === "nav-panel" &&
    tab.context.panelId === "tasks",
);
if (!panel || !ticketRegistration) {
  throw new Error("Missing Tasks panel or Ticket registration");
}
const Page = panel.component;
const Ticket = ticketRegistration.component;
const NativeHost = ({ subPath, ticketVisible }: { subPath: string; ticketVisible: boolean }) => {
  return (
    <div className="lab-workspace">
      <section className="lab-list">
        <Page subPath={subPath} />
      </section>
      <section hidden={!ticketVisible} className="lab-ticket">
        <header>Ticket</header>
        <Ticket subPath={subPath} />
      </section>
    </div>
  );
};
const slot: ReturnType<typeof createLocalHost> = createLocalHost({
  panel,
  async rpc(method, input) {
    const response = await fetch(`/api/v1/plugins/tasks-plus/rpc/${method}`, {
      body: JSON.stringify(input),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const body = await response.json();
    if (!body.ok) {
      throw new Error(body.error);
    }
    await Array.fromAsync(
      body.signals as { channel: string; payload: unknown }[],
      ({ channel, payload }) => slot.behavior.emitRealtime(channel, payload),
    );
    return body.result;
  },
  tabs: app.tabs,
});
const container = document.createElement("div");
document.body.append(container);
slot.lifecycle.mount(container, NativeHost);
const sidebar = footerFixture();
sidebar.sidebar.classList.add("lab-sidebar");
const adapter = mountFooterAdapter(document, "codex-quota");
const badgeRoots = adapter.getSnapshot().map((target) => {
  const root = createRoot(target.container);
  root.render(
    <QuotaBadge
      view={{ reason: "auth-required", snapshot: null, state: "unavailable" }}
      hostName="Owned lab host"
      now={Date.now()}
      descriptionId={target.descriptionId}
    />,
  );
  return { dispose: target.commit(), root };
});
adapter.setNavigationReady(true);
const read = () => {
  const state = readFullTicket(document, readNativeTicket);
  const task = fixture.tasks.find((candidateTask) => candidateTask.key === state.detailKey);
  return { ...state, rendered: Boolean(task && qualifiesContent(state, task)) };
};
const lab = {
  dispose() {
    this.probe?.dispose();
    qualification.dispose();
    slot.dispose();
    container.remove();
    for (const badge of badgeRoots) {
      badge.root.unmount();
      badge.dispose();
    }
    adapter.dispose();
    sidebar.sidebar.remove();
  },
  fixture,
  async invalidate(key: string) {
    const task = fixture.tasks.find((candidateTask) => candidateTask.key === key);
    if (!task) {
      throw new Error(`Unknown fixture task ${key}`);
    }
    qualification.ledger.invalidate("owned-invalidation", "tasks:changed");
    await slot.behavior.emitRealtime("tasks:changed", {
      taskId: task.id,
    });
  },
  probe: null as { dispose: () => void } | null,
  production: {
    actType: typeof React.act,
    buildMode: process.env.NODE_ENV,
    reactVersion: React.version,
    renderer: "react-dom/client.createRoot",
    routeScheduling:
      "FIFO accepted routes: one setTimeout native task per route after commit microtasks; revoked on disposal",
    sdkTestingRenderer: false,
  },
  qualification,
  read,
  slot,
  startProbe(mode = "latency", timeoutMs = 5000) {
    this.probe?.dispose();
    this.probe = createProbe({ mode, read, timeoutMs, window });
  },
};
window.lab = lab;
