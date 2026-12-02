import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { createApiLinter } from "./lint-api-contracts.mjs";

const { dirname, join } = path;
const root = dirname(import.meta.dirname);
const tasks = "bb-plugin-tasks-plus";
const encoding = "api-contracts/text-encoding-identifier-case";

const lint = async (relativePath, source) => {
  const file = join(root, relativePath);
  const options = {
    allowJs: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ESNext,
  };
  const host = ts.createCompilerHost(options);
  const { readFile } = host;
  host.readFile = (name) => (name === file ? source : readFile(name));
  const program = ts.createProgram([file], options, host);
  const [result] = await createApiLinter([program]).lintText(source, { filePath: file });
  return result.messages.map(({ line, ruleId, message }) => [line, ruleId, message]);
};

test("wire literals keep their spelling but genuine encoding arguments and options do not", async () => {
  const diagnostics = await lint(
    `${tasks}/cli/client-files.ts`,
    `import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readFile } from "node:fs/promises";
declare const api: BbPluginApi;
declare const fixture: { contentEncoding?: "base64" | "utf8" };
const file = await api.sdk.files.read({ path: "test.txt" });
file.contentEncoding === "utf8";
await api.sdk.files.write({ content: "hi", contentEncoding: "utf8", path: "test.txt" });
const other = { contentEncoding: "utf8" };
await readFile("test.txt", "utf8");
await readFile("test.txt", { encoding: "ASCII" });
new TextDecoder("UTF-8");
await readFile("test.txt", "utf-8");
fixture.contentEncoding === "utf8";
const nativeRead = (path: string, encoding: "base64" | "utf8") => readFile(path, encoding);
await nativeRead("test.txt", "utf8");
type SdkWrite = Parameters<BbPluginApi["sdk"]["files"]["write"]>[0];
declare const writeFixture: SdkWrite & { contentEncoding?: "base64" | "utf8" };`,
  );
  assert.deepEqual(diagnostics, [
    [4, encoding, "Prefer `utf-8` over `utf8`."],
    [8, encoding, "Prefer `utf-8` over `utf8`."],
    [9, encoding, "Prefer `utf-8` over `utf8`."],
    [10, encoding, "Prefer `ascii` over `ASCII`."],
    [11, encoding, "Prefer `utf-8` over `UTF-8`."],
    [13, encoding, "Prefer `utf-8` over `utf8`."],
    [14, encoding, "Prefer `utf-8` over `utf8`."],
    [15, encoding, "Prefer `utf-8` over `utf8`."],
  ]);
});

test("only Window messaging requires the target origin", async () => {
  const diagnostics = await lint(
    "bb-plugin-pr-thread-list/app.test.tsx",
    `new BroadcastChannel("test").postMessage("sent");
const target: Window = window;
target.postMessage("sent");
target.postMessage("sent", "https://example.test");`,
  );
  assert.deepEqual(diagnostics, [
    [
      3,
      "unicorn/require-post-message-target-origin",
      "Missing the \u0060targetOrigin\u0060 argument.",
    ],
  ]);
});

test("Locator.innerText is distinct from a DOM innerText property", async () => {
  const diagnostics = await lint(
    `${tasks}/scripts/navigation-benchmark/local-harness.mjs`,
    `/** @param {import("@playwright/test").Locator} locator */
async function read(locator) {
  await locator.innerText();
  return document.body.innerText;
}`,
  );
  assert.deepEqual(diagnostics, [
    [
      4,
      "unicorn/prefer-dom-node-text-content",
      "Prefer \u0060.textContent\u0060 over \u0060.innerText\u0060.",
    ],
  ]);
});
