import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createTasksStore } from "../db";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const historicalTables = [
  "schema_version",
  "orchestration_runs",
  "orchestration_run_requests",
  "orchestration_owners",
  "orchestration_dispatch_claims",
  "orchestration_reports",
  "orchestration_report_intents",
  "orchestration_report_contexts",
] as const;

export const readHistory = function readHistory(db: Database) {
  return Object.fromEntries(
    historicalTables.map((table) => [
      table,
      db.prepare<[], Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
};

export const seedHistory = function seedHistory(db: Database) {
  const store = createTasksStore(db);
  const project = store.createProject({
    color: "blue",
    linkedBbProjectId: "proj_history",
    name: "Historical work",
    prefix: "HIST",
  });
  const epic = store.createTask({ projectId: project.id, title: "Historical epic" });
  const task = store.createTask({
    parentTaskId: epic.id,
    projectId: project.id,
    status: "in_progress",
    title: "Existing worker",
  });
  const association = store.upsertTaskThread({
    liveStatus: "working",
    presetName: "Historical",
    taskId: task.id,
    threadId: "thr_history",
    title: task.title,
  });
  const time = "2026-10-05T10:00:00.000Z";
  const run = JSON.stringify({ epicId: epic.id, id: "run-history", phase: "active" });
  const origin = JSON.stringify({
    associationId: association.id,
    bbProjectId: "proj_history",
    claimId: "claim-history",
    runId: "run-history",
    taskId: task.id,
    threadId: association.threadId,
  });
  db.prepare("INSERT INTO orchestration_runs VALUES (?, ?, ?, ?, ?)").run(
    "run-history",
    epic.id,
    "thr_coordinator",
    "invocation-history",
    run,
  );
  db.prepare("INSERT INTO orchestration_run_requests VALUES (?, ?)").run(
    "pending-approval",
    JSON.stringify({ proposal: { epicId: epic.id }, state: "pending" }),
  );
  db.prepare("UPDATE task_threads SET role = 'implementation', primary_owner = 1 WHERE id = ?").run(
    association.id,
  );
  db.prepare("INSERT INTO orchestration_owners VALUES (?, ?, ?, ?, ?)").run(
    task.id,
    "implementation",
    association.id,
    association.threadId,
    "run-history",
  );
  db.prepare(`INSERT INTO orchestration_dispatch_claims
    (id, task_id, role, run_id, coordinator_thread_id, phase, thread_id, association_id,
     created_at, updated_at, released_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "claim-history",
    task.id,
    "implementation",
    "run-history",
    "thr_coordinator",
    "creation_unknown",
    association.threadId,
    association.id,
    time,
    time,
    null,
    "Historical uncertainty",
  );
  db.prepare(`INSERT INTO orchestration_reports
    (id, task_id, thread_id, retry_key, outcome, created_at, report_json, delivery_json, decision_response)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "report-history",
    task.id,
    association.threadId,
    "retry-history",
    "needs_decision",
    time,
    JSON.stringify({
      commentId: "removed-comment-history",
      origin,
      question: "Continue?",
      summary: "Needs operator decision",
    }),
    JSON.stringify({ reference: "receipt-history", state: "queued" }),
    null,
  );
  db.prepare("INSERT INTO orchestration_report_intents VALUES (?, ?, ?, ?, ?)").run(
    "report-history",
    "generation-history",
    "body-hash",
    "receipt-history",
    "queued",
  );
  db.prepare("INSERT INTO orchestration_report_contexts VALUES (?, ?, ?, ?, ?)").run(
    "a".repeat(64),
    task.id,
    association.threadId,
    Date.now() + 86_400_000,
    origin,
  );
  return { association, epic, task };
};
