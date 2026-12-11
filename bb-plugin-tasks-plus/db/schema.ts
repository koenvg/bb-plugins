import type { BbPluginApi } from "@get-bb/plugin-sdk";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
export type CreatorSource =
  | { threadId: string }
  | { reason: "missing" | "ambiguous" | "malformed" };
export interface CreatorBackfillReport {
  backfilled: number;
  skipped: { taskId: string; reason: string }[];
}

export const parseCreatorSource = function parseCreatorSource(description: string): CreatorSource {
  const sources = description
    .split(/\r?\n/u)
    .filter((line) => /^\s*source(?: discussion)?:?\s+/u.test(line.toLowerCase()));
  if (sources.length === 0) {
    return { reason: "missing" };
  }
  const ids = new Set<string>();
  for (const source of sources) {
    const references = [...source.matchAll(/\b(?i:bbthread)[^\s)\]<>]*/gu)];
    if (references.length === 0) {
      return { reason: "malformed" };
    }
    for (const reference of references) {
      const id = reference[0].replace(/^bbthread:\/\//iu, "").replace(/[.,;]$/u, "");
      if (!/^thr_[a-zA-Z0-9_]+$/u.test(id)) {
        return { reason: "malformed" };
      }
      ids.add(id);
    }
  }
  const [threadId] = ids;
  return ids.size === 1 && threadId ? { threadId } : { reason: "ambiguous" };
};

const backfillCreatorThreads = function backfillCreatorThreads(
  db: PluginDatabase,
): CreatorBackfillReport {
  const report: CreatorBackfillReport = { backfilled: 0, skipped: [] };
  const update = db.prepare<[string, string]>(
    "UPDATE tasks SET created_by_thread_id = ? WHERE id = ?",
  );
  for (const row of db
    .prepare<[], { id: string; description: string }>(
      "SELECT id, description FROM tasks WHERE created_by_thread_id IS NULL ORDER BY id",
    )
    .all()) {
    const source = parseCreatorSource(row.description);
    if ("threadId" in source) {
      update.run(source.threadId, row.id);
      report.backfilled += 1;
    } else {
      report.skipped.push({ reason: source.reason, taskId: row.id });
    }
  }
  return report;
};

