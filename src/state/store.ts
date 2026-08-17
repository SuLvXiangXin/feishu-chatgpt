import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";

import { BridgeError } from "../errors.js";
import { chmodPrivate, syncDirectory } from "../platform/filesystem.js";
import type { ResolvedProjectRoute } from "../types.js";
import { latestSchemaVersion, migrate } from "./migrations.js";

export type InboundEventStatus =
  "received" | "processing" | "completed" | "rejected" | "failed";
export type ThreadStatus = "active" | "archived" | "missing";
export type TurnStatus =
  "queued" | "running" | "completed" | "interrupted" | "failed";
export type OutboundStatus = "pending" | "sent" | "failed";

export interface ProjectRecord {
  projectId: string;
  profile: string;
  chatId: string;
  name: string;
  projectPath: string;
  realProjectPath: string;
  enabled: boolean;
  configHash: string;
  updatedAt: number;
}

export interface ThreadRecord {
  threadId: string;
  projectId: string;
  displayName?: string;
  status: string;
  cwd: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface ClaimInboundEventInput {
  eventId: string;
  profile: string;
  messageId: string;
  receivedAt?: number;
}

export interface StartTurnInput {
  turnId: string;
  threadId: string;
  eventId: string;
  status?: "queued" | "running";
  startedAt?: number;
}

export interface OutboundMessageInput {
  eventId: string;
  idempotencyKey: string;
  partIndex: number;
  messageId?: string;
  status?: OutboundStatus;
  updatedAt?: number;
}

function requiredString(
  row: Record<string, SQLOutputValue>,
  key: string,
): string {
  const value = row[key];
  if (typeof value !== "string")
    throw new BridgeError(
      "STATE_ROW_INVALID",
      `Expected ${key} to be a string`,
    );
  return value;
}

function optionalString(
  row: Record<string, SQLOutputValue>,
  key: string,
): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string")
    throw new BridgeError(
      "STATE_ROW_INVALID",
      `Expected ${key} to be a string`,
    );
  return value;
}

function requiredNumber(
  row: Record<string, SQLOutputValue>,
  key: string,
): number {
  const value = row[key];
  if (typeof value !== "number" && typeof value !== "bigint") {
    throw new BridgeError(
      "STATE_ROW_INVALID",
      `Expected ${key} to be a number`,
    );
  }
  return Number(value);
}

function mapProject(row: Record<string, SQLOutputValue>): ProjectRecord {
  return {
    projectId: requiredString(row, "project_id"),
    profile: requiredString(row, "profile"),
    chatId: requiredString(row, "chat_id"),
    name: requiredString(row, "name"),
    projectPath: requiredString(row, "project_path"),
    realProjectPath: requiredString(row, "real_project_path"),
    enabled: requiredNumber(row, "enabled") === 1,
    configHash: requiredString(row, "config_hash"),
    updatedAt: requiredNumber(row, "updated_at"),
  };
}

function mapThread(row: Record<string, SQLOutputValue>): ThreadRecord {
  const displayName = optionalString(row, "display_name");
  return {
    threadId: requiredString(row, "thread_id"),
    projectId: requiredString(row, "project_id"),
    ...(displayName === undefined ? {} : { displayName }),
    status: requiredString(row, "status"),
    cwd: requiredString(row, "cwd"),
    createdAt: requiredNumber(row, "created_at"),
    lastUsedAt: requiredNumber(row, "last_used_at"),
  };
}

export class StateStore {
  private database: DatabaseSync;
  private closed = false;

  private constructor(
    public readonly path: string,
    database: DatabaseSync,
  ) {
    this.database = database;
  }

  public static async open(path: string): Promise<StateStore> {
    const databasePath = path === ":memory:" ? path : resolve(path);
    if (databasePath !== ":memory:")
      await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
    let database: DatabaseSync;
    try {
      database = new DatabaseSync(databasePath);
      database.exec(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000",
      );
      migrate(database);
      if (databasePath !== ":memory:") await chmodPrivate(databasePath, 0o600);
    } catch (error) {
      throw new BridgeError(
        "STATE_OPEN_FAILED",
        `Could not open state database: ${databasePath}`,
        error,
      );
    }
    return new StateStore(databasePath, database);
  }

  private assertOpen(): void {
    if (this.closed)
      throw new BridgeError("STATE_CLOSED", "State database is closed");
  }

