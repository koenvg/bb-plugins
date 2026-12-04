import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";

const { basename, dirname, extname, join, relative, resolve, sep } = nodePath;

const REVIEW_UI_PACKAGE = "@bb-plugins/review-ui";
const RESOLVABLE_EXTENSIONS = ["", ".tsx", ".ts", ".jsx", ".js", ".css"];
const INDEX_FILES = ["index.tsx", "index.ts", "index.jsx", "index.js"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const CSS_ESCAPE_CHARACTER = /[!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~]/gu;
const REGEXP_ESCAPE_CHARACTER = /[.*+?^${}()|[\]\\]/gu;

const transpilers = {
  ".js": new Bun.Transpiler({ loader: "js" }),
  ".jsx": new Bun.Transpiler({ loader: "jsx" }),
  ".ts": new Bun.Transpiler({ loader: "ts" }),
  ".tsx": new Bun.Transpiler({ loader: "tsx" }),
};

const cssEscapeClass = function cssEscapeClass(className) {
  return className.replace(CSS_ESCAPE_CHARACTER, "\\$&");
};

const hasCompiledClass = function hasCompiledClass(css, className) {
  const escaped = cssEscapeClass(className).replace(REGEXP_ESCAPE_CHARACTER, "\\$&");
  const pattern = new RegExp(`(?<!\\\\)\\.${escaped}(?=[,{:\\s\\[>+~.)]|$)`, "u");
  return pattern.test(css);
};

const isWithin = function isWithin(parentDir, targetPath) {
  return targetPath === parentDir || targetPath.startsWith(parentDir + sep);
};

const resolveFile = function resolveFile(basePath) {
  for (const suffix of RESOLVABLE_EXTENSIONS) {
    const candidate = `${basePath}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return realpathSync(candidate);
    }
  }
  if (existsSync(basePath) && statSync(basePath).isDirectory()) {
    for (const indexFile of INDEX_FILES) {
      const candidate = join(basePath, indexFile);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return realpathSync(candidate);
      }
    }
  }
  return null;
};

const resolveSpecifier = function resolveSpecifier(specifier, importer, pluginDir, reviewUiDir) {
  if (specifier.startsWith(".")) {
    return resolveFile(resolve(dirname(importer), specifier));
  }
  if (specifier.startsWith("@/")) {
    return resolveFile(join(pluginDir, specifier.slice(2)));
  }
  if (specifier === REVIEW_UI_PACKAGE) {
    return resolveFile(reviewUiDir);
  }
  if (specifier.startsWith(`${REVIEW_UI_PACKAGE}/`)) {
    return resolveFile(join(reviewUiDir, specifier.slice(REVIEW_UI_PACKAGE.length + 1)));
  }
  return null;
};

const collectReviewUiFiles = function collectReviewUiFiles(pluginDir, reviewUiDir) {
  const canonicalPluginDir = realpathSync(pluginDir);
  const canonicalReviewUiDir = realpathSync(reviewUiDir);
  const manifest = JSON.parse(readFileSync(join(canonicalPluginDir, "package.json"), "utf-8"));
  const appEntry = manifest.bb?.app;
  if (typeof appEntry !== "string" || !appEntry.trim()) {
    throw new Error(`Missing bb.app entry in ${join(canonicalPluginDir, "package.json")}`);
  }
  const entryPath = resolveFile(resolve(canonicalPluginDir, appEntry));
  if (entryPath === null) {
    throw new Error(`Cannot resolve bb.app entry ${appEntry} in ${canonicalPluginDir}`);
  }

  const visited = new Set();
  const queue = [entryPath];
  const sourceFiles = new Set();
  const cssFiles = new Set();

  while (queue.length > 0) {
    const current = queue.pop();
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const extension = extname(current);
    if (isWithin(canonicalReviewUiDir, current)) {
      if (extension === ".css") {
        cssFiles.add(current);
        continue;
      }
      if (SOURCE_EXTENSIONS.has(extension)) {
        sourceFiles.add(current);
      }
    }
    if (!SOURCE_EXTENSIONS.has(extension)) {
      continue;
    }
    const transpiler = transpilers[extension];
    const imports = transpiler.scanImports(readFileSync(current, "utf-8"));
    for (const record of imports) {
      const target = resolveSpecifier(
        record.path,
        current,
        canonicalPluginDir,
        canonicalReviewUiDir,
      );
      if (
        target !== null &&
        !visited.has(target) &&
        (isWithin(canonicalPluginDir, target) || isWithin(canonicalReviewUiDir, target))
      ) {
        queue.push(target);
      }
    }
  }

  return {
    cssFiles: [...cssFiles].toSorted(),
    sourceFiles: [...sourceFiles].toSorted(),
  };
};

const splitTokens = function splitTokens(text, tokens) {
  for (const token of text.split(/\s+/u)) {
    if (token) {
      tokens.add(token);
    }
  }
};

const parseStringConstants = function parseStringConstants(sourceText) {
  const constants = new Map();
  const pattern =
    /(?:export\s+)?const\s+(?<name>[A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:"(?<doubleQuoted>[^"]*)"|'(?<singleQuoted>[^']*)'|`(?<templateLiteral>[^`]*)`)/gu;
  for (const match of sourceText.matchAll(pattern)) {
    const { name, doubleQuoted, singleQuoted, templateLiteral } = match.groups;
    if (templateLiteral === undefined) {
      constants.set(name, { literal: doubleQuoted ?? singleQuoted ?? "", refs: [] });
    } else {
      const refs = [...templateLiteral.matchAll(/\$\{\s*(?<ref>[A-Za-z_$][\w$]*)\s*\}/gu)].map(
        (ref) => ref.groups.ref,
      );
      const literal = templateLiteral.replaceAll(/\$\{[^}]*\}/gu, " ");
      constants.set(name, { literal, refs });
    }
  }
  return constants;
};

const collectConstantTokens = function collectConstantTokens(name, constants, tokens, seen) {
  if (seen.has(name)) {
    return;
  }
  seen.add(name);
  const entry = constants.get(name);
  if (!entry) {
    return;
  }
  splitTokens(entry.literal, tokens);
  for (const ref of entry.refs) {
    collectConstantTokens(ref, constants, tokens, seen);
  }
};

const extractClassesFromSource = function extractClassesFromSource(
  sourceText,
  { includeAllConstants = false } = {},
) {
  const tokens = new Set();
  const constants = parseStringConstants(sourceText);
  const seenConstants = new Set();

  if (includeAllConstants) {
    for (const name of constants.keys()) {
      collectConstantTokens(name, constants, tokens, seenConstants);
    }
  }

  for (const match of sourceText.matchAll(/\bclassName\s*=\s*"(?<classes>[^"]*)"/gu)) {
    splitTokens(match.groups.classes, tokens);
  }
  for (const match of sourceText.matchAll(/\bclassName\s*=\s*'(?<classes>[^']*)'/gu)) {
    splitTokens(match.groups.classes, tokens);
  }
  for (const match of sourceText.matchAll(/\bclassName\s*=\s*\{`(?<template>[^`]*)`\}/gu)) {
    const { template } = match.groups;
    splitTokens(template.replaceAll(/\$\{[^}]*\}/gu, " "), tokens);
    for (const ref of template.matchAll(/\$\{\s*(?<ref>[A-Za-z_$][\w$]*)\s*\}/gu)) {
      collectConstantTokens(ref.groups.ref, constants, tokens, seenConstants);
    }
  }
  for (const match of sourceText.matchAll(
    /\bclassName\s*=\s*\{\s*(?<ref>[A-Za-z_$][\w$]*)\s*\}/gu,
  )) {
    collectConstantTokens(match.groups.ref, constants, tokens, seenConstants);
  }

  return [...tokens].toSorted();
};

const extractClassesFromCss = function extractClassesFromCss(cssText) {
  const selectorsOnly = cssText
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/\{[^{}]*\}/gu, ";");
  const classes = new Set();
  for (const match of selectorsOnly.matchAll(
    /(?<!\\)\.(?<className>[A-Za-z_-][A-Za-z0-9_-]*)(?=[\s,{:[>+~.);]|$)/gu,
  )) {
    classes.add(match.groups.className);
  }
  return [...classes].toSorted();
};

const checkPluginReviewUiCss = function checkPluginReviewUiCss(pluginDir, reviewUiDir) {
  const canonicalPluginDir = realpathSync(pluginDir);
  const canonicalReviewUiDir = realpathSync(reviewUiDir);
  const manifest = JSON.parse(readFileSync(join(canonicalPluginDir, "package.json"), "utf-8"));
  const cssPath = join(canonicalPluginDir, "dist", "app.css");
  if (!existsSync(cssPath)) {
    throw new Error(`Missing built stylesheet: ${cssPath}. Run bb plugin build first.`);
  }
  const css = readFileSync(cssPath, "utf-8");
  const { cssFiles, sourceFiles } = collectReviewUiFiles(canonicalPluginDir, canonicalReviewUiDir);
  const reviewUiFiles = [...sourceFiles, ...cssFiles].toSorted();
  if (reviewUiFiles.length === 0) {
    throw new Error(
      `${manifest.name} does not import any review-ui/ files from ${manifest.bb?.app}`,
    );
  }

  const missing = [];
  const checked = new Set();

  for (const file of sourceFiles) {
    const classes = extractClassesFromSource(readFileSync(file, "utf-8"), {
      includeAllConstants: basename(file) === "styles.ts",
    });
    const missingInFile = [];
    for (const className of classes) {
      checked.add(className);
      if (!hasCompiledClass(css, className)) {
        missingInFile.push(className);
      }
    }
    if (missingInFile.length > 0) {
      missing.push({
        classes: missingInFile,
        file: relative(canonicalReviewUiDir, file),
      });
    }
  }

  for (const file of cssFiles) {
    const classes = extractClassesFromCss(readFileSync(file, "utf-8"));
    const missingInFile = [];
    for (const className of classes) {
      checked.add(className);
      if (!hasCompiledClass(css, className)) {
        missingInFile.push(className);
      }
    }
    if (missingInFile.length > 0) {
      missing.push({
        classes: missingInFile,
        file: relative(canonicalReviewUiDir, file),
      });
    }
  }

  if (checked.size === 0) {
    throw new Error(`Found zero review-ui/ style classes to check for ${manifest.name}`);
  }

  return {
    checkedClasses: checked.size,
    cssPath,
    missing,
    pluginName: manifest.name,
    reviewUiFiles: reviewUiFiles.map((file) => relative(canonicalReviewUiDir, file)),
  };
};

const discoverReviewUiConsumers = function discoverReviewUiConsumers(rootDir) {
  const consumers = [];
  for (const manifestPath of globSync("bb-plugin-*/package.json", { cwd: rootDir }).toSorted()) {
    const manifest = JSON.parse(readFileSync(join(rootDir, manifestPath), "utf-8"));
    if (manifest.dependencies?.[REVIEW_UI_PACKAGE]) {
      consumers.push(join(rootDir, dirname(manifestPath)));
    }
  }
  return consumers;
};

const main = function main(args) {
  const rootDir = realpathSync(dirname(import.meta.dirname));
  const reviewUiDir = join(rootDir, "review-ui");
  const targets =
    args.length > 0 ? args.map((arg) => resolve(arg)) : discoverReviewUiConsumers(rootDir);
  if (targets.length === 0) {
    throw new Error(`No plugins depend on ${REVIEW_UI_PACKAGE}`);
  }

  let failed = false;
  for (const target of targets) {
    const result = checkPluginReviewUiCss(target, reviewUiDir);
    if (result.missing.length > 0) {
      failed = true;
      console.error(
        `FAIL ${result.pluginName}: missing review-ui styles in ${relative(rootDir, result.cssPath)}`,
      );
      for (const entry of result.missing) {
        console.error(`  review-ui/${entry.file}: ${entry.classes.join(", ")}`);
      }
    } else {
      console.log(
        `PASS ${result.pluginName}: verified ${result.checkedClasses} review-ui style classes across ${result.reviewUiFiles.length} files in ${relative(rootDir, result.cssPath)}`,
      );
    }
  }
  return failed ? 1 : 0;
};

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`check-review-ui-css: ${error.message}`);
  process.exitCode = 1;
}