const MIGRATIONS = [
  `
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE COLLATE NOCASE,
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
      color TEXT NOT NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      linked_bb_project_id TEXT,
      created_at TEXT NOT NULL,
      CHECK (prefix = upper(prefix)),
      CHECK (linked_bb_project_id IS NULL OR linked_bb_project_id GLOB 'proj_*')
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
      priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low', 'none')),
      due_date TEXT,
      parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      position REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, number),
      CHECK (parent_task_id IS NULL OR parent_task_id <> id),
      CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    );

    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL,
      UNIQUE (project_id, name)
    );

    CREATE TABLE IF NOT EXISTS task_labels (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, label_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'agent', 'system')),
      author_name TEXT NOT NULL,
      preset_name TEXT,
      thread_id TEXT,
      body TEXT NOT NULL,
      notified_count INTEGER NOT NULL DEFAULT 0 CHECK (notified_count >= 0),
      created_at TEXT NOT NULL,
      CHECK (thread_id IS NULL OR thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      blob_path TEXT NOT NULL,
      is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
      created_at TEXT NOT NULL,
      CHECK ((task_id IS NOT NULL AND comment_id IS NULL) OR (task_id IS NULL AND comment_id IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS task_threads (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      title TEXT NOT NULL,
      live_status TEXT NOT NULL CHECK (live_status IN ('starting', 'working', 'idle', 'completed', 'failed')),
      attached_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (task_id, thread_id),
      CHECK (thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_level TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      instructions TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_folder_id);
    CREATE INDEX IF NOT EXISTS idx_projects_folder ON projects(folder_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_board ON tasks(project_id, status, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
    CREATE INDEX IF NOT EXISTS idx_task_labels_label ON task_labels(label_id, task_id);
    CREATE INDEX IF NOT EXISTS idx_comments_task_order ON comments(task_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_comment ON attachments(comment_id);
    CREATE INDEX IF NOT EXISTS idx_task_threads_task_status ON task_threads(task_id, live_status);
    CREATE INDEX IF NOT EXISTS idx_task_threads_thread ON task_threads(thread_id);
  `,
  `
    UPDATE attachments
    SET is_image = CASE
      WHEN lower(mime) IN (
        'image/png',
        'image/jpeg',
        'image/gif',
        'image/webp',
        'image/avif'
      ) THEN 1
      ELSE 0
    END;
  `,
  `
    ALTER TABLE presets
      ADD COLUMN environment_kind TEXT NOT NULL DEFAULT 'project-default'
      CHECK (environment_kind IN ('project-default', 'new-worktree'));
    ALTER TABLE presets ADD COLUMN base_branch TEXT;
    ALTER TABLE presets ADD COLUMN machine_id TEXT;
  `,
  `
    CREATE TABLE task_list_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL CHECK (revision >= 0)
    );
    INSERT INTO task_list_revision (id, revision) VALUES (1, 0);

    CREATE TRIGGER task_list_revision_tasks_insert
    AFTER INSERT ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_update
    AFTER UPDATE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_delete
    AFTER DELETE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_labels_insert
    AFTER INSERT ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_labels_delete
    AFTER DELETE ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_label_names
    AFTER UPDATE OF name ON labels
    WHEN OLD.name <> NEW.name BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_threads_insert
    AFTER INSERT ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_update
    AFTER UPDATE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_delete
    AFTER DELETE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_project_prefix
    AFTER UPDATE OF prefix ON projects
    WHEN OLD.prefix <> NEW.prefix BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE INDEX idx_tasks_manual_page
      ON tasks(project_id, status, position, id);
    CREATE INDEX idx_tasks_priority_page ON tasks(
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      project_id,
      status,
      position,
      id
    );
    CREATE INDEX idx_tasks_due_page ON tasks(
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      project_id,
      status,
      position,
      id
    );
  `,
  `
    UPDATE presets
    SET permission_mode = CASE permission_mode
      WHEN 'workspace-write' THEN 'accept-edits'
      WHEN 'readonly' THEN 'accept-edits'
    END
    WHERE permission_mode IN ('workspace-write', 'readonly');
  `,
  `
    ALTER TABLE presets ADD COLUMN service_tier TEXT
      CHECK (service_tier IN ('default', 'fast'));
  `,
  `
    CREATE TABLE task_dependencies (
      blocker_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      blocked_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (blocker_task_id, blocked_task_id),
      CHECK (blocker_task_id <> blocked_task_id)
    );
    CREATE INDEX idx_task_dependencies_blocked
      ON task_dependencies(blocked_task_id, blocker_task_id);

    CREATE TRIGGER task_list_revision_dependencies_insert
    AFTER INSERT ON task_dependencies BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_dependencies_delete
    AFTER DELETE ON task_dependencies BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    CREATE TABLE orchestration_runs (
      id TEXT PRIMARY KEY,
      epic_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      coordinator_thread_id TEXT NOT NULL,
      invocation_reference TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL
    );
    CREATE INDEX idx_orchestration_runs_epic ON orchestration_runs(epic_id);
    CREATE TABLE orchestration_run_requests (
      invocation_reference TEXT PRIMARY KEY,
      payload TEXT NOT NULL
    );
  `,
  `
    ALTER TABLE task_threads ADD COLUMN role TEXT CHECK(role IN ('implementation', 'orchestrator', 'integration'));
    ALTER TABLE task_threads ADD COLUMN primary_owner INTEGER NOT NULL DEFAULT 0 CHECK(primary_owner IN (0, 1) AND (primary_owner = 0 OR role IS NOT NULL));
    CREATE UNIQUE INDEX idx_task_threads_primary_role ON task_threads(task_id, role) WHERE primary_owner = 1;
    CREATE TABLE orchestration_owners (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('implementation', 'orchestrator', 'integration')),
      association_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      PRIMARY KEY(task_id, role),
      UNIQUE(task_id, association_id)
    );
    CREATE TABLE orchestration_dispatch_claims (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('implementation', 'orchestrator', 'integration')),
      run_id TEXT NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      thread_id TEXT,
      association_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      released_at TEXT,
      reason TEXT
    );
    CREATE UNIQUE INDEX idx_orchestration_live_claim ON orchestration_dispatch_claims(task_id, role) WHERE released_at IS NULL;
    CREATE INDEX idx_orchestration_claim_thread ON orchestration_dispatch_claims(thread_id);
  `,
  `
    CREATE TABLE orchestration_reports (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      retry_key TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('completed','review_ready','blocked','failed','needs_decision')),
      created_at TEXT NOT NULL,
      report_json TEXT NOT NULL,
      delivery_json TEXT NOT NULL,
      decision_response TEXT,
      UNIQUE(thread_id, retry_key)
    );
    CREATE INDEX idx_orchestration_reports_task ON orchestration_reports(task_id, created_at DESC, id DESC);
    CREATE TABLE orchestration_report_intents (
      report_id TEXT PRIMARY KEY REFERENCES orchestration_reports(id) ON DELETE CASCADE,
      generation TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      receipt_id TEXT UNIQUE,
      phase TEXT NOT NULL CHECK(phase IN ('reserved','queued','dispatched','cancelled','rejected'))
    );
    CREATE TABLE orchestration_report_contexts (
      token_hash TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      origin_json TEXT NOT NULL
    );
    CREATE INDEX idx_report_context_origin ON orchestration_report_contexts(task_id, thread_id, expires_at);
  `,
  `
    CREATE TABLE presets_provider_tiers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_level TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      instructions TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at TEXT NOT NULL,
      environment_kind TEXT NOT NULL DEFAULT 'project-default'
        CHECK (environment_kind IN ('project-default', 'new-worktree')),
      base_branch TEXT,
      machine_id TEXT,
      service_tier TEXT CHECK (service_tier IS NULL OR length(trim(service_tier)) > 0)
    );
    INSERT INTO presets_provider_tiers (
      id, name, provider_id, model_id, reasoning_level, permission_mode,
      instructions, builtin, created_at, environment_kind, base_branch, machine_id, service_tier
    ) SELECT
      id, name, provider_id, model_id, reasoning_level, permission_mode,
      instructions, builtin, created_at, environment_kind, base_branch, machine_id, service_tier
    FROM presets;
    DROP TABLE presets;
    ALTER TABLE presets_provider_tiers RENAME TO presets;
  `,
  `
    CREATE TABLE attachments_task_only (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      blob_path TEXT NOT NULL,
      is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
      created_at TEXT NOT NULL
    );
    INSERT INTO attachments_task_only (
      id, task_id, file_name, mime, size_bytes, blob_path, is_image, created_at
    ) SELECT
      a.id, COALESCE(a.task_id, c.task_id), a.file_name, a.mime,
      a.size_bytes, a.blob_path, a.is_image, a.created_at
    FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id;
    DROP TABLE attachments;
    ALTER TABLE attachments_task_only RENAME TO attachments;
    CREATE INDEX idx_attachments_task ON attachments(task_id);
    DROP TABLE comments;
  `,
  `
    ALTER TABLE tasks ADD COLUMN created_by_thread_id TEXT;
    CREATE INDEX idx_tasks_creator_thread ON tasks(created_by_thread_id);
    CREATE TABLE task_creator_threads (
      thread_id TEXT PRIMARY KEY,
      blocked INTEGER NOT NULL CHECK (blocked IN (0, 1))
    );
    CREATE TRIGGER task_list_revision_creator_insert
    AFTER INSERT ON task_creator_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_creator_update
    AFTER UPDATE ON task_creator_threads WHEN OLD.blocked <> NEW.blocked BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
  `
    CREATE TABLE task_status_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT NOT NULL,
      to_status TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      CHECK (from_status <> to_status)
    );
    CREATE INDEX idx_task_status_transitions_task_order
      ON task_status_transitions(task_id, id);
    CREATE TRIGGER task_status_transitions_tasks_update
    AFTER UPDATE OF status ON tasks
    WHEN OLD.status <> NEW.status
    BEGIN
      INSERT INTO task_status_transitions(task_id, from_status, to_status, changed_at)
      VALUES (NEW.id, OLD.status, NEW.status, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;
  `,
  `
    CREATE TABLE task_thread_inheritance (
      thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
      source_thread_id TEXT CHECK (source_thread_id IS NULL OR source_thread_id GLOB 'thr_*'),
      outcome TEXT NOT NULL CHECK (outcome IN ('inherited', 'opted_out', 'none')),
      processed_at TEXT NOT NULL
    );

    CREATE TABLE task_pull_requests (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number >= 1),
      thread_id TEXT CHECK (thread_id IS NULL OR thread_id GLOB 'thr_*'),
      created_at TEXT NOT NULL,
      UNIQUE (task_id, url)
    );
    CREATE INDEX idx_task_pull_requests_task
      ON task_pull_requests(task_id, created_at DESC, id DESC);
    CREATE INDEX idx_task_pull_requests_thread
      ON task_pull_requests(thread_id, created_at DESC, id DESC)
      WHERE thread_id IS NOT NULL;

    CREATE TRIGGER task_list_revision_pull_requests_insert
    AFTER INSERT ON task_pull_requests BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_pull_requests_update
    AFTER UPDATE ON task_pull_requests BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_pull_requests_delete
    AFTER DELETE ON task_pull_requests BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
  `,
] as const;

export const initializeTasksSchema = function initializeTasksSchema(
  db: PluginDatabase,
): CreatorBackfillReport | undefined {
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const hasVersion = db.prepare<[number], { found: number }>(
    "SELECT 1 AS found FROM schema_version WHERE version = ?",
  );
  const recordVersion = db.prepare<[number, string]>(
    "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
  );

  let backfill: CreatorBackfillReport | undefined;
  const migrate = db.transaction(() => {
    for (const [index, sql] of MIGRATIONS.entries()) {
      const version = index + 1;
      if (hasVersion.get(version)) {
        continue;
      }
      db.exec(sql);
      if (version === 13) {
        backfill = backfillCreatorThreads(db);
      }
      recordVersion.run(version, new Date().toISOString());
    }
  });

  migrate();
  return backfill;
};