  public get schemaVersion(): number {
    this.assertOpen();
    const row = this.database.prepare("PRAGMA user_version").get();
    return Number(row?.user_version ?? 0);
  }

  public close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  public transaction<T>(operation: () => T): T {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  public upsertProject(
    route: ResolvedProjectRoute,
    configHash: string,
    enabled = true,
    now = Date.now(),
  ): void {
    this.assertOpen();
    this.database
      .prepare(
        `INSERT INTO projects
          (project_id, profile, chat_id, name, project_path, real_project_path, enabled, config_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           profile = excluded.profile, chat_id = excluded.chat_id, name = excluded.name,
           project_path = excluded.project_path, real_project_path = excluded.real_project_path,
           enabled = excluded.enabled, config_hash = excluded.config_hash, updated_at = excluded.updated_at`,
      )
      .run(
        route.projectId,
        route.larkProfile,
        route.chatId,
        route.name,
        route.projectPath,
        route.realProjectPath,
        enabled ? 1 : 0,
        configHash,
        now,
      );
  }

  public syncProjects(
    routes: readonly ResolvedProjectRoute[],
    configHash: string,
    enabledProjectIds: ReadonlySet<string> = new Set(
      routes.map((route) => route.projectId),
    ),
    now = Date.now(),
  ): void {
    this.assertOpen();
    this.transaction(() => {
      this.database
        .prepare(
          "UPDATE projects SET enabled = 0, config_hash = ?, updated_at = ?",
        )
        .run(configHash, now);
      for (const route of routes) {
        this.upsertProject(
          route,
          configHash,
          enabledProjectIds.has(route.projectId),
          now,
        );
      }
    });
  }

  public getProject(projectId: string): ProjectRecord | undefined {
    this.assertOpen();
    const row = this.database
      .prepare("SELECT * FROM projects WHERE project_id = ?")
      .get(projectId);
    return row === undefined ? undefined : mapProject(row);
  }

  public listProjects(): ProjectRecord[] {
    this.assertOpen();
    return this.database
      .prepare("SELECT * FROM projects ORDER BY profile, chat_id")
      .all()
      .map(mapProject);
  }

  public claimInboundEvent(input: ClaimInboundEventInput): boolean {
    this.assertOpen();
    const result = this.database
      .prepare(
        `INSERT OR IGNORE INTO inbound_events
          (event_id, profile, message_id, received_at, status) VALUES (?, ?, ?, ?, 'received')`,
      )
      .run(
        input.eventId,
        input.profile,
        input.messageId,
        input.receivedAt ?? Date.now(),
      );
    return Number(result.changes) === 1;
  }

  public setInboundEventStatus(
    eventId: string,
    status: InboundEventStatus,
    errorCode?: string,
  ): void {
    this.assertOpen();
    const result = this.database
      .prepare(
        "UPDATE inbound_events SET status = ?, error_code = ? WHERE event_id = ?",
      )
      .run(status, errorCode ?? null, eventId);
    if (Number(result.changes) !== 1)
      throw new BridgeError(
        "STATE_EVENT_NOT_FOUND",
        `Inbound event not found: ${eventId}`,
      );
  }

  public createThread(input: {
    threadId: string;
    projectId: string;
    cwd: string;
    displayName?: string;
    status?: ThreadStatus;
    now?: number;
  }): void {
    this.assertOpen();
    const project = this.getProject(input.projectId);
    if (project === undefined) {
      throw new BridgeError(
        "STATE_PROJECT_NOT_FOUND",
        `Project not found: ${input.projectId}`,
      );
    }
    if (project.realProjectPath !== input.cwd) {
      throw new BridgeError(
        "STATE_THREAD_CWD_MISMATCH",
        `Thread cwd does not match project ${input.projectId}`,
      );
    }
    const now = input.now ?? Date.now();
    this.database
      .prepare(
        `INSERT INTO codex_threads
          (thread_id, project_id, display_name, status, cwd, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.threadId,
        input.projectId,
        input.displayName ?? null,
        input.status ?? "active",
        input.cwd,
        now,
        now,
      );
  }

  public getThread(threadId: string): ThreadRecord | undefined {
    this.assertOpen();
    const row = this.database
      .prepare("SELECT * FROM codex_threads WHERE thread_id = ?")
      .get(threadId);
    return row === undefined ? undefined : mapThread(row);
  }

  public listThreads(projectId: string): ThreadRecord[] {
    this.assertOpen();
    return this.database
      .prepare(
        "SELECT * FROM codex_threads WHERE project_id = ? ORDER BY last_used_at DESC",
      )
      .all(projectId)
      .map(mapThread);
  }

  public setCurrentThread(
    projectId: string,
    threadId: string,
    now = Date.now(),
  ): void {
    this.assertOpen();
    const thread = this.database
      .prepare("SELECT project_id FROM codex_threads WHERE thread_id = ?")
      .get(threadId);
    if (thread === undefined)
      throw new BridgeError(
        "STATE_THREAD_NOT_FOUND",
        `Codex thread not found: ${threadId}`,
      );
    if (thread.project_id !== projectId) {
      throw new BridgeError(
        "STATE_THREAD_PROJECT_MISMATCH",
        `Thread ${threadId} does not belong to project ${projectId}`,
      );
    }
    this.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO project_current_thread (project_id, thread_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET thread_id = excluded.thread_id, updated_at = excluded.updated_at`,
        )
        .run(projectId, threadId, now);
      this.database
        .prepare(
          "UPDATE codex_threads SET last_used_at = ? WHERE thread_id = ?",
        )
        .run(now, threadId);
    });
  }

  public getCurrentThread(projectId: string): ThreadRecord | undefined {
    this.assertOpen();
    const row = this.database
      .prepare(
        `SELECT t.* FROM project_current_thread c
         JOIN codex_threads t ON t.thread_id = c.thread_id
         WHERE c.project_id = ?`,
      )
      .get(projectId);
    return row === undefined ? undefined : mapThread(row);
  }

  public clearCurrentThread(projectId: string): boolean {
    this.assertOpen();
    const result = this.database
      .prepare("DELETE FROM project_current_thread WHERE project_id = ?")
      .run(projectId);
    return Number(result.changes) === 1;
  }

  public updateThread(
    threadId: string,
    updates: {
      displayName?: string | null;
      status?: ThreadStatus;
      lastUsedAt?: number;
    },
  ): void {
    this.assertOpen();
    const hasDisplayName = Object.hasOwn(updates, "displayName");
    const hasStatus = updates.status !== undefined;
    const hasLastUsedAt = updates.lastUsedAt !== undefined;
    if (!hasDisplayName && !hasStatus && !hasLastUsedAt) return;
    const result = this.database
      .prepare(
        `UPDATE codex_threads SET
           display_name = CASE WHEN ? = 1 THEN ? ELSE display_name END,
           status = CASE WHEN ? = 1 THEN ? ELSE status END,
           last_used_at = CASE WHEN ? = 1 THEN ? ELSE last_used_at END
         WHERE thread_id = ?`,
      )
      .run(
        hasDisplayName ? 1 : 0,
        updates.displayName ?? null,
        hasStatus ? 1 : 0,
        updates.status ?? "active",
        hasLastUsedAt ? 1 : 0,
        updates.lastUsedAt ?? 0,
        threadId,
      );
    if (Number(result.changes) !== 1) {
      throw new BridgeError(
        "STATE_THREAD_NOT_FOUND",
        `Codex thread not found: ${threadId}`,
      );
    }
  }

  public startTurn(input: StartTurnInput): void {
    this.assertOpen();
    this.database
      .prepare(
        `INSERT INTO turns (turn_id, thread_id, event_id, status, started_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.turnId,
        input.threadId,
        input.eventId,
        input.status ?? "running",
        input.startedAt ?? Date.now(),
      );
  }

  public setTurnStatus(
    turnId: string,
    status: TurnStatus,
    errorCode?: string,
    now = Date.now(),
  ): void {
    this.assertOpen();
    const completed =
      status === "completed" || status === "interrupted" || status === "failed"
        ? now
        : null;
    const result = this.database
      .prepare(
        "UPDATE turns SET status = ?, completed_at = ?, error_code = ? WHERE turn_id = ?",
      )
      .run(status, completed, errorCode ?? null, turnId);
    if (Number(result.changes) !== 1)
      throw new BridgeError(
        "STATE_TURN_NOT_FOUND",
        `Turn not found: ${turnId}`,
      );
  }

  public interruptIncompleteTurns(now = Date.now()): number {
    this.assertOpen();
    const result = this.database
      .prepare(
        `UPDATE turns SET status = 'interrupted', completed_at = ?, error_code = 'SERVICE_RESTARTED'
         WHERE status IN ('queued', 'running')`,
      )
      .run(now);
    return Number(result.changes);
  }

  public recordOutboundMessage(input: OutboundMessageInput): boolean {
    this.assertOpen();
    const result = this.database
      .prepare(
        `INSERT OR IGNORE INTO outbound_messages
          (event_id, message_id, idempotency_key, part_index, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventId,
        input.messageId ?? null,
        input.idempotencyKey,
        input.partIndex,
        input.status ?? "pending",
        input.updatedAt ?? Date.now(),
      );
    return Number(result.changes) === 1;
  }

  public setOutboundStatus(
    idempotencyKey: string,
    status: OutboundStatus,
    messageId?: string,
    errorCode?: string,
    now = Date.now(),
  ): void {
    this.assertOpen();
    const result = this.database
      .prepare(
        `UPDATE outbound_messages SET status = ?, message_id = COALESCE(?, message_id),
         error_code = ?, updated_at = ? WHERE idempotency_key = ?`,
      )
      .run(status, messageId ?? null, errorCode ?? null, now, idempotencyKey);
    if (Number(result.changes) !== 1) {
      throw new BridgeError(
        "STATE_OUTBOUND_NOT_FOUND",
        `Outbound message not found: ${idempotencyKey}`,
      );
    }
  }

  public async backupTo(destinationPath: string): Promise<void> {
    this.assertOpen();
    if (this.path === ":memory:")
      throw new BridgeError(
        "STATE_BACKUP_MEMORY",
        "Cannot create a file backup from an in-memory store",
      );
    const destination = resolve(destinationPath);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const temporaryPath = `${destination}.${randomUUID()}.tmp`;
    try {
      this.database.prepare("VACUUM INTO ?").run(temporaryPath);
      await chmodPrivate(temporaryPath, 0o600);
      const temporary = await open(temporaryPath, "r+");
      await temporary.sync();
      await temporary.close();
      await rename(temporaryPath, destination);
      await syncDirectory(dirname(destination));
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw new BridgeError(
        "STATE_BACKUP_FAILED",
        `Could not back up state database to ${destination}`,
        error,
      );
    }
  }

  public async restoreFrom(sourcePath: string): Promise<void> {
    this.assertOpen();
    if (this.path === ":memory:")
      throw new BridgeError(
        "STATE_RESTORE_MEMORY",
        "Cannot restore an in-memory store from a file",
      );
    const source = resolve(sourcePath);
    let verifier: DatabaseSync | undefined;
    try {
      verifier = new DatabaseSync(source, { readOnly: true });
      const integrity = verifier.prepare("PRAGMA integrity_check").get();
      if (integrity?.integrity_check !== "ok")
        throw new Error("SQLite integrity_check failed");
      const version = Number(
        verifier.prepare("PRAGMA user_version").get()?.user_version ?? 0,
      );
      if (version > latestSchemaVersion)
        throw new Error(`Backup schema version ${String(version)} is too new`);
    } catch (error) {
      throw new BridgeError(
        "STATE_RESTORE_INVALID",
        `Backup is not a valid supported SQLite database: ${source}`,
        error,
      );
    } finally {
      verifier?.close();
    }

    const temporaryPath = `${this.path}.${randomUUID()}.restore`;
    try {
      await copyFile(source, temporaryPath);
      const temporary = await open(temporaryPath, "r+");
      await temporary.sync();
      await temporary.close();
      this.database.close();
      this.closed = true;
      await unlink(`${this.path}-wal`).catch(() => undefined);
      await unlink(`${this.path}-shm`).catch(() => undefined);
      await rename(temporaryPath, this.path);
      await syncDirectory(dirname(this.path));
      this.database = new DatabaseSync(this.path);
      this.database.exec(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000",
      );
      migrate(this.database);
      this.closed = false;
      await chmodPrivate(this.path, 0o600);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw new BridgeError(
        "STATE_RESTORE_FAILED",
        `Could not restore state database from ${source}`,
        error,
      );
    }
  }

  public scalar(
    sql: string,
    ...parameters: SQLInputValue[]
  ): SQLOutputValue | undefined {
    this.assertOpen();
    const row = this.database.prepare(sql).get(...parameters);
    return row === undefined ? undefined : Object.values(row)[0];
  }
}
