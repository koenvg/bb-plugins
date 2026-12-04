import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { everySerial, someSerial, whileAsync } from "../../serial.js";
import nodePath from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { atomicWrite, publishControl, readControlRecord } from "./collector-control.js";
import { legacyConfirmationSchema } from "../history-contract.js";
import type { LegacyConfirmation, HistoryReadiness } from "../history-contract.js";
import { reconcileCollector } from "../storage/history-ingest.js";
import type { IngestOptions } from "../storage/history-ingest.js";
import { parseCompact } from "./usage-record.js";

const { join } = nodePath;
const RECEIPT = "legacy-retirement-v1.json";
const LOCK = "legacy-retirement-v1.lock";
const MAX_LINE = 64 * 1024;
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const manifestSchema = z
  .object({ identity: z.string().max(128), size: count, stamp: z.string().max(128) })
  .strict();
type Manifest = z.infer<typeof manifestSchema>;
const inputSchema = z
  .object({ dropping: z.boolean(), manifest: manifestSchema.nullable(), offset: count })
  .strict();
const groupSchema = z
  .object({
    inputs: z.tuple([inputSchema, inputSchema]),
    kind: z.enum(["events", "confirmations"]),
    output: count,
    outputIdentity: z.string().max(128).nullable(),
    phase: z.enum(["copy", "replace", "cleanup", "done"]),
    published: manifestSchema.nullable(),
  })
  .strict();
const receiptSchema = z
  .object({
    created: z.iso.datetime(),
    cutoff: z.iso.datetime(),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    groups: z.tuple([groupSchema, groupSchema]),
    mode: z.enum(["operator", "maintenance"]),
    phase: z.enum(["awaiting-confirmation", "ingesting", "retaining", "complete", "blocked"]),
    reason: z.enum(["source-changed", "source-incomplete", "control-changed"]).optional(),
    revision: z.uuid(),
    token: z.uuid(),
    version: z.literal(1),
  })
  .strict()
  .refine((r) => r.groups[0].kind === "events" && r.groups[1].kind === "confirmations");
