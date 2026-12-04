import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { promisify } from "node:util";
import type { QuotaSnapshot, QuotaWindow } from "../quota/quota.js";
import type { QuotaRead } from "../quota/quota-cache.js";

const { join } = nodePath;
const execFileAsync = promisify(execFile);

const CLI_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"] as const;
export const ANTIGRAVITY_CLI_TIMEOUT_MS = 20_000;
const CLI_MAX_BUFFER = 512 * 1024;
const MAX_RESET_HORIZON_MS = 366 * 86_400_000;
const MAX_WINDOWS = 32;
const MAX_ADDITIONAL_GROUPS = 17;
const WINDOW_ID_PATTERN = /^[a-z][a-z0-9_]{0,47}_window$/u;
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/u;
const AUTH_ERROR_PATTERN =
  /\b(?:auth(?:entication)?|sign[- ]?in|log[- ]?in|logged out|unauthenticated|unauthorized|not signed in|not logged in|oauth|credentials? required|session expired)\b/iu;
const NETWORK_ERROR_PATTERN =
  /\b(?:econnrefused|econnreset|enotfound|etimedout|eai_again|network|timed out|timeout|fetch failed|socket hang up|dns)\b/iu;

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : null;

const clampFractionPercent = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 10_000) / 100;
};

const parseResetAt = (value: unknown, observedAtMs: number): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > observedAtMs + MAX_RESET_HORIZON_MS) {
    return null;
  }
  return new Date(parsed).toISOString();
};

const boundedLabel = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim().slice(0, 48).trim();
  return trimmed.length > 0 && SAFE_NAME_PATTERN.test(trimmed) ? trimmed : fallback;
};

const normalizeWindowId = (rawWindow: unknown, rawId: unknown, usedIds: Set<string>): string => {
  if (rawWindow === "5h" && !usedIds.has("primary_window")) {
    return "primary_window";
  }
  if (rawWindow === "weekly" && !usedIds.has("secondary_window")) {
    return "secondary_window";
  }
  let source = "quota";
  if (typeof rawWindow === "string" && rawWindow.trim().length > 0) {
    source = rawWindow;
  } else if (typeof rawId === "string") {
    source = rawId;
  }
  let stem = source
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/gu, "_")
    .replaceAll(/^_+|_+$/gu, "")
    .replace(/_window$/u, "");
  if (!stem || !/^[a-z]/u.test(stem)) {
    stem = stem ? `w_${stem}` : "quota";
  }
  stem = stem.slice(0, 48);
  let candidate = `${stem}_window`;
  let suffix = 2;
  while (usedIds.has(candidate) || !WINDOW_ID_PATTERN.test(candidate)) {
    const tag = `_${suffix}`;
    candidate = `${stem.slice(0, 48 - tag.length)}${tag}_window`;
    suffix += 1;
  }
  return candidate;
};

const normalizeWindowName = (rawWindow: unknown, rawName: unknown): string => {
  if (rawWindow === "5h") {
    return "5 hours";
  }
  if (rawWindow === "weekly") {
    return "7 days";
  }
  return boundedLabel(rawName, boundedLabel(rawWindow, "Window"));
};

const normalizeBuckets = (rawBuckets: unknown, observedAtMs: number): QuotaWindow[] | null => {
  if (!Array.isArray(rawBuckets) || rawBuckets.length > MAX_WINDOWS) {
    return null;
  }
  const usedIds = new Set<string>();
  const windows: QuotaWindow[] = [];
  for (const item of rawBuckets) {
    const bucket = asRecord(item);
    if (!bucket) {
      continue;
    }
    const remainingPercent = clampFractionPercent(bucket.remaining_fraction);
    if (remainingPercent === null) {
      continue;
    }
    const id = normalizeWindowId(bucket.window, bucket.id, usedIds);
    usedIds.add(id);
    windows.push({
      id,
      name: normalizeWindowName(bucket.window, bucket.name),
      remainingPercent,
      resetAt: parseResetAt(bucket.reset_time, observedAtMs),
    });
  }
  return windows;
};

