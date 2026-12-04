import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import test from "node:test";

const { join } = nodePath;

const SCRIPT_SOURCE = join(import.meta.dirname, "check-review-ui-css.mjs");

const COMPLETE_CSS = [
  ":where([data-bb-plugin=sample]) .inline-flex{display:inline-flex}",
  ":where([data-bb-plugin=sample]) .focus-visible\\:ring-ring\\/20:focus-visible{color:red}",
  ":where([data-bb-plugin=sample]) .mx-2{margin-inline:.5rem}",
  ":where([data-bb-plugin=sample]) .py-2\\.5{padding-block:.625rem}",
  ":where([data-bb-plugin=sample]) .\\[field-sizing\\:content\\]{field-sizing:content}",
  ":where([data-bb-plugin=sample]) .shadow-\\[0_1px_1px_rgb\\(0_0_0\\/0\\.08\\)\\]{box-shadow:0 1px 1px #00000014}",
  ":where([data-bb-plugin=sample]) .min-h-9{min-height:2.25rem}",
  ":where([data-bb-plugin=sample]) .disabled\\:cursor-not-allowed:disabled{cursor:not-allowed}",
  ":where([data-bb-plugin=sample]) .text-\\[11px\\]{font-size:11px}",
  ".review-card.review-card-active{display:flex}",
  ".review-card:has(.review-card-box){color:red}",
].join("\n");

const createWorkspaceFixture = function createWorkspaceFixture(t, css) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-ui-css-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const scriptsDir = join(root, "scripts");
  const reviewUiDir = join(root, "review-ui");
  const pluginDir = join(root, "bb-plugin-sample");
  const unrelatedDir = join(root, "bb-plugin-unrelated");
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(reviewUiDir, { recursive: true });
  mkdirSync(join(pluginDir, "ui"), { recursive: true });
  mkdirSync(join(pluginDir, "dist"), { recursive: true });
  mkdirSync(unrelatedDir, { recursive: true });

  const scriptPath = join(scriptsDir, "check-review-ui-css.mjs");
  copyFileSync(SCRIPT_SOURCE, scriptPath);

  writeFileSync(
    join(unrelatedDir, "package.json"),
    JSON.stringify({ bb: { app: "./app.tsx" }, name: "bb-plugin-unrelated" }),
  );
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({
      bb: { app: "./app.tsx" },
      dependencies: { "@bb-plugins/review-ui": "workspace:*" },
      name: "bb-plugin-sample",
    }),
  );
  writeFileSync(
    join(pluginDir, "app.tsx"),
    'import { Panel } from "./ui/panel";\nexport default Panel;\n',
  );
  writeFileSync(
    join(pluginDir, "ui/panel.tsx"),
    [
      'import type { UnusedType } from "../../review-ui/unused-types";',
      'import { Card } from "../../review-ui/card";',
      "export const Panel = (_unused?: UnusedType) => Card();",
    ].join("\n"),
  );
  writeFileSync(
    join(reviewUiDir, "unused-types.ts"),
    'export type UnusedType = string;\nexport const UNUSED = "never-compiled-class";\n',
  );
  writeFileSync(
    join(reviewUiDir, "styles.ts"),
    [
      'const BASE: string = "inline-flex focus-visible:ring-ring/20";',
      `export const CARD = \`\${BASE} mx-2 py-2.5 [field-sizing:content] shadow-[0_1px_1px_rgb(0_0_0/0.08)]\`;`,
    ].join("\n"),
  );
  writeFileSync(
    join(reviewUiDir, "card.css"),
    [
      "/* .ignored-comment-class */",
      ".review-card.review-card-active { display: flex; opacity: 0.48; transition: opacity .12s; }",
      ".review-card:has(.review-card-box) { color: red; }",
    ].join("\n"),
  );
  writeFileSync(
    join(reviewUiDir, "card.tsx"),
    [
      'import "./card.css";',
      'import { CARD } from "./styles";',
      'const ERROR_TEXT = "Browser could not play this video";',
      'const BUTTON: string = "min-h-9 disabled:cursor-not-allowed";',
      "export const Card = () => (",
      `  <div className={\`\${CARD} review-card review-card-active\`} data-error={ERROR_TEXT}>`,
      '    <span className="review-card-box text-[11px]" />',
      "    <button className={BUTTON} />",
      "  </div>",
      ");",
    ].join("\n"),
  );
  if (css !== null) {
    writeFileSync(join(pluginDir, "dist/app.css"), css);
  }

  return {
    pluginDir,
    root,
    run(args = [], cwd = root) {
      return spawnSync(process.execPath, ["--no-install", scriptPath, ...args], {
        cwd,
        encoding: "utf-8",
        timeout: 15_000,
      });
    },
  };
};

test("CLI discovers review-ui consumers with no args and passes on complete CSS including chained and :has selectors", (t) => {
  const fixture = createWorkspaceFixture(t, COMPLETE_CSS);
  const discovered = fixture.run();
  assert.equal(discovered.error, undefined);
  assert.equal(discovered.status, 0, discovered.stderr);
  assert.equal(discovered.stderr, "");
  assert.match(
    discovered.stdout,
    /^PASS bb-plugin-sample: verified 12 review-ui style classes across 3 files in bb-plugin-sample\/dist\/app\.css\n$/u,
  );

  const explicit = fixture.run(["."], fixture.pluginDir);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stdout, /^PASS bb-plugin-sample: verified 12 review-ui style classes/u);
});

test("CLI fails with exact missing classes and rejects partial or escaped-dot selector lookalikes", (t) => {
  const fixture = createWorkspaceFixture(
    t,
    [
      ".inline-flex{display:inline-flex}",
      ".mx-20{margin-inline:5rem}",
      ".foo\\.py-2\\.5{padding-block:.625rem}",
      ".foo\\.min-h-9{min-height:2.25rem}",
      ".review-card-box{color:red}",
    ].join("\n"),
  );
  const result = fixture.run(["."], fixture.pluginDir);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    [
      "FAIL bb-plugin-sample: missing review-ui styles in bb-plugin-sample/dist/app.css",
      "  review-ui/card.tsx: disabled:cursor-not-allowed, min-h-9, review-card, review-card-active, text-[11px]",
      "  review-ui/styles.ts: [field-sizing:content], focus-visible:ring-ring/20, mx-2, py-2.5, shadow-[0_1px_1px_rgb(0_0_0/0.08)]",
      "  review-ui/card.css: review-card, review-card-active",
      "",
    ].join("\n"),
  );
});

test("CLI exits 1 with a clear error when dist/app.css has not been built", (t) => {
  const fixture = createWorkspaceFixture(t, null);
  const result = fixture.run(["."], fixture.pluginDir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /check-review-ui-css: Missing built stylesheet:/u);
});