type Receipt = z.infer<typeof receiptSchema>;
type Group = Receipt["groups"][number];
type Status = NonNullable<NonNullable<HistoryReadiness["health"]>["legacyRetirement"]>;
export type LegacyOptions = IngestOptions & {
  checkpoint?: (step: string) => void;
};
const absent = (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "ENOENT";
const names = (kind: Group["kind"]) => ({
  legacy: `${kind}-v1.jsonl`,
  retained: `${kind}-legacy-retained-v1.jsonl`,
  spool: `.${kind}-legacy-retained-v1.tmp`,
});
const same = (a: Manifest | null, b: Manifest | null) =>
  a?.identity === b?.identity && a?.stamp === b?.stamp && a?.size === b?.size;
const sameOutput = (a: Manifest | null, b: Manifest | null) =>
  a?.identity === b?.identity &&
  a?.size === b?.size &&
  a?.stamp.split(":")[0] === b?.stamp.split(":")[0];
const describe = function describe(stat: BigIntStats): Manifest {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
    throw new Error("Legacy retirement unavailable");
  }
  return manifestSchema.parse({
    identity: `${stat.dev}:${stat.ino}`,
    size: Number(stat.size),
    stamp: `${stat.mtimeNs}:${stat.ctimeNs}`,
  });
};
const manifest = async function manifest(path: string): Promise<Manifest | null> {
  try {
    return describe(await lstat(path, { bigint: true }));
  } catch (error) {
    if (absent(error)) {
      return null;
    }
    throw error;
  }
};
const json = async function json(path: string, maximum = 32_768) {
  let file;
  try {
    // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (absent(error)) {
      return null;
    }
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) {
      throw new Error("Legacy retirement unavailable");
    }
    const bytes = Buffer.alloc(maximum + 1);
    const result = await file.read(bytes, 0, bytes.length, 0);
    if (result.bytesRead > maximum) {
      throw new Error("Legacy retirement unavailable");
    }
    return JSON.parse(bytes.subarray(0, result.bytesRead).toString("utf-8"));
  } finally {
    await file.close();
  }
};
const syncDirectory = async function syncDirectory(directory: string) {
  // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
  const file = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
};
const save = async function save(directory: string, receipt: Receipt, signal: AbortSignal) {
  await atomicWrite(join(directory, RECEIPT), JSON.stringify(receiptSchema.parse(receipt)), signal);
  await syncDirectory(directory);
};
/** One host-owned operation at a time. Only an exited recorded maintenance PID permits stale-lock recovery. */
const lock = async function lock(directory: string) {
  const path = join(directory, LOCK);
  let shouldRecover = false;
  try {
    const file = await open(
      path,
      // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(JSON.stringify({ pid: process.pid }));
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
      throw error;
    }
    shouldRecover = true;
  }
  if (shouldRecover) {
    const before = await manifest(path);
    const value = z
      .object({ pid: z.number().int().positive() })
      .strict()
      .parse(await json(path, 128));
    try {
      process.kill(value.pid, 0);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ESRCH") {
        throw error;
      }
      if (same(before, await manifest(path))) {
        await unlink(path);
        return lock(directory);
      }
    }
    throw new Error("Legacy retirement busy");
  }
  const owned = await manifest(path);
  return async () => {
    if (same(owned, await manifest(path))) {
      await unlink(path);
    }
  };
};
const pending = function pending(db: HistoryDatabase, value: boolean) {
  db.prepare("INSERT OR REPLACE INTO history_legacy_pending VALUES (1,?)").run(value ? 1 : 0);
};
const publicStatus = function publicStatus(receipt: Receipt): Status {
  return receipt.phase === "awaiting-confirmation"
    ? {
        expiresAt: new Date(Date.parse(receipt.created) + 15 * 60_000).toISOString(),
        phase: receipt.phase,
        reason: "confirmation-required",
        token: receipt.token,
      }
    : { phase: receipt.phase, ...(receipt.reason ? { reason: receipt.reason } : {}) };
};
const begin = async function begin(
  db: HistoryDatabase,
  directory: string,
  now: number,
  revision: string,
  mode: Receipt["mode"],
  previous?: Receipt | null,
): Promise<Receipt> {
  const cutoff = (
    db.prepare("SELECT detail_cutoff FROM history_retention WHERE id=1").get() as {
      detail_cutoff: string;
    }
  ).detail_cutoff;
  const buildGroup = async (kind: Group["kind"]): Promise<Group> => {
    const paths = names(kind);
    const retainedManifest = await manifest(join(directory, paths.retained));
    const legacyManifest = await manifest(join(directory, paths.legacy));
    const inputs: Group["inputs"] = [
      { dropping: false, manifest: retainedManifest, offset: 0 },
      { dropping: false, manifest: legacyManifest, offset: 0 },
    ];
    const staged = await manifest(join(directory, paths.spool));
    const owned = previous?.groups.find((group) => group.kind === kind)?.outputIdentity;
    if (staged && staged.size && staged.identity !== owned) {
      throw new Error("Legacy retirement unavailable");
    }
    return {
      inputs,
      kind,
      output: 0,
      outputIdentity: staged?.identity ?? null,
      phase: "copy",
      published: null,
    };
  };
  const groups: Group[] = [await buildGroup("events"), await buildGroup("confirmations")];
  return receiptSchema.parse({
    created: new Date(now).toISOString(),
    cutoff,
    day: new Date(now).toISOString().slice(0, 10),
    groups,
    mode,
    phase: mode === "operator" ? "awaiting-confirmation" : "ingesting",
    revision,
    token: randomUUID(),
    version: 1,
  });
};
const validSources = function validSources(directory: string, receipt: Receipt) {
  const isGroupValid = async (group: Group): Promise<boolean> => {
    const paths = names(group.kind);
    const retained = await manifest(join(directory, paths.retained));
    const published =
      group.published &&
      (group.phase === "replace"
        ? sameOutput(retained, group.published)
        : same(retained, group.published));
    if (group.phase === "copy" && !same(retained, group.inputs[0].manifest)) {
      return false;
    }
    if (group.phase === "replace" && !published && !same(retained, group.inputs[0].manifest)) {
      return false;
    }
    if ((group.phase === "cleanup" || group.phase === "done") && !published) {
      return false;
    }
    const original = await manifest(join(directory, paths.legacy));
    if (group.phase === "done") {
      if (original !== null) {
        return false;
      }
    } else if (
      (group.phase !== "cleanup" || original !== null) &&
      !same(original, group.inputs[1].manifest)
    ) {
      return false;
    }
    return true;
  };
  return everySerial(receipt.groups, isGroupValid);
};
const needsReconciliation = function needsReconciliation(db: HistoryDatabase, directory: string) {
  const candidateNames = (["events", "confirmations"] as const).flatMap((kind) => {
    const paths = names(kind);
    return [paths.retained, paths.legacy];
  });
  return someSerial(candidateNames, async (name) => {
    const source = await manifest(join(directory, name));
    if (!source?.size) {
      return false;
    }
    const indexed = db
      .prepare("SELECT identity,size,offset FROM collector_sources WHERE name=?")
      .get(name) as { identity: string; size: number; offset: number } | undefined;
    return (
      !indexed ||
      indexed.identity !== source.identity ||
      indexed.size !== source.size ||
      indexed.offset !== source.size
    );
  });
};
const keep = function keep(db: HistoryDatabase, line: string, kind: Group["kind"], cutoff: string) {
  const record = parseCompact(line, kind === "confirmations");
  if (!record) {
    // Ingestion already committed scoped uncertainty for invalid records.
    return false;
  }
  if ("workspace" in record) {
    return new Date(record.occurredAt).toISOString() >= cutoff;
  }
  return !!db
    .prepare("SELECT event_id FROM usage_compact WHERE event_id=? AND occurred_at>=? LIMIT 1")
    .get(record.eventId, cutoff);
};
const copyChunk = async function copyChunk(
  db: HistoryDatabase,
  writeAll: (line: Buffer) => Promise<void>,
  group: Group,
  input: Group["inputs"][number],
  boundarySize: number,
  chunk: Buffer,
  bytesRead: number,
  rows: number,
  cutoff: string,
  signal: AbortSignal,
) {
  let consumed = 0;
  let remainingRows = rows;
  const nextKeptLine = (): Buffer | null => {
    while (consumed < bytesRead && remainingRows > 0) {
      signal.throwIfAborted();
      const end = chunk.indexOf(10, consumed);
      if (end === -1) {
        if (input.dropping || bytesRead - consumed > MAX_LINE) {
          input.dropping = true;
          consumed = bytesRead;
        } else if (input.offset + bytesRead === boundarySize) {
          throw new Error("Legacy retirement source incomplete");
        }
        return null;
      }
      remainingRows -= 1;
      const kept =
        !input.dropping &&
        end - consumed <= MAX_LINE &&
        keep(db, chunk.subarray(consumed, end).toString("utf-8"), group.kind, cutoff);
      const line = kept ? chunk.subarray(consumed, end + 1) : null;
      input.dropping = false;
      consumed = end + 1;
      if (line) {
        return line;
      }
    }
    return null;
  };
  await whileAsync(async () => {
    const line = nextKeptLine();
    if (!line) {
      return false;
    }
    await writeAll(line);
    return true;
  });
  return { bytes: consumed, rows: remainingRows };
};
const copy = async function copy(
  db: HistoryDatabase,
  directory: string,
  receipt: Receipt,
  group: Group,
  options: LegacyOptions,
) {
  const paths = names(group.kind);
  const spool = join(directory, paths.spool);
  const output = await open(
    spool,
    // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const state = describe(await output.stat({ bigint: true }));
    if (
      group.outputIdentity
        ? state.identity !== group.outputIdentity || state.size < group.output
        : state.size !== 0
    ) {
      throw new Error("Legacy retirement unavailable");
    }
    if (!group.outputIdentity) {
      group.outputIdentity = state.identity;
      await save(directory, receipt, options.signal);
    }
    // Remove only uncommitted bytes in this private, fenced spool.
    await output.truncate(group.output);
    let rows = Math.max(1, Math.min(options.rows ?? 500, 500));
    let bytesLeft = 128 * 1024;
    const writeAll = async (line: Buffer): Promise<void> => {
      let written = 0;
      await whileAsync(async () => {
        if (written >= line.length) {
          return false;
        }
        const result = await output.write(
          line,
          written,
          line.length - written,
          group.output + written,
        );
        if (!result.bytesWritten) {
          throw new Error("Legacy retirement unavailable");
        }
        written += result.bytesWritten;
        return true;
      });
      group.output += line.length;
    };
    const copyInput = async (index: 0 | 1): Promise<void> => {
      if (rows <= 0 || bytesLeft <= 0) {
        return;
      }
      const input = group.inputs[index];
      const boundary = input.manifest;
      if (!boundary || input.offset === boundary.size) {
        return;
      }
      const file = await open(
        join(directory, index === 0 ? paths.retained : paths.legacy),
        // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        if (!same(describe(await file.stat({ bigint: true })), boundary)) {
          throw new Error("Legacy retirement source changed");
        }
        const chunk = Buffer.alloc(Math.min(bytesLeft, boundary.size - input.offset));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, input.offset);
        bytesLeft -= bytesRead;
        const { bytes: consumedBytes, rows: remainingRows } = await copyChunk(
          db,
          writeAll,
          group,
          input,
          boundary.size,
          chunk,
          bytesRead,
          rows,
          receipt.cutoff,
          options.signal,
        );
        rows = remainingRows;
        if (!same(describe(await file.stat({ bigint: true })), boundary)) {
          throw new Error("Legacy retirement source changed");
        }
        input.offset += consumedBytes;
      } finally {
        await file.close();
      }
    };
    await copyInput(0);
    await copyInput(1);
    await output.sync();
    options.checkpoint?.("output-written");
    if (group.inputs.every((input) => !input.manifest || input.offset === input.manifest.size)) {
      group.published = describe(await output.stat({ bigint: true }));
      group.phase = "replace";
    }
    await save(directory, receipt, options.signal);
  } finally {
    await output.close();
  }
};
const validateControl = async function validateControl(directory: string, receipt: Receipt) {
  const control = await readControlRecord(directory);
  if (
    !control ||
    control.protocol !== 2 ||
    (receipt.mode === "operator" && (control.enabled || control.revision !== receipt.revision))
  ) {
    throw new Error("Legacy retirement control changed");
  }
};
const publish = async function publish(
  db: HistoryDatabase,
  directory: string,
  receipt: Receipt,
  group: Group,
  options: LegacyOptions,
) {
  const paths = names(group.kind);
  const target = join(directory, paths.retained);
  const spool = join(directory, paths.spool);
  if (group.phase === "replace") {
    const staged = await manifest(spool);
    if (staged) {
      if (!same(staged, group.published)) {
        throw new Error("Legacy retirement unavailable");
      }
      await validateControl(directory, receipt);
      options.signal.throwIfAborted();
      await rename(spool, target);
      await syncDirectory(directory);
    } else if (!sameOutput(await manifest(target), group.published)) {
      throw new Error("Legacy retirement unavailable");
    }
    const published = await manifest(target);
    if (!published) {
      throw new Error("Legacy retirement source changed");
    }
    group.published = published;
    group.phase = "cleanup";
    await save(directory, receipt, options.signal);
    options.checkpoint?.("published");
  }
  if (group.phase === "cleanup") {
    if (!group.published || !same(await manifest(target), group.published)) {
      throw new Error("Legacy retirement source changed");
    }
    const original = await manifest(join(directory, paths.legacy));
    if (original) {
      if (!same(original, group.inputs[1].manifest)) {
        throw new Error("Legacy retirement source changed");
      }
      await validateControl(directory, receipt);
      options.signal.throwIfAborted();
      await unlink(join(directory, paths.legacy));
      await syncDirectory(directory);
      options.checkpoint?.("source-removed");
    }
    db.transaction(() => {
      for (const name of [paths.legacy, paths.retained]) {
        const progress = db
          .prepare("SELECT invalid FROM collector_sources WHERE name=?")
          .get(name) as
          | {
              invalid: number;
            }
          | undefined;
        if (progress) {
          db.prepare(
            "UPDATE history_counters SET invalid_records=invalid_records+? WHERE id=1",
          ).run(progress.invalid);
        }
        db.prepare("DELETE FROM collector_sources WHERE name=?").run(name);
      }
    });
    group.phase = "done";
    await save(directory, receipt, options.signal);
  }
};
type LegacyAction = "prepare-legacy" | "retire-legacy";
interface RetirementResult {
  status?: Status;
  failed: boolean;
}
const validateRetirement = async function validateRetirement(
  db: HistoryDatabase,
  directory: string,
  receipt: Receipt,
  control: NonNullable<Awaited<ReturnType<typeof readControlRecord>>>,
  now: number,
  signal: AbortSignal,
  action: LegacyAction | undefined,
  confirmation: LegacyConfirmation | undefined,
): Promise<RetirementResult | undefined> {
  const fenced = control.protocol === 2;
  // Prepare just published its own revision; the snapshot read above is intentionally stale.
  const controlChanged =
    !fenced ||
    (receipt.mode === "operator" &&
      receipt.phase !== "complete" &&
      (control.enabled || control.revision !== receipt.revision));
  if (controlChanged && action !== "prepare-legacy") {
    receipt.phase = "blocked";
    receipt.reason = "control-changed";
    pending(db, true);
    await save(directory, receipt, signal);
    return { failed: true, status: publicStatus(receipt) };
  }
  if (!(await validSources(directory, receipt))) {
    receipt.phase = "blocked";
    receipt.reason = "source-changed";
    pending(db, true);
    await save(directory, receipt, signal);
    return { failed: true, status: publicStatus(receipt) };
  }
  if (action === "retire-legacy") {
    const parsed = legacyConfirmationSchema.safeParse(confirmation);
    if (
      !parsed.success ||
      parsed.data.token !== receipt.token ||
      receipt.phase !== "awaiting-confirmation" ||
      now < Date.parse(receipt.created) ||
      now > Date.parse(receipt.created) + 15 * 60_000
    ) {
      return {
        failed: true,
        status: { ...publicStatus(receipt), reason: "confirmation-invalid" },
      };
    }
    receipt.phase = "ingesting";
    await save(directory, receipt, signal);
  }
  if (receipt.phase === "awaiting-confirmation") {
    pending(db, true);
    return { failed: false, status: publicStatus(receipt) };
  }
  if (receipt.phase === "blocked") {
    pending(db, true);
    return { failed: true, status: publicStatus(receipt) };
  }
  return undefined;
};
const advanceRetirement = async function advanceRetirement(
  db: HistoryDatabase,
  directory: string,
  receipt: Receipt,
  day: string,
  now: number,
  options: LegacyOptions,
): Promise<RetirementResult> {
  pending(db, receipt.phase !== "complete");
  if (
    receipt.phase === "ingesting" ||
    (receipt.phase === "retaining" && (await needsReconciliation(db, directory)))
  ) {
    const backlog = await reconcileCollector(db, directory, {
      ...options,
      legacyOnly: true,
      now,
      rows: options.rows ?? 500,
    });
    if (!(await validSources(directory, receipt))) {
      throw new Error("Legacy retirement source changed");
    }
    const incomplete = db
      .prepare(
        "SELECT name FROM collector_sources WHERE name IN ('events-v1.jsonl','confirmations-v1.jsonl','events-legacy-retained-v1.jsonl','confirmations-legacy-retained-v1.jsonl') AND (stalled=1 OR (dropping=1 AND offset=size)) LIMIT 1",
      )
      .get();
    if (incomplete) {
      throw new Error("Legacy retirement source incomplete");
    }
    if (backlog) {
      return { failed: false, status: publicStatus(receipt) };
    }
    if (receipt.phase === "ingesting") {
      receipt.phase = "retaining";
      await save(directory, receipt, options.signal);
    }
  }
  if (receipt.phase === "retaining") {
    const group = receipt.groups.find((value) => value.phase !== "done");
    if (group) {
      if (group.phase === "copy") {
        await copy(db, directory, receipt, group, options);
      }
      if (!(await validSources(directory, receipt))) {
        throw new Error("Legacy retirement source changed");
      }
      if (group.phase === "replace" || group.phase === "cleanup") {
        await publish(db, directory, receipt, group, options);
      }
    }
    if (receipt.groups.every((value) => value.phase === "done")) {
      receipt.phase = "complete";
      await save(directory, receipt, options.signal);
    }
  }
  const more = receipt.phase !== "complete" || day > receipt.day;
  pending(db, more);
  return {
    failed: false,
    status: more && receipt.phase === "complete" ? { phase: "retaining" } : publicStatus(receipt),
  };
};
const retirementFailure = async function retirementFailure(
  db: HistoryDatabase,
  directory: string,
  receipt: Receipt | null,
  signal: AbortSignal,
  error: unknown,
): Promise<RetirementResult> {
  pending(db, true);
  if (
    receipt &&
    error instanceof Error &&
    [
      "Legacy retirement source changed",
      "Legacy retirement source incomplete",
      "Legacy retirement control changed",
    ].includes(error.message)
  ) {
    receipt.phase = "blocked";
    receipt.reason = error.message.endsWith("incomplete") ? "source-incomplete" : "source-changed";
    if (error.message.includes("control")) {
      receipt.reason = "control-changed";
    }
    await save(directory, receipt, signal).catch(() => null);
    return { failed: true, status: publicStatus(receipt) };
  }
  return { failed: true, status: { phase: "blocked", reason: "work-incomplete" } };
};
/** Consented legacy retirement and automatic expiry of its fenced, immutable outputs only. */
export const maintainLegacy = async function maintainLegacy(
  db: HistoryDatabase,
  directory: string,
  now: number,
  options: LegacyOptions,
  action?: LegacyAction,
  confirmation?: LegacyConfirmation,
): Promise<RetirementResult> {
  let release: (() => Promise<void>) | undefined;
  let receipt: Receipt | null = null;
  options.signal.throwIfAborted();
  try {
    release = await lock(directory);
    receipt = receiptSchema.nullable().parse(await json(join(directory, RECEIPT)));
    const control = await readControlRecord(directory);
    if (!control) {
      throw new Error("Legacy retirement unavailable");
    }
    if (action === "prepare-legacy") {
      if (control.enabled) {
        pending(db, true);
        return { failed: true, status: { phase: "required", reason: "control-changed" } };
      }
      // Snapshot safe fixed files before publishing the fence; no path or activity guesses.
      const initial = await begin(db, directory, now, randomUUID(), "operator", receipt);
      const fenced = await publishControl(directory, false, options.signal);
      initial.revision = fenced.revision;
      receipt = initial;
      pending(db, true);
      await save(directory, receipt, options.signal);
    }
    if (!receipt) {
      const legacy =
        (await manifest(join(directory, "events-v1.jsonl"))) ||
        (await manifest(join(directory, "confirmations-v1.jsonl")));
      pending(db, !!legacy);
      return {
        failed: action === "retire-legacy",
        status: legacy ? { phase: "required", reason: "confirmation-required" } : undefined,
      };
    }
    const status = await validateRetirement(
      db,
      directory,
      receipt,
      control,
      now,
      options.signal,
      action,
      confirmation,
    );
    if (status) {
      return status;
    }
    const day = new Date(now).toISOString().slice(0, 10);
    if (receipt.phase === "complete" && day > receipt.day) {
      if (control.protocol !== 2) {
        throw new Error("Legacy retirement unavailable");
      }
      receipt = await begin(db, directory, now, control.revision, "maintenance");
      await save(directory, receipt, options.signal);
    }
    return await advanceRetirement(db, directory, receipt, day, now, options);
  } catch (error) {
    return await retirementFailure(db, directory, receipt, options.signal, error);
  } finally {
    await release?.();
  }
};
