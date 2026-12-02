import { mkdtemp, rm, mkdir, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import {
  initializeHistory,
  projectCompactRecord,
  collectionView,
} from "../storage/history-projection.js";
import { parseCompact } from "../collection/usage-record.js";
import {
  acceptIdentityBatch,
  initializeIdentityStorage,
  reconcileIdentity,
  identityView,
  recordConfirmedRelationship,
  verifyWorkspaceAlias,
} from "./identity-storage.js";
import type { IdentityBatch } from "./identity-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const fixtures: { root: string; db: HistoryDatabase }[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, { root, db }) => {
    await previous;
    db.close();
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp19-identity-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  fixtures.push({ db, root });
  initializeHistory(db, "2026-10-01T00:00:00.000Z");
  initializeIdentityStorage(db);
  return { db, root };
};
const signal = () => new AbortController().signal;
const captureId = function captureId(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
};
const capture = function capture(
  db: HistoryDatabase,
  n: number,
  extra: Record<string, unknown> = {},
) {
  const eventId = captureId(n);
  const payload = JSON.stringify(
    Object.fromEntries([
      ["version", 1],
      ["eventId", eventId],
      ["provenance", "observed"],
      ["occurredAt", "2026-10-01T00:00:00.000Z"],
      ["sessionId", "pi-id"],
      ["workspace", "/original"],
      ["providerSessionKey", "provider-a.jsonl"],
      ["claimedThreadId", null],
      ["provider", "openai-codex"],
      ["model", "gpt-5"],
      ["inputTokens", 1],
      ["outputTokens", 2],
      ["cacheReadTokens", 0],
      ["cacheWriteTokens", 0],
      ["reasoningTokens", 1],
      ["totalTokens", 3],
      ["capturedCost", 0.001],
      ...Object.entries(extra),
    ]),
  );
  const record = parseCompact(payload, false);
  if (record) {
    db.transaction(() => projectCompactRecord(db, record));
  }
  return { eventId, payload };
};
const batch = (
  generation = 1,
  rows: IdentityBatch["rows"] = [
    { providerIdentity: "provider-a", state: "available", threadId: "thr_a", title: "A" },
  ],
  hostId = "host_a",
): IdentityBatch => ({ generation, hostId, offset: 0, rows, total: rows.length });
it("keeps the digest of an already accepted identity batch stable", async () => {
  const { db } = await fixture();
  const input = batch(1, [
    {
      ownershipUnknown: false,
      provider: "pi",
      providerIdentity: "provider-a",
      state: "available",
      threadId: "thr_a",
      title: "A",
    },
  ]);
  acceptIdentityBatch(db, input);
  expect(
    db.prepare("SELECT digest FROM identity_batches WHERE generation=1 AND offset=0").get(),
  ).toEqual({ digest: "2dfd91df2126468a77e40579545b81539268bb147720ea3281acd0d18055b353" });
});
it("counts multiple identities exactly once and keeps shared-path records workspace-only", async () => {
  const { db } = await fixture();
  capture(db, 1);
  capture(db, 2, { providerSessionKey: "provider-b.jsonl" });
  capture(db, 3, { claimedThreadId: "thr_a", providerSessionKey: null });
  acceptIdentityBatch(
    db,
    batch(1, [
      ...batch().rows,
      { providerIdentity: "provider-b", state: "available", threadId: "thr_a", title: "A" },
      { providerIdentity: "provider-c", state: "available", threadId: "thr_b", title: "B" },
    ]),
  );
  reconcileIdentity(db, signal());
  expect(identityView(db)).toMatchObject({
    backlog: false,
    discovery: "complete",
    threads: [{ events: 2, threadId: "thr_a", totalTokens: 6 }],
  });
  expect(identityView(db).grades.slice(0, 2)).toMatchObject([
    { grade: "exact-thread", totalTokens: 6 },
    { grade: "workspace-only", totalTokens: 3 },
  ]);
  expect(collectionView(db, true, false).workspaces).toEqual([
    { events: 3, totalTokens: 9, workspace: "/original" },
  ]);
});
it("persists verified links across missing, archived, deleted metadata and workspace moves", async () => {
  const { db } = await fixture();
  const original = capture(db, 1);
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  for (const [generation, rows, label, state] of [
    [2, [], "Unavailable thread thr_a", "missing"],
    [
      3,
      [{ ...batch().rows[0], state: "archived", title: null }],
      "Archived thread thr_a",
      "archived",
    ],
    [4, [{ ...batch().rows[0], state: "deleted", title: null }], "Deleted thread thr_a", "deleted"],
  ] as const) {
    acceptIdentityBatch(db, batch(generation, [...rows] as IdentityBatch["rows"]));
    reconcileIdentity(db, signal());
    expect(identityView(db).threads[0]).toMatchObject({ label, state, totalTokens: 3 });
  }
  expect(
    db.prepare("SELECT workspace,payload FROM usage_events WHERE event_id=?").get(original.eventId),
  ).toMatchObject({ payload: original.payload, workspace: "/original" });
});
it("excludes conflicting evidence, untrusted claims and malformed captures", async () => {
  const { db } = await fixture();
  capture(db, 1);
  capture(db, 2, { claimedThreadId: "thr_b" });
  capture(db, 3, { claimedThreadId: "../bad" });
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  expect(identityView(db).threads[0]?.events).toBe(1);
  acceptIdentityBatch(db, batch(2, [{ ...batch().rows[0], threadId: "thr_b" }]));
  reconcileIdentity(db, signal());
  expect(identityView(db).threads).toEqual([]);
  expect(identityView(db).grades.find((r) => r.grade === "ambiguous")?.events).toBe(2);
  expect(collectionView(db, true, false).workspaces[0]?.events).toBe(2);
});
it("requires all contiguous batches, rejects host changes and keeps incomplete evidence non-exact", async () => {
  const { db } = await fixture();
  capture(db, 1);
  const part = { ...batch(), total: 2 };
  acceptIdentityBatch(db, part);
  reconcileIdentity(db, signal());
  expect(identityView(db).threads).toEqual([]);
  expect(identityView(db).discovery).toBe("partial");
  expect(() => acceptIdentityBatch(db, { ...batch(), offset: 2, total: 3 })).toThrow();
  acceptIdentityBatch(db, {
    ...batch(),
    offset: 1,
    rows: [{ ...batch().rows[0], providerIdentity: "provider-b" }],
    total: 2,
  });
  reconcileIdentity(db, signal());
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
  expect(() => acceptIdentityBatch(db, batch(2, [], "host_b"))).toThrow();
});
it("retains different hosts, paths and confirmed filesystem aliases without changing ownership", async () => {
  const a = await fixture();
  const b = await fixture();
  capture(a.db, 1, { providerSessionKey: null });
  capture(b.db, 1);
  acceptIdentityBatch(a.db, batch());
  acceptIdentityBatch(b.db, batch(1, [{ ...batch().rows[0], threadId: "thr_b" }], "host_b"));
  const actual = join(a.root, "workspace");
  const alias = join(a.root, "alias");
  await mkdir(actual);
  await symlink(actual, alias);
  capture(a.db, 2, { providerSessionKey: null, sessionId: "import-pi", workspace: alias });
  recordConfirmedRelationship(a.db, {
    providerIdentity: "provider-a",
    sessionId: "import-pi",
    workspace: actual,
  });
  expect(await verifyWorkspaceAlias(a.db, alias, actual, realpath)).toBe(true);
  expect(await verifyWorkspaceAlias(a.db, alias, `${actual}-prefix`, realpath)).toBe(false);
  reconcileIdentity(a.db, signal());
  reconcileIdentity(b.db, signal());
  expect(identityView(a.db).threads[0]?.threadId).toBe("thr_a");
  expect(identityView(b.db).threads[0]?.threadId).toBe("thr_b");
  expect(collectionView(a.db, true, false).workspaces.some((r) => r.workspace === alias)).toBe(
    true,
  );
});