const findGeminiGroupIndex = (groups: readonly RecordValue[]): number => {
  const exact = groups.findIndex(
    (group) =>
      typeof group.name === "string" && group.name.trim().toLowerCase() === "gemini models",
  );
  if (exact !== -1) {
    return exact;
  }
  return groups.findIndex(
    (group) => typeof group.name === "string" && group.name.toLowerCase().includes("gemini"),
  );
};

const extractGroupRecords = (payload: unknown, observedAtMs: number): RecordValue[] | null => {
  const root = asRecord(payload);
  if (
    !root ||
    root.status !== "SUCCESS" ||
    !Number.isFinite(observedAtMs) ||
    observedAtMs < 0 ||
    observedAtMs > Date.UTC(2100, 0, 1)
  ) {
    return null;
  }
  const command = asRecord(root.command);
  if (!command || command.name !== "usage") {
    return null;
  }
  const data = asRecord(command.data);
  if (!data || !Array.isArray(data.groups) || data.groups.length > MAX_ADDITIONAL_GROUPS + 1) {
    return null;
  }
  const groupRecords = data.groups
    .map((entry) => asRecord(entry))
    .filter((entry): entry is RecordValue => entry !== null);
  return groupRecords.length ? groupRecords : null;
};

const selectBindingWindow = (windows: readonly QuotaWindow[]): QuotaWindow | null => {
  let best: QuotaWindow | null = null;
  for (const item of windows) {
    if (best === null || item.remainingPercent < best.remainingPercent) {
      best = item;
    }
  }
  return best;
};

export const normalizeAntigravityQuota = function normalizeAntigravityQuota(
  payload: unknown,
  observedAtMs: number,
): QuotaSnapshot | null {
  const groupRecords = extractGroupRecords(payload, observedAtMs);
  if (!groupRecords) {
    return null;
  }

  const geminiIndex = findGeminiGroupIndex(groupRecords);
  let general: QuotaWindow[] = [];
  const additional: QuotaSnapshot["additional"] = [];

  for (let index = 0; index < groupRecords.length; index += 1) {
    const group = groupRecords[index];
    const windows = normalizeBuckets(group.buckets, observedAtMs);
    if (!windows) {
      return null;
    }
    if (!windows.length) {
      continue;
    }
    if (index === geminiIndex) {
      general = windows;
    } else {
      additional.push({
        name: boundedLabel(group.name, `Additional limit ${additional.length + 1}`),
        windows,
      });
    }
  }

  if (additional.length > MAX_ADDITIONAL_GROUPS) {
    return null;
  }
  let totalWindows = general.length;
  for (const group of additional) {
    totalWindows += group.windows.length;
  }
  if (totalWindows === 0 || totalWindows > MAX_WINDOWS) {
    return null;
  }

  const binding = selectBindingWindow(general);
  return {
    additional,
    bankedResets: null,
    bindingRemainingPercent: binding?.remainingPercent ?? null,
    bindingWindowId: binding?.id ?? null,
    general,
    observedAt: new Date(observedAtMs).toISOString(),
    plan: null,
  };
};

export type AntigravityExec = (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; signal: AbortSignal; timeout: number },
) => Promise<{ stderr: string; stdout: string }>;

export interface AntigravityQuotaOptions {
  binary?: string;
  exec?: AntigravityExec;
  now?: () => number;
}

const defaultExec: AntigravityExec = (file, args, options) =>
  execFileAsync(file, [...args], {
    encoding: "utf-8",
    maxBuffer: options.maxBuffer,
    signal: options.signal,
    timeout: options.timeout,
  });

const resolveAntigravityBinary = (override?: string): string => {
  const trimmedOverride = override?.trim();
  if (trimmedOverride) {
    return trimmedOverride;
  }
  const envPath = process.env.ANTIGRAVITY_CLI_PATH?.trim();
  if (envPath) {
    return envPath;
  }
  const localBin = join(homedir(), ".local", "bin", "antigravity");
  try {
    accessSync(localBin, constants.X_OK);
    return localBin;
  } catch {
    return "antigravity";
  }
};

