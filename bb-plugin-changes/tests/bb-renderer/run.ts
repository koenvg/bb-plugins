import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { chromium, expect } from "@playwright/test";
import type { Browser, Page, Response } from "@playwright/test";
import {
  CONTEXT_PATCH,
  DELETED_PATH,
  CONTEXT_PATH,
  RENAMED_PATH,
  RENAMED_TEXT,
  WORKSPACE_PATH,
  WORKSPACE_TEXT,
  loopbackOrigin,
  rendererFixture,
  unsupportedSlotBundle,
} from "./fixture";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

interface Plugin {
  id: string;
  enabled: boolean;
  status: string;
  source: string;
  app: {
    hasApp: boolean;
    bundle: {
      compatible: boolean;
      cssUrl: string | null;
      hash: string;
      jsBytes: number;
      jsUrl: string;
    } | null;
  };
}
interface PluginList {
  plugins: Plugin[];
}

interface CandidateTarget {
  bundleSha256: string;
  receivedSha256?: string;
  targetId: string;
  unexpected: string[];
  variant: "positive" | "unsupported-slot";
}

const origin = loopbackOrigin(process.env.BB_RENDERER_URL ?? process.env.BB_SERVER_URL ?? "");
const threadId = process.env.BB_THREAD_ID;
const expectedEnvironment = process.env.BB_ENVIRONMENT_ID;
const evidence = process.env.BB_RENDERER_EVIDENCE;
if (!threadId || !expectedEnvironment || !evidence) {
  throw new Error(
    "Run in an owned BB thread with BB_THREAD_ID, BB_ENVIRONMENT_ID, and a new BB_RENDERER_EVIDENCE directory",
  );
}
await mkdir(nodePath.resolve(evidence), { mode: 0o700 });
const evidenceDir = nodePath.resolve(evidence);
const bundle = await readFile(new URL("../../dist/app.js", import.meta.url), "utf-8");
const css = await readFile(new URL("../../dist/app.css", import.meta.url), "utf-8");
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const checks: string[] = [];
const candidateTargets: CandidateTarget[] = [];
const report: Record<string, unknown> = {
  boundaries:
    "Candidate selection, Changes RPC responses, panel-tab persistence, Git status, and path-existence queries use page-local fixtures. BB supplies React, Pierre, native navigation, and actual workspace reads.",
  browserExecutable: chromium.executablePath(),
  bundleSha256: hash(bundle),
  candidateTargets,
  checkout: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim(),
  checks,
  environmentId: expectedEnvironment,
  origin,
  threadId,
};

const json = async function json<T>(path: string): Promise<T> {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200, `BB prerequisite failed: ${path}`);
  return response.json() as Promise<T>;
};
const installed = function installed(list: PluginList) {
  const plugin = list.plugins.find((item) => item.id === "changes");
  assert.ok(
    plugin?.enabled && plugin.status === "running" && plugin.app.bundle?.compatible,
    "An enabled, compatible Changes plugin must already be running. This check never installs or reloads it.",
  );
  return {
    app: plugin.app,
    enabled: plugin.enabled,
    id: plugin.id,
    source: plugin.source,
    status: plugin.status,
  };
};
const before = installed(await json<PluginList>("/api/v1/plugins"));
const thread = await json<{ projectId: string; environmentId: string }>(
  `/api/v1/threads/${encodeURIComponent(threadId)}`,
);
assert.equal(
  thread.environmentId,
  expectedEnvironment,
  "The thread must use this run's owned environment",
);
const { hostId } = await json<{ hostId: string }>(
  `/api/v1/environments/${encodeURIComponent(expectedEnvironment)}`,
);
const hostPathsExist = `/api/v1/hosts/${encodeURIComponent(hostId)}/paths/exist`;
const threadPath = `/projects/${thread.projectId}/threads/${threadId}`;
report.installedBefore = before;
const tabsPath = `/api/v1/threads/${threadId}/tabs`;
const savedTabsBefore = await json<unknown>(tabsPath);
report.savedTabsBefore = savedTabsBefore;

