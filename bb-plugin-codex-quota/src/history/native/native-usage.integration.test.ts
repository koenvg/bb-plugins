import {
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  writeFile,
  appendFile,
  rename,
  symlink,
  rm,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { renameSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostHistory } from "../history-host.js";
import type { HostHistory } from "../history-host.js";
import { loadHistoryStorage, openHistoryDatabase } from "../storage/history-storage.js";
import { projectCompactRecord } from "../storage/history-projection.js";
import { maintainHistory } from "../storage/history-retention.js";
import { parseCompact } from "../collection/usage-record.js";
import { usageDigest, usageEvidence } from "../collection/usage-evidence.js";
import type { IdentityBatch } from "../identity/identity-contract.js";
import type { HistoryReadContext } from "../history-maintenance.js";
import type { CalendarQuery } from "../calendar/calendar-contract.js";
import { createHash } from "node:crypto";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
const histories: HostHistory[] = [];
afterEach(async () => {
  for (const history of histories.splice(0)) {
    history.dispose();
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
const now = Date.parse("2026-10-01T12:00:00Z");
const query: CalendarQuery = {
  group: "workspace",
  scope: { kind: "host" },
  startDate: "2026-09-01",
  timezone: "UTC",
};
const header = (id = "native-A", extra = {}) => ({
  payload: { cwd: "/fixture", id, session_id: "root-S", ...extra },
  type: "session_meta",
});
const turn = (id = "t1", tier?: unknown) => ({
  payload: {
    model: "synthetic",
    turn_id: id,
    ...(tier === undefined ? {} : { service_tier: tier }),
  },
  type: "turn_context",
});
const usage = (id = "one", total = 120, extra = {}) => ({
  payload: {
    response_id: `resp_${id}`,
    session_id: "root-S",
    thread_id: "native-A",
    turn_id: "t1",
    usage: {
      cache_write_input_tokens: 0,
      cached_input_tokens: 40,
      input_tokens: total - 20,
      output_tokens: 20,
      reasoning_output_tokens: 5,
      total_tokens: total,
    },
    ...extra,
  },
  timestamp: "2026-09-15T12:00:00Z",
  type: "token_usage_record",
});
const snapshot = {
  payload: {
    info: { last_token_usage: { total_tokens: 120 }, total_token_usage: { total_tokens: 240 } },
    type: "token_count",
  },
  type: "event_msg",
};
const text = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const pi = function pi(n = 1, total = 20) {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: n === 2 ? 0.03 : null,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: total,
    model: "synthetic",
    occurredAt: "2026-09-15T12:00:00.000Z",
    outputTokens: 0,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 0,
    sessionId: "pi-A",
    totalTokens: total,
    version: 1,
    workspace: "/fixture",
  };
};
const fixture = async function fixture(
  rows: unknown[],
  options: {
    lines?: number;
    read?: () => void;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-usage-")));
  roots.push(root);
  const home = join(root, "codex");
  const dataDir = join(root, "data");
  const sessions = join(home, "sessions");
  await mkdir(sessions, { recursive: true });
  await mkdir(dataDir);
  await mkdir(join(home, "archived_sessions"));
  const file = join(sessions, "rollout.jsonl");
  await writeFile(file, text(rows));
  const context: HistoryReadContext & {
    identities: IdentityBatch;
  } = {
    dataDir,
    identities: { generation: 1, hostId: "host_fixture", offset: 0, rows: [], total: 0 },
    signal: new AbortController().signal,
  };
  const make = () => {
    const h = createHostHistory({
      codexHome: () => home,
      nativeLines: options.lines,
      nativeRead: options.read,
      now: () => now,
    });
    histories.push(h);
    return h;
  };
  const history = make();
  const path = join(dataDir, "history", "usage-v1.sqlite");
  const prepare = async function prepare(h = history) {
    const preparePage = requireFixtureValue(h.prepare);
    const finish = async function finish(
      remaining: number,
    ): Promise<Extract<Awaited<ReturnType<typeof preparePage>>, { state: "available" }>> {
      if (remaining === 0) {
        throw new Error("Fixture did not settle");
      }
      const result = await preparePage(context);
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      return !result.ingestionPending && !result.attribution.backlog
        ? result
        : finish(remaining - 1);
    };
    return await finish(500);
  };
  const prepareUntilRead = async function prepareUntilRead(readContext = context) {
    const preparePage = requireFixtureValue(history.prepare);
    const next = async function next(
      remaining: number,
    ): Promise<Awaited<ReturnType<typeof preparePage>>> {
      if (remaining === 0) {
        throw new Error("Fixture did not reach the native read");
      }
      const result = await preparePage(readContext);
      return result.state === "available" && result.ingestionPending ? next(remaining - 1) : result;
    };
    return await next(500);
  };
  const report = async function report(q = query, h = history) {
    const result = await h.report(q, context);
    if (result.state === "unavailable") {
      throw new Error(result.reason);
    }
    return result;
  };
  return {
    context,
    dataDir,
    file,
    history,
    home,
    make,
    path,
    prepare,
    prepareUntilRead,
    report,
    root,
    sessions,
  };
};
it("feeds public prepare/report with mixed legacy Pi and native usage, preserving prices and subset classes", async () => {
  const small = usage("unknown", 10);
  small.payload.usage = {
    cache_write_input_tokens: 0,
    cached_input_tokens: 0,
    input_tokens: 10,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 10,
  };
  const f = await fixture([
    header(),
    turn("t1", "default"),
    usage("normal"),
    snapshot,
    turn("t1", "fast"),
    usage("fast"),
    snapshot,
    turn("t1", "ultrafast"),
    usage("ultra"),
    turn("t1", "future"),
    small,
  ]);
  await f.prepare();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.transaction(() => {
    projectCompactRecord(db, requireFixtureValue(parseCompact(JSON.stringify(pi()), false)));
    projectCompactRecord(
      db,
      requireFixtureValue(
        parseCompact(
          JSON.stringify({
            metadata: { responseId: "resp_pi-fast", serviceTier: "priority" },
            usage: pi(2, 60),
            version: 2,
          }),
          false,
        ),
      ),
    );
  });
  db.close();
  await f.prepare();
  const view = await f.report();
  expect(view.summary).toMatchObject({
    money: { capturedCost: 0.03, pricedRecords: 1, records: 6 },
    totalTokens: 450,
  });
  expect(view.days[14].classes).toEqual({
    cacheRead: 120,
    cacheWrite: 0,
    input: 270,
    output: 60,
    reasoning: 15,
    state: "available",
  });
  const before = await readFile(f.path);
  const source = await readFile(f.file);
  const names = await readdir(join(f.dataDir, "history"));
  await f.report();
  await f.report({ ...query, scope: { kind: "workspace", workspace: "/fixture" } });
  expect(await readFile(f.path)).toEqual(before);
  expect(await readFile(f.file)).toEqual(source);
  expect(await readdir(join(f.dataDir, "history"))).toEqual(names);
  expect(names).not.toContain("collector-control-v1.json");
  const checked = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(
    checked.prepare("SELECT observed_events,unconfirmed_events FROM history_counters").get(),
  ).toEqual({ observed_events: 2, unconfirmed_events: 2 });
  expect(
    checked.prepare("SELECT count(*) AS n FROM usage_compact WHERE captured_cost IS NULL").get(),
  ).toEqual({ n: 5 });
  checked.close();
});
it("preserves historical metadata and native proof bytes while stripping legacy resumed context tier", async () => {
  const f = await fixture([header(), turn(), usage("proof")]);
  await f.prepare();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 });
  const row = db.prepare("SELECT * FROM usage_metadata").get() as {
    event_id: string;
  };
  expect(row).toMatchObject({
    classes_available: 1,
    origin: "",
    source: "codex-native",
    speed: "",
    speed_conflict: 0,
  });
  const owner = db.prepare("SELECT * FROM usage_response_owners").get() as {
    native_evidence: string;
  };
  const expected =
    `{"eventId":"${row.event_id}","occurredAt":"2026-09-15T12:00:00.000Z",` +
    '"workspace":"/fixture","model":"synthetic","totalTokens":120,"capturedCost":null,' +
    '"classes":{"input":60,"cacheRead":40,"cacheWrite":0,"output":20,"reasoning":5},' +
    '"source":{"kind":"codex-native","responseId":"resp_proof","providerThreadId":"native-A"}}';
  expect(owner.native_evidence).toBe(createHash("sha256").update(expected).digest("hex"));
  expect(db.prepare("SELECT payload FROM usage_events WHERE event_id=?").get(row.event_id)).toEqual(
    {
      payload:
        `{"version":1,"eventId":"${row.event_id}","provenance":"imported",` +
        '"occurredAt":"2026-09-15T12:00:00.000Z","sessionId":"codex-native:native-A",' +
        '"workspace":"/fixture","providerSessionKey":null,"claimedThreadId":null,' +
        '"provider":"openai-codex","model":"synthetic","inputTokens":60,"outputTokens":20,' +
        '"reasoningTokens":5,"cacheReadTokens":40,"cacheWriteTokens":0,"totalTokens":120,' +
        '"capturedCost":null}',
    },
  );
  db.prepare("UPDATE usage_metadata SET speed='fast',origin='response',speed_conflict=1").run();
  const historic = db.prepare("SELECT * FROM usage_metadata").all();
  const source = db.prepare("SELECT context FROM native_sources").get() as {
    context: string;
  };
  db.prepare("UPDATE native_sources SET context=?").run(
    JSON.stringify({ ...JSON.parse(source.context), tier: "ultrafast" }),
  );
  db.close();
  await appendFile(f.file, text([usage("proof", 120, { service_tier: "future" })]));
  await f.prepare(f.make());
  const checked = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(checked.prepare("SELECT * FROM usage_metadata").all()).toEqual(historic);
  expect(checked.prepare("SELECT * FROM usage_response_owners").get()).toEqual(owner);
  const resumed = checked.prepare("SELECT context FROM native_sources").get() as {
    context: string;
  };
  expect(JSON.parse(resumed.context)).not.toHaveProperty("tier");
  checked.close();
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(120);
  const result2 = await f.report();
  expect(result2.days[14].coverage.uncertain).toBe(false);
});
it("installed-format usage keeps scalar totals; snapshots, identical counters, replay, archive move and reopen do not inflate it", async () => {
  const f = await fixture([header(), turn(), usage("a"), snapshot, usage("b"), snapshot, snapshot]);
  await f.prepare();
  const result = await f.report();
  expect(result.summary).toMatchObject({
    totalTokens: 240,
  });
  await appendFile(f.file, text([usage("a"), usage("b")]));
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(240);
  await rename(f.file, join(f.home, "archived_sessions", "moved.jsonl"));
  await f.prepare(f.make());
  const result3 = await f.report();
  expect(result3.summary.totalTokens).toBe(240);
});
it("child-before-parent replay rejects inherited identities and conflicting headers without replacing ownership or dates", async () => {
  const child = usage("child", 120, { thread_id: "child" });
  const f = await fixture([header("child"), header(), usage("parent"), turn(), child]);
  await f.prepare();
  await writeFile(join(f.sessions, "parent.jsonl"), text([header(), turn(), usage("parent")]));
  await f.prepare();
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(240);
  const result2 = await f.report();
  expect(result2.days[14].coverage.state).toBe("incomplete");
});
it.each([
  { expectedCost: 0.000162, model: "gpt-6.1-terra" },
  { expectedCost: 0.001296, model: "gpt-6.2-astra" },
  { expectedCost: 0.000324, model: "gpt-6.2-sol" },
  { expectedCost: 0.001296, model: "gpt-6.3-astra" },
])("estimates USD costs for native $model usage", async ({ expectedCost, model }) => {
  const context = turn();
  context.payload.model = model;
  const f = await fixture([header(), context, usage()]);
  await f.prepare();
  const view = await f.report();
  expect(view.summary.totalTokens).toBe(120);
  expect(view.days[14].models).toEqual({
    named: [{ model, totalTokens: 120 }],
    otherTokens: 0,
  });
  expect(view.days[14].money).toEqual({
    capturedCost: expect.closeTo(expectedCost, 12),
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  });
  expect(view.days[14].modelCosts?.named).toEqual([
    {
      model,
      money: {
        capturedCost: expect.closeTo(expectedCost, 12),
        pricedRecords: 1,
        reason: "ok",
        records: 1,
        state: "available",
      },
    },
  ]);
});
it("leaves unknown native Codex models unpriced", async () => {
  const context = turn();
  context.payload.model = "codex-auto-review";
  const f = await fixture([header(), context, usage()]);
  await f.prepare();
  const view = await f.report();
  expect(view.summary.totalTokens).toBe(120);
  expect(view.days[14].money).toEqual({
    capturedCost: null,
    pricedEntities: 0,
    pricedRecords: 0,
    reason: "missing-prices",
    records: 1,
    state: "unavailable",
  });
});
it("ignores obsolete legacy tier fields and attributes models only to matching turns", async () => {
  const f = await fixture([
    header(),
    turn("t1", "ultrafast"),
    usage("null", 120, { service_tier: null }),
    usage("unknown", 120, { service_tier: "future" }),
    usage("wrong-turn", 120, { turn_id: "other" }),
    usage("priority", 120, { service_tier: "priority" }),
  ]);
  await f.prepare();
  const view = await f.report();
  expect(view.summary.totalTokens).toBe(480);
  expect(view.days[14].models).toEqual({
    named: [{ model: "synthetic", totalTokens: 360 }],
    otherTokens: 0,
  });
  expect(JSON.stringify(view)).not.toMatch(/speedTokens|serviceTier/u);
});
it("separates obsolete legacy tier disagreement from token ownership, and quarantines contradictory native counts", async () => {
  const f = await fixture([
    header(),
    turn(),
    usage("conflict", 120, { service_tier: "fast" }),
    usage("conflict", 120, { service_tier: "ultrafast" }),
  ]);
  await f.prepare();
  const result = await f.report();
  expect(result.summary).toMatchObject({
    totalTokens: 120,
  });
  await appendFile(f.file, text([usage("conflict", 121, { service_tier: "fast" })]));
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(0);
});
for (const order of ["pi-first", "native-first"]) {
  it(`exact legacy response aliases count once in ${order} order and keep Pi price`, async () => {
    const f = await fixture(
      order === "pi-first" ? [header(), turn()] : [header(), turn(), usage("alias")],
    );
    await f.prepare();
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    db.transaction(() =>
      projectCompactRecord(
        db,
        requireFixtureValue(
          parseCompact(
            JSON.stringify({
              metadata: { responseId: "resp_alias", serviceTier: "fast" },
              usage: pi(2, 120),
              version: 2,
            }),
            false,
          ),
        ),
      ),
    );
    db.close();
    if (order === "pi-first") {
      await appendFile(f.file, text([usage("alias")]));
    }
    await f.prepare();
    const result = await f.report();
    expect(result.summary).toMatchObject({
      money: { capturedCost: 0.03, pricedRecords: 1, records: 1 },
      totalTokens: 120,
    });
    await appendFile(f.file, text([usage("alias", 121)]));
    await f.prepare();
    const result2 = await f.report();
    expect(result2.summary.totalTokens).toBe(120);
  });
}
it("retains supported totals but leaves nonzero cache-write classes and native prices unavailable", async () => {
  const context = turn();
  context.payload.model = "gpt-6.3-astra";
  const row = usage();
  row.payload.usage.cache_write_input_tokens = 5;
  const f = await fixture([header(), context, row]);
  await f.prepare();
  const view = await f.report();
  expect(view.summary.totalTokens).toBe(120);
  expect(view.days[14].classes).toEqual({ state: "unavailable" });
  expect(view.summary.money.capturedCost).toBeNull();
});
for (const order of ["pi-first", "native-first"]) {
  it(`priced native Codex alias keeps Pi captured price in ${order} order`, async () => {
    const context = turn();
    context.payload.model = "gpt-6.3-astra";
    const f = await fixture(
      order === "pi-first" ? [header(), context] : [header(), context, usage("priced-alias")],
    );
    await f.prepare();
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    db.transaction(() =>
      projectCompactRecord(
        db,
        requireFixtureValue(
          parseCompact(
            JSON.stringify({
              metadata: { responseId: "resp_priced-alias" },
              usage: { ...pi(2, 120), model: "gpt-6.3-astra" },
              version: 2,
            }),
            false,
          ),
        ),
      ),
    );
    db.close();
    if (order === "pi-first") {
      await appendFile(f.file, text([usage("priced-alias")]));
    }
    await f.prepare();
    const result = await f.report();
    expect(result.summary).toMatchObject({
      money: { capturedCost: 0.03, pricedRecords: 1, records: 1 },
      totalTokens: 120,
    });
  });
}
it("backfills legacy unpriced Codex rows without repricing existing costs, touching Pi rows, or quarantining re-read transcripts", async () => {
  const astraTurn = turn("t-astra");
  astraTurn.payload.model = "gpt-6.3-astra";
  const solTurn = turn("t-sol");
  solTurn.payload.model = "gpt-6.2-sol";
  const reviewTurn = turn("t-review");
  reviewTurn.payload.model = "codex-auto-review";
  const f = await fixture([
    header(),
    astraTurn,
    usage("bf-astra", 120, { turn_id: "t-astra" }),
    solTurn,
    usage("bf-sol", 120, { turn_id: "t-sol" }),
    reviewTurn,
    usage("bf-review", 120, { turn_id: "t-review" }),
  ]);
  await f.prepare();

  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  try {
    db.transaction(() =>
      projectCompactRecord(
        db,
        requireFixtureValue(
          parseCompact(JSON.stringify({ ...pi(1, 20), model: "gpt-6.3-astra" }), false),
        ),
      ),
    );
    const rows = db
      .prepare("SELECT event_id, payload FROM usage_events ORDER BY event_id")
      .all() as { event_id: string; payload: string }[];
    for (const row of rows) {
      const record = JSON.parse(row.payload) as Record<string, unknown>;
      if (record.sessionId === "codex-native:native-A" && record.model === "gpt-6.3-astra") {
        const legacyPayload = JSON.stringify({ ...record, capturedCost: null });
        db.prepare("UPDATE usage_events SET payload=? WHERE event_id=?").run(
          legacyPayload,
          row.event_id,
        );
        db.prepare(
          "UPDATE usage_compact SET captured_cost=NULL, digest=?, evidence=? WHERE event_id=?",
        ).run(usageDigest(legacyPayload), usageEvidence(legacyPayload), row.event_id);
      }
      if (record.sessionId === "codex-native:native-A" && record.model === "gpt-6.2-sol") {
        const customPayload = JSON.stringify({ ...record, capturedCost: 0.123 });
        db.prepare("UPDATE usage_events SET payload=? WHERE event_id=?").run(
          customPayload,
          row.event_id,
        );
        db.prepare(
          "UPDATE usage_compact SET captured_cost=0.123, digest=?, evidence=? WHERE event_id=?",
        ).run(usageDigest(customPayload), usageEvidence(customPayload), row.event_id);
      }
    }
  } finally {
    db.close();
  }

  const backfilled = f.make();
  await f.prepare(backfilled);
  const report = await f.report(query, backfilled);
  expect(report.summary.money).toEqual({
    capturedCost: expect.closeTo(0.124296, 12),
    pricedEntities: 1,
    pricedRecords: 2,
    reason: "missing-prices",
    records: 4,
    state: "partial",
  });

  const inspected = requireFixtureValue(await openHistoryDatabase(f.path));
  try {
    const byModel = inspected
      .prepare(
        `SELECT json_extract(e.payload,'$.model') AS model, m.source, c.captured_cost AS cost,
                json_extract(e.payload,'$.capturedCost') AS payloadCost, c.accepted
         FROM usage_compact c
         JOIN usage_events e ON e.event_id = c.event_id
         JOIN usage_metadata m ON m.event_id = c.event_id
         ORDER BY m.source, model`,
      )
      .all();
    expect(byModel).toEqual([
      {
        accepted: 1,
        cost: null,
        model: "codex-auto-review",
        payloadCost: null,
        source: "codex-native",
      },
      {
        accepted: 1,
        cost: 0.123,
        model: "gpt-6.2-sol",
        payloadCost: 0.123,
        source: "codex-native",
      },
      {
        accepted: 1,
        cost: 0.001296,
        model: "gpt-6.3-astra",
        payloadCost: 0.001296,
        source: "codex-native",
      },
      {
        accepted: 1,
        cost: null,
        model: "gpt-6.3-astra",
        payloadCost: null,
        source: "pi",
      },
    ]);
    inspected
      .prepare("UPDATE native_sources SET offset=0,identity='',context='{}' WHERE name=?")
      .run("sessions/rollout.jsonl");
  } finally {
    inspected.close();
  }

  const reread = f.make();
  await f.prepare(reread);
  const afterReread = await f.report(query, reread);
  expect(afterReread.summary.money).toEqual({
    capturedCost: expect.closeTo(0.124296, 12),
    pricedEntities: 1,
    pricedRecords: 2,
    reason: "missing-prices",
    records: 4,
    state: "partial",
  });
  const verified = requireFixtureValue(await openHistoryDatabase(f.path, true));
  try {
    expect(
      verified
        .prepare("SELECT count(*) AS n FROM usage_response_owners WHERE native_conflicted=1")
        .get(),
    ).toEqual({ n: 0 });
  } finally {
    verified.close();
  }
});
it("does not acknowledge partial lines, skips stalled partial reads until growth, handles replacement/truncation, and never saves raw messages", async () => {
  let reads = 0;
  const f = await fixture(
    [header(), turn(), { payload: { text: "synthetic-private-sentinel" }, type: "response_item" }],
    {
      read: () => {
        reads += 1;
      },
    },
  );
  await f.prepare();
  const full = JSON.stringify(usage("partial"));
  await appendFile(f.file, full.slice(0, 80));
  const settled = await requireFixtureValue(f.history.prepare)(f.context);
  expect(settled).toMatchObject({ ingestionPending: false, state: "available" });
  const readsAfterPartial = reads;
  await f.prepare();
  expect(reads).toBe(readsAfterPartial);
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(0);
  await appendFile(f.file, `${full.slice(80)}\n`);
  await f.prepare();
  expect(reads).toBeGreaterThan(readsAfterPartial);
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(120);
  await writeFile(f.file, text([header(), turn(), usage("partial"), usage("new")]));
  await f.prepare();
  const result3 = await f.report();
  expect(result3.summary.totalTokens).toBe(240);
  const bytes = await readFile(f.path);
  expect(bytes.includes(Buffer.from("synthetic-private-sentinel"))).toBe(false);
});
it("rolls back unacknowledged admission on cancellation and reopens without replay inflation", async () => {
  const controller = new AbortController();
  let cancel = true;
  const f = await fixture([header(), turn(), usage()], {
    read: () => {
      if (cancel) {
        controller.abort();
      }
    },
  });
  expect(await f.prepareUntilRead({ ...f.context, signal: controller.signal })).toEqual({
    reason: "selection-changed",
    state: "unavailable",
  });
  cancel = false;
  await f.prepare(f.make());
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(120);
});
it("rejects symlink escapes and oversized lines, skips stalled files until changed, and keeps incomplete coverage", async () => {
  let reads = 0;
  const f = await fixture([header(), turn(), usage()], {
    read: () => {
      reads += 1;
    },
  });
  await writeFile(join(f.root, "outside.jsonl"), text([header(), turn(), usage("outside")]));
  await symlink(join(f.root, "outside.jsonl"), join(f.sessions, "escape.jsonl"));
  const oversizeFile = join(f.sessions, "oversize.jsonl");
  await writeFile(oversizeFile, `${text([header(), turn()]) + "x".repeat(1024 * 1024 + 1)}\n`);
  const first = await requireFixtureValue(f.history.prepare)(f.context);
  expect(first).toMatchObject({ ingestionPending: true, state: "available" });
  const settled = await f.prepare();
  expect(settled).toMatchObject({ ingestionPending: false, state: "available" });
  const readsAfterSettle = reads;
  await f.prepare();
  await f.prepare(f.make());
  expect(reads).toBe(readsAfterSettle);
  const view = await f.report();
  expect(view.summary.totalTokens).toBe(120);
  expect(view.days[14].coverage).toMatchObject({
    backlog: false,
    state: "incomplete",
    uncertain: true,
  });

  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  try {
    db.prepare(
      "UPDATE native_sources SET context=json_remove(context,'$.oversizedLine','$.awaitingGrowth','$.stalled') WHERE name='sessions/oversize.jsonl'",
    ).run();
  } finally {
    db.close();
  }
  await f.prepare(f.make());
  const readsAfterLegacyStamp = reads;
  expect(readsAfterLegacyStamp).toBe(readsAfterSettle + 1);
  await f.prepare(f.make());
  expect(reads).toBe(readsAfterLegacyStamp);

  await writeFile(oversizeFile, text([header(), turn(), usage("recovered", 120)]));
  await f.prepare();
  expect(reads).toBeGreaterThan(readsAfterLegacyStamp);
  const recovered = await f.report();
  expect(recovered.summary.totalTokens).toBe(240);
  expect(recovered.days[14].coverage.state).toBe("incomplete");
});
it("bounds discovery and resumes it before ingesting usage from a deferred directory", async () => {
  const f = await fixture([header(), turn(), usage("base")]);
  const deferred = join(f.sessions, "deferred");
  await mkdir(deferred);
  await writeFile(
    join(deferred, "rollout.jsonl"),
    text([header(), turn(), ...Array.from({ length: 135 }, (_, i) => usage(`deferred${i}`))]),
  );
  await Promise.all(
    Array.from({ length: 135 }, (_, i) => writeFile(join(f.sessions, `${i}.txt`), "")),
  );

  const first = await requireFixtureValue(f.history.prepare)(f.context);
  expect(first).toMatchObject({ ingestionPending: true, state: "available" });
  const result = await f.report();
  expect(result.summary.totalTokens).toBeLessThanOrEqual(120);
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(136 * 120);
});
it("bounds lines, revisits pending files, and gives native identity only to the matching provider and host", async () => {
  const f = await fixture([header(), turn(), usage("base")], { lines: 12 });
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      writeFile(join(f.sessions, `${i}.jsonl`), text([header(), turn(), usage(`file${i}`)])),
    ),
  );
  const first = await requireFixtureValue(f.history.prepare)(f.context);
  expect(first).toMatchObject({ ingestionPending: true, state: "available" });
  const result = await f.report();
  expect(result.summary.totalTokens).toBeLessThanOrEqual(480);
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(5 * 120);
  f.context.identities = {
    generation: 2,
    hostId: "host_fixture",
    offset: 0,
    rows: [
      {
        provider: "codex-native",
        providerIdentity: "native-A",
        state: "available",
        threadId: "thr_native",
        title: "Native fixture",
      },
      { providerIdentity: "native-A", state: "available", threadId: "thr_pi", title: "Pi fixture" },
    ],
    total: 2,
  } as typeof f.context.identities;
  await f.prepare();
  const native = await f.report({
    ...query,
    group: "thread",
    scope: { kind: "thread", threadId: "thr_native" },
  });
  const piReport = await f.report({
    ...query,
    group: "thread",
    scope: { kind: "thread", threadId: "thr_pi" },
  });
  expect(native.summary.totalTokens).toBe(600);
  expect(piReport.summary.totalTokens).toBe(0);
});
it("supports schema-4 read-only scalar projection and transactional writer migration", async () => {
  const f = await fixture([header(), turn()]);
  await f.prepare();
  let db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.transaction(() =>
    projectCompactRecord(db, requireFixtureValue(parseCompact(JSON.stringify(pi()), false))),
  );
  db.exec(
    "DROP TABLE usage_metadata;DROP TABLE usage_response_owners;DROP TABLE native_sources;DROP TABLE native_discovery;PRAGMA user_version=4",
  );
  db.close();
  const before = await readFile(f.path);
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(20);
  expect(await readFile(f.path)).toEqual(before);
  await f.prepare();
  db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 });
  db.close();
});
it("compact usage survives detail expiry, physical expiry removes numbers, and expired rescans cannot restore them", async () => {
  const f = await fixture([header(), turn(), usage("retained", 120)]);
  await f.prepare();
  let db = requireFixtureValue(await openHistoryDatabase(f.path));
  maintainHistory(db, Date.parse("2026-11-10T12:00:00Z"));
  db.close();
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(120);
  const result2 = await f.report();
  expect(result2.days[14].classes.state).toBe("unavailable");
  db = requireFixtureValue(await openHistoryDatabase(f.path));
  maintainHistory(db, Date.parse("2027-02-01T12:00:00Z"));
  expect(db.prepare("SELECT count(*) AS n FROM usage_metadata").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toEqual({ n: 0 });
  const replayOwners = db.prepare("SELECT * FROM usage_response_owners").all();
  expect(replayOwners).toHaveLength(1);
  db.close();
  await writeFile(join(f.home, "archived_sessions", "copied.jsonl"), await readFile(f.file));
  await writeFile(f.file, text([header(), turn(), usage("retained")]));
  await f.prepare(f.make());
  expect(await f.history.report(query, f.context)).toMatchObject({
    reason: "range-unavailable",
    state: "unavailable",
  });
  db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) AS n FROM usage_metadata").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT * FROM usage_response_owners").all()).toEqual(replayOwners);
  db.close();
});
it("drains existing Pi logs and settles when an oversized native file stalls with incomplete coverage", async () => {
  let reads = 0;
  const f = await fixture([header(), turn(), usage()], {
    read: () => {
      reads += 1;
    },
  });
  await f.prepare();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.prepare("INSERT INTO collector_meta VALUES (1,?)").run(new Date(now).toISOString());
  db.close();
  await writeFile(
    join(f.dataDir, "history", "collector-control-v1.json"),
    JSON.stringify({
      enabled: false,
      protocol: 2,
      revision: "00000000-0000-4000-8000-000000000099",
    }),
  );
  await writeFile(join(f.dataDir, "history", "events-v1-2026-10-01.jsonl"), text([pi()]));
  await writeFile(join(f.sessions, "oversize.jsonl"), `${"x".repeat(1024 * 1024 + 1)}\n`);
  const settled = await requireFixtureValue(f.history.prepare)(f.context);
  expect(settled).toMatchObject({ ingestionPending: false, state: "available" });
  const readsAfterOversize = reads;
  await f.prepare();
  expect(reads).toBe(readsAfterOversize);
  const result = await f.report();
  expect(result.summary).toMatchObject({
    totalTokens: 140,
  });
  expect(result.days[14].coverage).toMatchObject({
    backlog: false,
    state: "incomplete",
    uncertain: true,
  });
});
it("rejects a symlinked native root without admitting outside records", async () => {
  const f = await fixture([header(), turn(), usage()]);
  const outside = join(f.root, "outside-sessions");
  await rename(f.sessions, outside);
  await symlink(outside, f.sessions);
  expect(await requireFixtureValue(f.history.prepare)(f.context)).toMatchObject({
    state: "available",
  });
  const report = await f.report();
  expect(report.summary.totalTokens).toBe(0);
  expect(report.days[14].coverage.state).toBe("incomplete");
});
it("does not acknowledge or admit a source replaced after its descriptor opens", async () => {
  let replace = true;
  const f = await fixture([header(), turn(), usage()], {
    read: () => {
      if (!replace) {
        return;
      }
      replace = false;
      renameSync(f.file, join(f.root, "original.jsonl"));
      writeFileSync(f.file, text([header(), turn(), usage("replacement")]));
    },
  });
  expect(await f.prepareUntilRead()).toEqual({
    reason: "storage-unavailable",
    state: "unavailable",
  });
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(0);
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(120);
});
it("rolls back schema-4 migration, facts and controls when version publication fails", async () => {
  const f = await fixture([header(), turn()]);
  await f.prepare();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.transaction(() =>
    projectCompactRecord(db, requireFixtureValue(parseCompact(JSON.stringify(pi()), false))),
  );
  db.exec(
    "DROP TABLE usage_metadata;DROP TABLE usage_response_owners;DROP TABLE native_sources;DROP TABLE native_discovery;PRAGMA user_version=4",
  );
  db.close();
  const before = await readFile(f.path);
  const real = requireFixtureValue(await loadHistoryStorage());
  const failing = createHostHistory({
    codexHome: () => f.home,
    now: () => now,
    storage: () =>
      Promise.resolve((path, readonly) => {
        const opened = real(path, readonly);
        return {
          ...opened,
          exec(sql) {
            if (/PRAGMA user_version = 5/u.test(sql)) {
              throw new Error("synthetic-publication-failure");
            }
            opened.exec(sql);
          },
        };
      }),
  });
  histories.push(failing);
  expect(await requireFixtureValue(failing.prepare)(f.context)).toEqual({
    reason: "storage-unavailable",
    state: "unavailable",
  });
  expect(await readFile(f.path)).toEqual(before);
  const result = await f.report();
  expect(result.summary.totalTokens).toBe(20);
  expect(await readdir(join(f.dataDir, "history"))).toEqual(["usage-v1.sqlite"]);
});
it("drains the 80-token Pi backlog when native descriptor replacement fails and keeps manual retry replay-safe", async () => {
  let replace = false;
  const f = await fixture([header(), turn(), usage()], {
    read: () => {
      if (!replace) {
        return;
      }
      replace = false;
      renameSync(f.file, join(f.root, "original.jsonl"));
      writeFileSync(f.file, text([header(), turn(), usage("replacement")]));
    },
  });
  await f.prepare();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.prepare("INSERT INTO collector_meta VALUES (1,?)").run(new Date(now).toISOString());
  db.close();
  await writeFile(
    join(f.dataDir, "history", "collector-control-v1.json"),
    JSON.stringify({
      enabled: false,
      protocol: 2,
      revision: "00000000-0000-4000-8000-000000000099",
    }),
  );
  await writeFile(join(f.dataDir, "history", "events-v1-2026-10-01.jsonl"), text([pi(3, 80)]));
  await appendFile(f.file, text([usage("unacknowledged")]));
  replace = true;
  expect(await f.prepareUntilRead()).toEqual({
    reason: "storage-unavailable",
    state: "unavailable",
  });
  const result = await f.report();
  expect(result.summary).toMatchObject({
    totalTokens: 200,
  });
  await f.prepare();
  const result2 = await f.report();
  expect(result2.summary.totalTokens).toBe(320);
  await f.prepare(f.make());
  const result3 = await f.report();
  expect(result3.summary.totalTokens).toBe(320);
});
for (const field of ["id", "cwd"]) {
  it.each([0, 10, 31, 127])(
    `rejects native owning ${field} with control code %s while retaining valid usage`,
    async (code) => {
      const f = await fixture([header(), turn(), usage()]);
      const invalid =
        field === "id"
          ? `native-${String.fromCodePoint(code)}-bad`
          : `/fixture/${String.fromCodePoint(code)}bad`;
      await writeFile(
        join(f.sessions, "invalid-owner.jsonl"),
        text([
          header("invalid-A", { [field]: invalid }),
          turn(),
          usage("invalid", 120, { thread_id: field === "id" ? invalid : "invalid-A" }),
        ]),
      );
      await f.prepare();
      const report = await f.report();
      expect(report.summary).toMatchObject({
        totalTokens: 120,
      });
      expect(report.days[14].coverage.state).toBe("incomplete");
    },
  );
}