const extractJsonErrorText = (root: RecordValue): string => {
  const parts: string[] = [];
  if (typeof root.status === "string") {
    parts.push(root.status);
  }
  if (typeof root.message === "string") {
    parts.push(root.message);
  }
  if (typeof root.error === "string") {
    parts.push(root.error);
  } else {
    const nested = asRecord(root.error);
    if (typeof nested?.code === "string") {
      parts.push(nested.code);
    }
    if (typeof nested?.message === "string") {
      parts.push(nested.message);
    }
  }
  const command = asRecord(root.command);
  if (typeof command?.error === "string") {
    parts.push(command.error);
  } else {
    const nested = asRecord(command?.error);
    if (typeof nested?.message === "string") {
      parts.push(nested.message);
    }
  }
  return parts.join(" ");
};

const classifyOutput = (
  stdout: string,
  stderr: string,
  observedAtMs: number,
  failedProcess: boolean,
): QuotaRead => {
  const trimmed = stdout.trim();
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const root = asRecord(parsed);
      if (root?.status === "SUCCESS") {
        const snapshot = normalizeAntigravityQuota(parsed, observedAtMs);
        return snapshot ? { snapshot, status: "ok" } : { snapshot: null, status: "unsupported" };
      }
      if (root) {
        const detail = `${extractJsonErrorText(root)} ${stderr}`;
        if (AUTH_ERROR_PATTERN.test(detail)) {
          return { snapshot: null, status: "auth-required" };
        }
        if (NETWORK_ERROR_PATTERN.test(detail)) {
          return { snapshot: null, status: "network" };
        }
        return {
          snapshot: null,
          status: typeof root.status === "string" ? "service" : "unsupported",
        };
      }
      return { snapshot: null, status: "unsupported" };
    } catch {
      if (!failedProcess) {
        return AUTH_ERROR_PATTERN.test(stderr)
          ? { snapshot: null, status: "auth-required" }
          : { snapshot: null, status: "unsupported" };
      }
    }
  }
  const combined = `${stderr} ${stdout}`;
  if (AUTH_ERROR_PATTERN.test(combined)) {
    return { snapshot: null, status: "auth-required" };
  }
  if (NETWORK_ERROR_PATTERN.test(combined)) {
    return { snapshot: null, status: "network" };
  }
  return { snapshot: null, status: failedProcess ? "service" : "unsupported" };
};

const classifyExecError = (error: unknown, observedAtMs: number): QuotaRead => {
  const record = asRecord(error);
  const code = record?.code;
  if (code === "ENOENT" || code === "EACCES") {
    return { snapshot: null, status: "runtime-unavailable" };
  }
  const stderr = typeof record?.stderr === "string" ? record.stderr : "";
  const stdout = typeof record?.stdout === "string" ? record.stdout : "";
  if (stdout.trim() || stderr.trim()) {
    return classifyOutput(stdout, stderr, observedAtMs, true);
  }
  if (record?.killed === true || code === "ETIMEDOUT" || code === "ABORT_ERR") {
    return { snapshot: null, status: "network" };
  }
  return { snapshot: null, status: "service" };
};

export const readAntigravityQuota = async function readAntigravityQuota(
  signal: AbortSignal,
  options?: AntigravityQuotaOptions,
): Promise<QuotaRead> {
  const now = options?.now ?? Date.now;
  if (signal.aborted) {
    return { snapshot: null, status: "network" };
  }
  const binary = resolveAntigravityBinary(options?.binary);
  const exec = options?.exec ?? defaultExec;
  try {
    const { stdout, stderr } = await exec(binary, CLI_ARGS, {
      maxBuffer: CLI_MAX_BUFFER,
      signal,
      timeout: ANTIGRAVITY_CLI_TIMEOUT_MS,
    });
    return classifyOutput(stdout, stderr, now(), false);
  } catch (error) {
    return classifyExecError(error, now());
  }
};