const candidate = async function candidate(
  browser: Browser,
  variant: CandidateTarget["variant"],
  code: string,
) {
  const bundleSha256 = hash(code);
  const assetPath = `/__bb-renderer/${bundleSha256}`;
  const jsUrl = `${assetPath}/app.js`;
  const cssUrl = `${assetPath}/app.css`;
  const selectCandidate = function selectCandidate(list: PluginList) {
    const changes = list.plugins.find((item) => item.id === "changes");
    assert.ok(changes?.app.bundle, "BB's frontend list must include the Changes bundle");
    changes.app.bundle = {
      ...changes.app.bundle,
      cssUrl,
      hash: bundleSha256.slice(0, 16),
      jsBytes: Buffer.byteLength(code),
      jsUrl,
    };
    for (const item of list.plugins) {
      if (item !== changes && item.app) {
        item.app = { ...item.app, bundle: null, hasApp: false };
      }
    }
    return list;
  };
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { height: 1100, width: 1800 },
  });
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const { targetInfo } = await session.send("Target.getTargetInfo");
  const unexpected: string[] = [];
  const target: CandidateTarget = {
    bundleSha256,
    targetId: targetInfo.targetId,
    unexpected,
    variant,
  };
  candidateTargets.push(target);
  await session.detach();
  const fixture = rendererFixture(
    requireFixtureValue(threadId),
    requireFixtureValue(expectedEnvironment),
  );
  const fileReads: string[] = [];
  page.on("pageerror", (error) => unexpected.push(`Runtime error: ${error.message}`));
  const responses: Response[] = [];
  page.on("response", (response) => {
    if (response.url() === origin + jsUrl) {
      responses.push(response);
    }
  });
  const fulfillNavigation = async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const html = await response.text();
    const body = html.replace(
      /(?<tag><script\b[^>]*\sid="bb-plugin-list"[^>]*>)(?<data>[\s\S]*?)<\/script>/u,
      (_, tag: string, data: string) => {
        const list = selectCandidate(JSON.parse(data) as PluginList);
        return `${tag}${JSON.stringify(list).replaceAll("<", "\\u003c")}</script>`;
      },
    );
    await route.fulfill({ body, response });
  };
  const tryHandleAssetOrPluginRoute = async (
    route: Parameters<Parameters<Page["route"]>[1]>[0],
    url: URL,
    method: string,
  ): Promise<boolean> => {
    if (url.pathname === "/api/v1/plugins" && method === "GET") {
      const list = await json<PluginList>("/api/v1/plugins");
      await route.fulfill({ json: selectCandidate(list) });
      return true;
    }
    if (url.pathname === jsUrl && url.search === "" && method === "GET") {
      await route.fulfill({ body: code, contentType: "text/javascript" });
      return true;
    }
    if (url.pathname === cssUrl && method === "GET") {
      await route.fulfill({ body: css, contentType: "text/css" });
      return true;
    }
    if (
      url.pathname.startsWith("/api/v1/plugin-app-assets/") ||
      url.pathname.startsWith("/__bb-renderer/")
    ) {
      unexpected.push(`Unexpected plugin asset: ${method} ${url.pathname}`);
      await route.abort();
      return true;
    }
    return false;
  };
  const tryHandleFixtureApiRoute = async (
    route: Parameters<Parameters<Page["route"]>[1]>[0],
    url: URL,
    method: string,
  ): Promise<boolean> => {
    const request = route.request();
    if (url.pathname.startsWith("/api/v1/plugins/changes/rpc/")) {
      try {
        const result = await fixture.rpc(
          requireFixtureValue(url.pathname.split("/").at(-1)),
          request.postDataJSON(),
        );
        await route.fulfill({ json: { ok: true, result } });
      } catch (error) {
        unexpected.push(String(error));
        await route.abort();
      }
      return true;
    }
    if (url.pathname === `/api/v1/threads/${threadId}/tabs`) {
      await route.fulfill({
        json: fixture.tabs(method, method === "PUT" ? request.postDataJSON() : undefined),
      });
      return true;
    }
    if (method === "POST" && url.pathname === hostPathsExist) {
      await route.fulfill({ json: { existence: {} } });
      return true;
    }
    if (method === "POST" && url.pathname === "/api/v1/plugins/bb--git/rpc/status") {
      await route.fulfill({ json: { ok: true, result: {} } });
      return true;
    }
    return false;
  };
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (
      url.origin === `http://127.0.0.1:${process.env.BB_HOST_DAEMON_PORT}` &&
      ["/status", "/workspace-open-targets"].includes(url.pathname) &&
      method === "GET"
    ) {
      await route.continue();
      return;
    }
    if (url.origin !== origin) {
      unexpected.push(`Cross-origin request: ${method} ${url.origin}${url.pathname}`);
      await route.abort();
      return;
    }
    if (url.pathname === threadPath && request.isNavigationRequest() && method === "GET") {
      await fulfillNavigation(route);
      return;
    }
    if (await tryHandleAssetOrPluginRoute(route, url, method)) {
      return;
    }
    if (await tryHandleFixtureApiRoute(route, url, method)) {
      return;
    }
    if (["GET", "HEAD"].includes(method)) {
      const decoded = decodeURIComponent(url.pathname + url.search);
      if (decoded.includes(WORKSPACE_PATH) || decoded.includes(RENAMED_PATH)) {
        fileReads.push(url.pathname + url.search);
      }
      await route.continue();
      return;
    }
    unexpected.push(`${method} ${url.pathname}`);
    await route.abort();
  });
  await page.goto(origin + threadPath);
  await page.getByRole("button", { name: /^Show right panel/u }).click();
  await page.getByRole("button", { name: /^Open new tab/u }).click();
  await page.getByRole("button", { exact: true, name: "Changes" }).click();
  const section = page.getByRole("region", { exact: true, name: WORKSPACE_PATH });
  await expect(section.locator("diffs-container")).toBeVisible();
  assert.equal(responses.length, 1, `${variant} page must receive exactly one candidate bundle`);
  const response = requireFixtureValue(responses[0]);
  assert.equal(response.status(), 200);
  assert.equal(response.frame(), page.mainFrame());
  target.receivedSha256 = hash(await response.body());
  assert.equal(
    target.receivedSha256,
    bundleSha256,
    `${variant} page received the wrong bundle bytes`,
  );
  checks.push(`${variant} page received one candidate bundle with the expected SHA-256.`);
  return { context, fileReads, fixture, page, section, unexpected };
};