it("keeps replay ownership and conflict exclusions and bounds unchanged reads", async () => {
  const { db } = await fixture();
  const first = capture(db, 9);
  for (const n of [9, 1]) {
    if (n === 1) {
      capture(db, n);
    }
    const confirmation = requireFixtureValue(
      parseCompact(
        JSON.stringify({ entryId: "entry", eventId: captureId(n), sessionId: "pi-id", version: 1 }),
        true,
      ),
    );
    db.transaction(() => projectCompactRecord(db, confirmation));
  }
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal(), 1);
  expect(identityView(db).backlog).toBe(true);
  reconcileIdentity(db, signal(), 1);
  reconcileIdentity(db, signal(), 1);
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
  capture(db, 2, { totalTokens: 4 });
  db.transaction(() =>
    projectCompactRecord(
      db,
      requireFixtureValue(
        parseCompact(
          JSON.stringify({
            entryId: "entry",
            eventId: captureId(2),
            sessionId: "pi-id",
            version: 1,
          }),
          true,
        ),
      ),
    ),
  );
  reconcileIdentity(db, signal());
  expect(identityView(db).threads).toEqual([]);
  expect(db.prepare("SELECT event_id FROM usage_entry_owners").get()).toMatchObject({
    event_id: first.eventId,
  });
  const queries: string[] = [];
  const spy = {
    ...db,
    prepare(sql: string) {
      queries.push(sql);
      return db.prepare(sql);
    },
  };
  reconcileIdentity(spy, signal());
  identityView(spy);
  expect(queries.some((q) => q.includes("usage_events"))).toBe(false);
  expect(queries.some((q) => q.includes("payload"))).toBe(false);
  const plan = JSON.stringify(
    db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM identity_usage WHERE revision<? ORDER BY revision,event_id LIMIT ?",
      )
      .all(1, 200),
  );
  expect(plan).toContain("identity_pending");
});
it("rolls back canceled reconciliation and quarantines overlapping evidence batches", async () => {
  const { db } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, batch());
  const controller = new AbortController();
  controller.abort();
  expect(() => reconcileIdentity(db, controller.signal)).toThrow();
  expect(identityView(db).threads).toEqual([]);
  expect(() =>
    acceptIdentityBatch(db, batch(1, [{ ...batch().rows[0], threadId: "thr_b" }])),
  ).toThrow();
});
it("does not hide a later conflicting import behind a candidate limit", async () => {
  const { db } = await fixture();
  capture(db, 1, { providerSessionKey: null });
  const rows: IdentityBatch["rows"] = [];
  for (let n = 0; n < 5; n += 1) {
    recordConfirmedRelationship(db, {
      providerIdentity: `p${n}`,
      sessionId: "pi-id",
      workspace: "/original",
    });
    rows.push({
      providerIdentity: `p${n}`,
      state: "available",
      threadId: n === 4 ? "thr_b" : "thr_a",
      title: null,
    });
  }
  acceptIdentityBatch(db, batch(1, rows));
  reconcileIdentity(db, signal());
  expect(identityView(db).threads).toEqual([]);
  expect(identityView(db).grades.find((r) => r.grade === "ambiguous")?.events).toBe(1);
});
it("keeps durable evidence and scalar identity after the detail payload is removed", async () => {
  const { db, root } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  db.prepare("DELETE FROM usage_events").run();
  const reopened = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  try {
    reconcileIdentity(reopened, signal());
    expect(identityView(reopened).threads[0]?.totalTokens).toBe(3);
    expect(
      reopened.prepare("SELECT occurred_at,workspace FROM identity_usage").get(),
    ).toMatchObject({ occurred_at: "2026-10-01T00:00:00.000Z", workspace: "/original" });
  } finally {
    reopened.close();
  }
});
it("freezes generation totals and rejects contradictory late additions", async () => {
  const { db } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  expect(() => acceptIdentityBatch(db, { ...batch(), offset: 1, total: 2 })).toThrow();
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
});
it("does not restart 1000 usage rows for unchanged or title-only catalog generations", async () => {
  const { db } = await fixture();
  db.transaction(() => {
    for (let n = 1; n <= 1000; n += 1) {
      const record = requireFixtureValue(
        parseCompact(
          JSON.stringify({
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            capturedCost: null,
            claimedThreadId: null,
            eventId: captureId(n),
            inputTokens: 1,
            model: "gpt-5",
            occurredAt: "2026-10-01T00:00:00.000Z",
            outputTokens: 2,
            provenance: "observed",
            provider: "openai-codex",
            providerSessionKey: "provider-a.jsonl",
            reasoningTokens: 1,
            sessionId: "pi-id",
            totalTokens: 3,
            version: 1,
            workspace: "/original",
          }),
          false,
        ),
      );
      projectCompactRecord(db, record);
    }
  });
  acceptIdentityBatch(db, batch());
  for (let n = 0; n < 6; n += 1) {
    reconcileIdentity(db, signal());
  }
  expect(identityView(db).threads[0]?.totalTokens).toBe(3000);
  const { revision } = db.prepare("SELECT revision FROM identity_receipt").get() as {
    revision: number;
  };
  for (let generation = 2; generation <= 7; generation += 1) {
    acceptIdentityBatch(
      db,
      batch(generation, [{ ...batch().rows[0], title: generation === 7 ? "New title" : "A" }]),
    );
    reconcileIdentity(db, signal());
    expect(identityView(db).backlog).toBe(false);
    expect(identityView(db).threads[0]?.totalTokens).toBe(3000);
    expect(db.prepare("SELECT revision FROM identity_receipt").get()).toMatchObject({ revision });
  }
  expect(identityView(db).threads[0]?.label).toBe("New title");
  acceptIdentityBatch(db, batch(8, [{ ...batch().rows[0], threadId: "thr_conflict" }]));
  reconcileIdentity(db, signal());
  expect(identityView(db).backlog).toBe(true);
  expect(identityView(db).threads).toEqual([]);
  // Identical fresh catalogs must let real conflict work finish across cache intervals.
  for (let generation = 9; generation <= 13; generation += 1) {
    acceptIdentityBatch(db, batch(generation, [{ ...batch().rows[0], threadId: "thr_conflict" }]));
    reconcileIdentity(db, signal());
  }
  expect(identityView(db).backlog).toBe(false);
  expect(identityView(db).threads).toEqual([]);
  expect(identityView(db).grades.find((g) => g.grade === "ambiguous")?.totalTokens).toBe(3000);
});
it("does not replace a resumable delivery with a partial newer catalog heartbeat", async () => {
  const { db } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, { ...batch(), total: 2 });
  acceptIdentityBatch(db, { ...batch(9, []), total: null });
  expect(db.prepare("SELECT generation,received FROM identity_receipt").get()).toMatchObject({
    generation: 1,
    received: 1,
  });
  acceptIdentityBatch(db, {
    ...batch(),
    offset: 1,
    rows: [{ ...batch().rows[0], providerIdentity: "provider-b" }],
    total: 2,
  });
  reconcileIdentity(db, signal());
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
});

