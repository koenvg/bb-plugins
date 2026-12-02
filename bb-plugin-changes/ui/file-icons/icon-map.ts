import type { FileIconName } from "./svgs";

const EXTENSION_ICONS: Readonly<Record<string, FileIconName>> = {
  "7z": "zip",
  avif: "image",
  bash: "console",
  bmp: "image",
  c: "c",
  cc: "cpp",
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  cts: "typescript",
  cxx: "cpp",
  env: "tune",
  fish: "console",
  gif: "image",
  go: "go",
  gql: "graphql",
  graphql: "graphql",
  gz: "zip",
  h: "h",
  hh: "h",
  hpp: "h",
  htm: "html",
  html: "html",
  ico: "image",
  java: "java",
  jpeg: "image",
  jpg: "image",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "react",
  kt: "kotlin",
  kts: "kotlin",
  less: "css",
  lock: "lock",
  log: "document",
  m4v: "video",
  markdown: "markdown",
  md: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  mov: "video",
  mp4: "video",
  mts: "typescript",
  ogg: "video",
  ogv: "video",
  pdf: "pdf",
  php: "php",
  png: "image",
  py: "python",
  rar: "zip",
  rb: "ruby",
  rs: "rust",
  sass: "sass",
  scss: "sass",
  sh: "console",
  sql: "database",
  svelte: "svelte",
  svg: "svg",
  swift: "swift",
  tar: "zip",
  tgz: "zip",
  toml: "settings",
  ts: "typescript",
  tsx: "react_ts",
  txt: "document",
  vue: "vue",
  webm: "video",
  webp: "image",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  zip: "zip",
  zsh: "console",
};

const FILENAME_ICONS: Readonly<Record<string, FileIconName>> = {
  ".dockerignore": "docker",
  ".gitattributes": "git",
  ".gitignore": "git",
  ".gitmodules": "git",
  ".npmignore": "npm",
  ".npmrc": "npm",
  dockerfile: "docker",
  "package-lock.json": "lock",
  "package.json": "nodejs",
  "pnpm-lock.yaml": "lock",
  "yarn.lock": "lock",
};

export const getFileIconName = function getFileIconName(filename: string): FileIconName {
  const base = (filename.split("/").pop() ?? filename).toLowerCase();

  const byName = FILENAME_ICONS[base];
  if (byName !== undefined) {
    return byName;
  }
  if (base.endsWith(".d.ts")) {
    return "typescript-def";
  }
  if (base === "readme" || /^readme\.[^.]+$/u.test(base)) {
    return "readme";
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return "tune";
  }

  const extension = base.includes(".") ? (base.split(".").pop() ?? "") : "";
  return EXTENSION_ICONS[extension] ?? "file";
};