const filenameControl = async function filenameControl(page: Page, path: string, timeout = 10_000) {
  const section = page.getByRole("region", { exact: true, name: path });
  const button = section.getByRole("button", { exact: true, name: `Open ${path} in file viewer` });
  await expect(button).toBeVisible({ timeout });
  return button;
};

let failure: Error | null = null;
const browser = await chromium.launch();
try {
  report.chromium = browser.version();
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  report.browserPid = processInfo.find((process) => process.type === "browser")?.id;
  await session.detach();
  const good = await candidate(browser, "positive", bundle);
  const bad = await candidate(browser, "unsupported-slot", unsupportedSlotBundle(bundle));
  try {
    const open = await filenameControl(good.page, WORKSPACE_PATH);
    await expect(
      good.section.getByRole("checkbox", { exact: true, name: `Viewed ${WORKSPACE_PATH}` }),
    ).not.toBeChecked();
    await good.section.screenshot({ path: nodePath.resolve(evidenceDir, "filename-controls.png") });
    await expect(bad.section.locator("[data-diffs-header]")).toBeVisible();
    await expect(bad.section.locator("[data-title]")).toContainText("workspace.txt");
    let rejected = false;
    try {
      await filenameControl(bad.page, WORKSPACE_PATH, 1500);
    } catch {
      rejected = true;
    }
    assert.ok(rejected, "The visibility gate accepted the unsupported filename slot");
    await expect(
      bad.section.getByRole("button", {
        exact: true,
        name: `Open ${WORKSPACE_PATH} in file viewer`,
      }),
    ).toHaveCount(0);
    checks.push(
      "The same filename-control visibility gate rejects an unsupported-slot candidate in a concurrent isolated context.",
    );
    await expect(open).toBeVisible();
    checks.push("The negative candidate does not replace the positive candidate's controls.");

    const verifyOpenAction = async (action: "mouse" | "Enter" | "Space") => {
      if (action === "mouse") {
        await open.click();
      } else {
        await open.focus();
        await good.page.keyboard.press(action);
      }
      await expect(
        good.page
          .locator("[data-file-preview-scroll-container]")
          .getByText(WORKSPACE_TEXT, { exact: true }),
      ).toBeVisible();
      checks.push(`${action} opens actual current workspace content in BB's native file viewer.`);
      if (action === "mouse") {
        await good.page
          .locator("[data-file-preview-scroll-container]")
          .getByText(WORKSPACE_TEXT, { exact: true })
          .screenshot({ path: nodePath.resolve(evidenceDir, "native-file-content.png") });
      }
      await good.page.getByRole("button", { exact: true, name: "Changes" }).click();
      await expect(
        good.section.getByRole("button", {
          exact: true,
          name: `Toggle diff for ${WORKSPACE_PATH}`,
        }),
      ).toHaveAttribute("aria-expanded", "true");
      await expect(
        good.section.getByRole("checkbox", { exact: true, name: `Viewed ${WORKSPACE_PATH}` }),
      ).not.toBeChecked();
    };
    await verifyOpenAction("mouse");
    await verifyOpenAction("Enter");
    await verifyOpenAction("Space");
    checks.push("Open-file activation preserves expanded and unviewed state.");
    const patchLine = good.section.getByText(
      "Historical patch content. This is not the live workspace file.",
      { exact: true },
    );
    await expect(patchLine).toBeVisible();
    const viewed = good.section.getByRole("checkbox", {
      exact: true,
      name: `Viewed ${WORKSPACE_PATH}`,
    });
    await viewed.check();
    await expect(
      good.section.getByRole("button", { exact: true, name: `Expand ${WORKSPACE_PATH}` }),
    ).toBeVisible();
    await expect(patchLine).not.toBeVisible();
    await open.click();
    await expect(
      good.page
        .locator("[data-file-preview-scroll-container]")
        .getByText(WORKSPACE_TEXT, { exact: true }),
    ).toBeVisible();
    await good.page.getByRole("button", { exact: true, name: "Changes" }).click();
    await expect(viewed).toBeChecked();
    await expect(
      good.section.getByRole("button", { exact: true, name: `Expand ${WORKSPACE_PATH}` }),
    ).toBeVisible();
    await good.section
      .getByRole("button", { exact: true, name: `Toggle diff for ${WORKSPACE_PATH}` })
      .click();
    await expect(viewed).toBeChecked();
    await expect(
      good.section.getByRole("button", { exact: true, name: `Collapse ${WORKSPACE_PATH}` }),
    ).toBeVisible();
    await expect(patchLine).toBeVisible();
    await viewed.uncheck();
    checks.push(
      "Viewed collapses the real diff. Filename expansion preserves Viewed. Unchecking restores the diff.",
    );
    await good.page
      .getByRole("combobox", { exact: true, name: "Diff target" })
      .selectOption("branch_committed");
    await expect
      .poll(() => {
        const { calls } = good.fixture;
        for (let index = calls.length - 1; index >= 0; index -= 1) {
          const call = calls[index];
          if (call.method === "getChanges") {
            return call.input.target;
          }
        }
      })
      .toEqual({ kind: "branch_committed" });
    const control = await filenameControl(good.page, WORKSPACE_PATH);
    await control.click();
    await expect(
      good.page
        .locator("[data-file-preview-scroll-container]")
        .getByText(WORKSPACE_TEXT, { exact: true }),
    ).toBeVisible();
    await good.page.getByRole("button", { exact: true, name: "Changes" }).click();
    checks.push("A historical diff target still opens the live workspace file, not patch content.");
    const deleted = await filenameControl(good.page, DELETED_PATH);
    await expect(deleted).toBeDisabled();
    const renamedControl = await filenameControl(good.page, RENAMED_PATH);
    await renamedControl.click();
    await expect(
      good.page
        .locator("[data-file-preview-scroll-container]")
        .getByText(RENAMED_TEXT, { exact: true }),
    ).toBeVisible();
    checks.push(
      "Deleted-file activation is disabled. Renamed files open the current path and actual content.",
    );
    await good.page.getByRole("button", { exact: true, name: "Changes" }).click();
    const contextSection = good.page.getByRole("region", { exact: true, name: CONTEXT_PATH });
    const changedLine = contextSection.getByText("new value", { exact: true }).first();
    await contextSection.scrollIntoViewIfNeeded();
    await expect(changedLine).toBeVisible();
    await expect(
      contextSection
        .getByRole("button", { exact: true, name: "Expand unchanged lines above" })
        .first(),
    ).toBeVisible();
    await contextSection.locator('[data-column-number="200"]').last().hover();
    await contextSection.locator("[data-utility-button]").click();
    await contextSection
      .getByRole("textbox", { exact: true, name: "Comment" })
      .fill("Original diff comment survives context loading.");
    await contextSection.getByRole("button", { exact: true, name: "Add to review" }).click();
    const existingComment = contextSection.getByText(
      "Original diff comment survives context loading.",
      { exact: true },
    );
    await expect(existingComment).toBeVisible();
    const verifyContextView = async (view: "Unified view" | "Split view") => {
      await good.page.getByRole("button", { exact: true, name: view }).click();
      await good.page.getByRole("button", { exact: true, name: "Refresh" }).click();
      await contextSection.scrollIntoViewIfNeeded();
      await expect(changedLine).toBeVisible();
      await expect(contextSection.getByText("unchanged line 1", { exact: true })).toHaveCount(0);
      const above = contextSection
        .getByRole("button", { exact: true, name: "Expand unchanged lines above" })
        .first();
      const below = contextSection
        .getByRole("button", { exact: true, name: "Expand unchanged lines below" })
        .first();
      await expect(above).toBeVisible();
      await expect(below).toBeVisible();
      await expect(contextSection.getByText("unchanged line 198", { exact: true })).toHaveCount(0);
      await expect(contextSection.getByText("unchanged line 202", { exact: true })).toHaveCount(0);
      await above.focus();
      await good.page.keyboard.press("Enter");
      await expect(
        contextSection.getByText("unchanged line 198", { exact: true }).first(),
      ).toBeVisible();
      await below.focus();
      await good.page.keyboard.press("Space");
      await expect(
        contextSection.getByText("unchanged line 202", { exact: true }).first(),
      ).toBeVisible();
      await above.click();
      await expect(
        contextSection.getByText("unchanged line 1", { exact: true }).first(),
      ).toBeVisible();
      await contextSection.locator('[data-column-number="198"]').first().hover();
      await contextSection.locator("[data-utility-button]").click();
      await expect(existingComment).toBeVisible();
      await expect(
        good.page.getByRole("button", { exact: true, name: "Send feedback (1)" }),
      ).toBeVisible();
      await expect(contextSection.getByRole("status")).toHaveText(
        "Revealed context is read-only. Comment on a line in the original diff.",
      );
      await expect(contextSection.getByRole("textbox", { name: "Comment" })).toHaveCount(0);
      await changedLine.scrollIntoViewIfNeeded();
      await good.page.screenshot({
        path: nodePath.resolve(
          evidenceDir,
          `${view === "Unified view" ? "unified" : "split"}-context.png`,
        ),
      });
      const collapseLoaded = contextSection.getByRole("button", {
        exact: true,
        name: `Collapse ${CONTEXT_PATH}`,
      });
      await collapseLoaded.focus();
      await good.page.keyboard.press("Enter");
      const expandLoaded = contextSection.getByRole("button", {
        exact: true,
        name: `Expand ${CONTEXT_PATH}`,
      });
      await expect(expandLoaded).toBeFocused();
      await good.page.keyboard.press("Enter");
      await contextSection.scrollIntoViewIfNeeded();
      await expect(changedLine).toBeVisible();
      await expect(above).toBeVisible();
      const viewedLoaded = contextSection.getByRole("checkbox", {
        exact: true,
        name: `Viewed ${CONTEXT_PATH}`,
      });
      await viewedLoaded.focus();
      await good.page.keyboard.press("Space");
      await expect(viewedLoaded).toBeChecked();
      await expect(viewedLoaded).toBeFocused();
      await good.page.keyboard.press("Space");
      await expect(viewedLoaded).not.toBeChecked();
      await expect(above).toBeVisible();
      await expect(existingComment).toBeVisible();
      checks.push(
        `${view} loads context after refresh without a setup click. Native above/below controls expand hidden lines using keyboard and pointer. Revealed lines refuse comments with visible feedback. Loaded-context Collapse and Viewed controls retain keyboard focus.`,
      );
    };
    await verifyContextView("Unified view");
    await verifyContextView("Split view");
    const refresh = good.page.getByRole("button", { exact: true, name: "Refresh" });
    const retry = contextSection.getByRole("button", { exact: true, name: "Retry context" });
    good.fixture.failNextContext("read");
    await refresh.click();
    await contextSection.scrollIntoViewIfNeeded();
    await expect(retry).toBeEnabled();
    await expect(contextSection.getByRole("status")).toHaveText("Could not load context. Retry.");
    await expect(changedLine).toBeVisible();
    const releaseRetry = good.fixture.deferNextContext();
    await retry.press("Enter");
    await expect(contextSection.getByRole("status")).toHaveText("Loading context…");
    const contextViewed = contextSection.getByRole("checkbox", { name: `Viewed ${CONTEXT_PATH}` });
    await contextViewed.focus();
    releaseRetry();
    await expect(
      contextSection.getByRole("button", { name: "Expand unchanged lines above" }).first(),
    ).toBeVisible();
    await expect(contextViewed).toBeFocused();
    checks.push(
      "An automatic read failure keeps the patch visible. Retry with Enter restores gap controls.",
    );

    const release = good.fixture.deferNextContext();
    const contextCalls = () =>
      good.fixture.calls.filter(
        (call) => call.method === "getTextContext" && call.input.patch === CONTEXT_PATCH,
      ).length;
    const previousCalls = contextCalls();
    await refresh.click();
    await contextSection.scrollIntoViewIfNeeded();
    await expect.poll(contextCalls).toBe(previousCalls + 1);
    await expect(contextSection.getByRole("status")).toHaveText("Loading context…");
    good.fixture.failNextContext("stale");
    await refresh.click();
    await contextSection.scrollIntoViewIfNeeded();
    await expect(contextSection.getByRole("status")).toHaveText(
      "Context does not match this diff. Refresh changes.",
    );
    const lateResponse = good.page.waitForResponse(
      (response) =>
        response.url().endsWith("/rpc/getTextContext") &&
        (response.request().postDataJSON() as { patch?: string } | null)?.patch === CONTEXT_PATCH,
    );
    release();
    await lateResponse;
    await expect(contextSection.getByRole("status")).toHaveText(
      "Context does not match this diff. Refresh changes.",
    );
    await expect(contextSection.locator("[data-expand-button]")).toHaveCount(0);
    await expect(changedLine).toBeVisible();
    await expect(retry).toHaveCount(0);
    checks.push(
      "Refresh invalidates an in-flight context response. A stale snapshot retains the partial diff and asks for refresh.",
    );
    report.nativeFileReads = good.fileReads;
    report.rpcCalls = good.fixture.calls;
    assert.ok(
      good.fileReads.includes(
        `/api/v1/environments/${expectedEnvironment}/files/${WORKSPACE_PATH}`,
      ),
      "Native file reads must target the thread environment and workspace path",
    );
    assert.ok(
      good.fileReads.includes(`/api/v1/environments/${expectedEnvironment}/files/${RENAMED_PATH}`),
      "Renamed-file reads must use the current path in the thread environment",
    );
    assert.deepEqual(good.unexpected, []);
    assert.deepEqual(bad.unexpected, []);
    checks.push(
      "No unexpected mutation or sendFeedback reaches the server. Viewed writes remain page-local.",
    );
  } finally {
    await Promise.all([good.context.close(), bad.context.close()]);
  }
} catch (error) {
  report.error = String(error);
  failure = error instanceof Error ? error : new Error(String(error));
} finally {
  try {
    await browser.close();
    report.browserClosed = !browser.isConnected();
    report.installedAfter = installed(await json<PluginList>("/api/v1/plugins"));
    assert.deepEqual(
      report.installedAfter,
      report.installedBefore,
      "The installed plugin changed during verification. Nothing was restored or overwritten.",
    );
    report.savedTabsAfter = await json<unknown>(tabsPath);
    assert.deepEqual(
      report.savedTabsAfter,
      savedTabsBefore,
      "Saved panel tabs changed during verification. No user state was restored or overwritten.",
    );
    checks.push(
      "Owned contexts and browser closed. Installed Changes source, enabled state, status, bundle, and saved panel tabs remain unchanged.",
    );
  } catch (error) {
    report.cleanupError = String(error);
    failure ??= error instanceof Error ? error : new Error(String(error));
  } finally {
    report.status = report.error || report.cleanupError ? "failed" : "passed";
    await writeFile(
      nodePath.resolve(evidenceDir, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    console.log(`BB renderer evidence: ${evidenceDir}`);
  }
}
if (failure !== null) {
  throw failure;
}
console.log(`Passed ${checks.length} BB renderer checks.`);