it("revokes only uncertain identities and keeps multi-batch uncertainty changes stable", async () => {
  const { db } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
  const uncertain = {
    ownershipUnknown: true,
    providerIdentity: "provider-a",
    state: "archived",
    threadId: "thr_unknown",
    title: null,
  } as const;
  for (let generation = 2; generation <= 3; generation += 1) {
    acceptIdentityBatch(db, { ...batch(generation), total: 2 });
    expect(identityView(db).threads).toEqual([]);
    acceptIdentityBatch(db, { ...batch(generation, [uncertain]), offset: 1, total: 2 });
    reconcileIdentity(db, signal());
    expect(identityView(db).threads).toEqual([]);
    expect(identityView(db).grades.find((g) => g.grade === "workspace-only")?.totalTokens).toBe(3);
    expect(db.prepare("SELECT revision FROM identity_receipt").get()).toEqual({ revision: 2 });
  }
  acceptIdentityBatch(db, batch(4, []));
  reconcileIdentity(db, signal());
  // Disappearance is not proof that the unresolved thread belonged to another host.
  expect(identityView(db).threads).toEqual([]);
  expect(db.prepare("SELECT revision FROM identity_receipt").get()).toEqual({ revision: 2 });
  // Remove uncertainty on the final page, not the page that starts this generation.
  acceptIdentityBatch(db, { ...batch(5), total: 2 });
  acceptIdentityBatch(db, {
    ...batch(5, [{ ...uncertain, ownershipUnknown: false, providerIdentity: null }]),
    offset: 1,
    total: 2,
  });
  reconcileIdentity(db, signal());
  expect(identityView(db).threads[0]?.totalTokens).toBe(3);
  expect(db.prepare("SELECT revision FROM identity_receipt").get()).toEqual({ revision: 3 });
});

it("keeps uncertainty revision changes across an abandoned partial delivery", async () => {
  const { db } = await fixture();
  capture(db, 1);
  acceptIdentityBatch(db, batch());
  reconcileIdentity(db, signal());
  acceptIdentityBatch(db, {
    ...batch(2, [
      {
        ownershipUnknown: true,
        providerIdentity: "provider-a",
        state: "archived",
        threadId: "thr_unknown",
        title: null,
      },
    ]),
    total: 2,
  });
  acceptIdentityBatch(db, batch(3, []));
  reconcileIdentity(db, signal());
  expect(identityView(db).threads).toEqual([]);
  expect(identityView(db).grades.find((g) => g.grade === "workspace-only")?.totalTokens).toBe(3);
});
