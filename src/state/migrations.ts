import type { DatabaseSync } from "node:sqlite";

import { BridgeError } from "../errors.js";

interface Migration {
  version: number;
  sql: string;
}

const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        real_project_path TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        config_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (profile, chat_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS codex_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE RESTRICT,
        display_name TEXT,
        status TEXT NOT NULL,
        cwd TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS codex_threads_project_last_used
        ON codex_threads(project_id, last_used_at DESC);

      CREATE TABLE IF NOT EXISTS project_current_thread (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL UNIQUE REFERENCES codex_threads(thread_id) ON DELETE RESTRICT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS inbound_events (
        event_id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        message_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbound_events_received ON inbound_events(received_at);

      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES codex_threads(thread_id) ON DELETE RESTRICT,
        event_id TEXT NOT NULL UNIQUE REFERENCES inbound_events(event_id) ON DELETE RESTRICT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        error_code TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS turns_thread_started ON turns(thread_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS outbound_messages (
        event_id TEXT NOT NULL REFERENCES inbound_events(event_id) ON DELETE RESTRICT,
        message_id TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        part_index INTEGER NOT NULL CHECK (part_index >= 0),
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        error_code TEXT,
        PRIMARY KEY (event_id, part_index)
      ) STRICT;
    `,
  },
];

export const latestSchemaVersion = migrations.at(-1)?.version ?? 0;

export function migrate(database: DatabaseSync): number {
  database.exec("PRAGMA foreign_keys = ON");
  const row = database.prepare("PRAGMA user_version").get();
  const current = Number(row?.user_version ?? 0);
  if (!Number.isSafeInteger(current) || current < 0) {
    throw new BridgeError(
      "STATE_SCHEMA_INVALID",
      "SQLite user_version is invalid",
    );
  }
  if (current > latestSchemaVersion) {
    throw new BridgeError(
      "STATE_SCHEMA_TOO_NEW",
      `Database schema version ${String(current)} is newer than supported version ${String(latestSchemaVersion)}`,
    );
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(migration.sql);
      database.exec(`PRAGMA user_version = ${String(migration.version)}`);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw new BridgeError(
        "STATE_MIGRATION_FAILED",
        `Failed to apply database migration ${String(migration.version)}`,
        error,
      );
    }
  }
  return latestSchemaVersion;
}
