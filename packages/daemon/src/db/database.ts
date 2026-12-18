import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  AgentProfile,
  ApprovalRequest,
  AuditLogEntry,
  ChatMessage,
  ChatSearchMatch,
  Conversation,
  DEFAULT_CONVERSATION_ID,
  HubSettings,
  PairedDevice,
  QuotaDelta,
  QuotaSnapshot,
  TaskLogEntry,
  TaskRecord,
  WorktreeBaseStrategy,
  createDefaultProfiles,
  createDefaultSettings,
} from '@agenthub/shared';
import type { TaskCostSample } from '../quota/task-cost.js';

export const CURRENT_SCHEMA_VERSION = 7;
const NEW_CONVERSATION_TITLE = 'Cuộc trò chuyện mới';

export interface WorktreeRecord {
  taskId: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  baseStrategy: WorktreeBaseStrategy;
  status: 'active' | 'applied' | 'cleaned' | 'failed';
  createdAt: string;
  completedAt: string | null;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceId: string | null;
  createdAt: string;
}

const LEGACY_INVALID_PROBES = new Set(['codex usage', 'agy status', 'claude /usage']);

export interface TaskLogBatchItem {
  taskId: string;
  seq: number;
  ts: string;
  stream: TaskLogEntry['stream'];
  text: string;
}

export interface WatcherOffsetRecord {
  filePath: string;
  offset: number;
  size: number;
  mtimeMs: number;
  fileId: string | null;
  updatedAt: string;
}

export interface ApprovalAuditEntry {
  id: string;
  approvalId: string;
  decision: 'approved' | 'rejected';
  resolvedBy: string;
  resolvedScope: 'admin' | 'remote';
  resolvedDeviceId: string | null;
  resolvedAt: string;
}

export interface RefreshTokenRecord {
  deviceId: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revoked: boolean;
}

export interface AuthLockoutRecord {
  lockKey: string;
  failures: number;
  lockoutLevel: number;
  lockedUntilMs: number;
  windowStartMs: number;
  updatedAt: string;
}

type RowRecord = Record<string, unknown>;

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export class AgentHubDatabase {
  protected db: NodeDatabaseSync;
  protected readonly filePath: string | null;
  private closed = false;
  private chatSearchFts = false;

  private constructor(filePath: string | null) {
    this.filePath = filePath;
    if (filePath) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      this.db = new DatabaseSync(filePath);
    } else {
      this.db = new DatabaseSync(':memory:');
    }
    this.configurePragmas();
  }

  static async create(filePath: string | null = null): Promise<AgentHubDatabase> {
    const existedBeforeOpen = Boolean(filePath && fs.existsSync(filePath));
    const instance = new AgentHubDatabase(filePath);
    instance.migrate();
    instance.migrateLegacyTaskLogs(existedBeforeOpen);
    instance.migrateLegacyQuotaProbes();
    instance.migrateHardLimits();
    instance.migrateConversations();
    instance.migrateChatSearch();
    instance.seedDefaultsIfEmpty();
    return instance;
  }

  private configurePragmas(): void {
    if (this.filePath) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw error;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_profiles (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        source TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quota_agent_time ON quota_snapshots(agent_id, captured_at DESC);

      CREATE TABLE IF NOT EXISTS quota_deltas (
        task_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_logs (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        stream TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_logs_task_seq ON task_logs(task_id, seq);

      CREATE TABLE IF NOT EXISTS watcher_offsets (
        file_path TEXT PRIMARY KEY,
        offset INTEGER NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        file_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worktrees (
        task_id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        base_strategy TEXT NOT NULL DEFAULT 'head',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        scope TEXT NOT NULL,
        device_id TEXT,
        target_id TEXT,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        device_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_audit_log (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        resolved_by TEXT NOT NULL,
        resolved_scope TEXT NOT NULL,
        resolved_device_id TEXT,
        resolved_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approval_audit_approval_id ON approval_audit_log(approval_id);

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_lockouts (
        lock_key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        lockout_level INTEGER NOT NULL DEFAULT 0,
        locked_until_ms INTEGER NOT NULL DEFAULT 0,
        window_start_ms INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        device_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_token_hash ON refresh_tokens(token_hash);
    `);
  }

  private migrateLegacyTaskLogs(existedBeforeOpen: boolean): void {
    const currentVersion = this.getKv<number>('schema_version') ?? 1;
    if (currentVersion >= 2) return;

    const legacyRows = this.queryAll('SELECT id, data_json FROM tasks');
    const hasLegacyLogs = legacyRows.some((row) => {
      try {
        const parsed = JSON.parse(String(row.data_json)) as { logs?: unknown };
        return Array.isArray(parsed.logs) && parsed.logs.length > 0;
      } catch {
        return false;
      }
    });

    if (this.filePath && existedBeforeOpen && (legacyRows.length > 0 || hasLegacyLogs)) {
      const dateStr = new Date().toISOString().slice(0, 10);
      const backupPath = `${this.filePath}.bak-${dateStr}`;
      if (!fs.existsSync(backupPath)) {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Best-effort checkpoint before copying backup
        }
        fs.copyFileSync(this.filePath, backupPath);
      }
    }

    this.transaction(() => {
      const insertLog = this.db.prepare(
        'INSERT INTO task_logs (task_id, seq, ts, stream, text) VALUES (?, ?, ?, ?, ?)',
      );
      const updateTask = this.db.prepare('UPDATE tasks SET data_json = ? WHERE id = ?');

      for (const row of legacyRows) {
        const taskId = String(row.id);
        const parsed = JSON.parse(String(row.data_json)) as Record<string, unknown>;
        if (Array.isArray(parsed.logs) && parsed.logs.length > 0) {
          let seq = this.getMaxTaskLogSeq(taskId);
          for (const entry of parsed.logs as Array<Partial<TaskLogEntry>>) {
            seq += 1;
            insertLog.run(
              taskId,
              seq,
              typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString(),
              typeof entry.stream === 'string' ? entry.stream : 'stdout',
              typeof entry.text === 'string' ? entry.text : '',
            );
          }
        }
        if ('logs' in parsed) {
          delete parsed.logs;
          updateTask.run(JSON.stringify(parsed), taskId);
        }
      }

      this.setKv('schema_version', 2);
    });
  }

  private migrateLegacyQuotaProbes(): void {
    const currentVersion = this.getKv<number>('schema_version') ?? 1;
    if (currentVersion >= 3) return;

    this.transaction(() => {
      const profiles = this.listProfiles();
      for (const profile of profiles) {
        const probe = (profile.quotaProbeCommand ?? '').trim().toLowerCase();
        if (LEGACY_INVALID_PROBES.has(probe)) {
          this.upsertProfile({ ...profile, quotaProbeCommand: '' });
        }
      }
      this.setKv('schema_version', 3);
    });
  }

  private migrateHardLimits(): void {
    const currentVersion = this.getKv<number>('schema_version') ?? 1;
    if (currentVersion >= 5) return;

    this.transaction(() => {
      const stored = this.getKv<Partial<HubSettings>>('hub_settings');
      if (stored && typeof stored.maxHandoffLoops === 'number' && stored.maxHandoffLoops > 5) {
        this.setKv('hub_settings', { ...stored, maxHandoffLoops: 5 });
      }
      this.setKv('schema_version', 5);
    });
  }

  private migrateConversations(): void {
    if ((this.getKv<number>('schema_version') ?? 1) >= 6) return;
    this.transaction(() => {
      if ((this.getKv<number>('schema_version') ?? 1) >= 6) return;
      this.db.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        ALTER TABLE chat_messages ADD COLUMN conversation_id TEXT NOT NULL DEFAULT '${DEFAULT_CONVERSATION_ID}';
        CREATE INDEX idx_chat_conversation_cursor ON chat_messages(conversation_id, created_at DESC, id DESC);
      `);
      const now = new Date().toISOString();
      this.run(
        `INSERT INTO conversations (id, title, created_at, updated_at)
         SELECT ?, ?, COALESCE(MIN(created_at), ?), COALESCE(MAX(created_at), ?) FROM chat_messages`,
        [DEFAULT_CONVERSATION_ID, 'Cuộc trò chuyện đầu tiên', now, now],
      );
      this.run("UPDATE kv_store SET key = key || ? WHERE key GLOB 'lead_compacted_summary:*'", [`:${DEFAULT_CONVERSATION_ID}`]);
      this.setKv('schema_version', 6);
    });
  }

  private migrateChatSearch(): void {
    try {
      this.db.exec("CREATE VIRTUAL TABLE temp.chat_fts_probe USING fts5(content, tokenize='trigram')");
      this.db.exec('DROP TABLE temp.chat_fts_probe');
      this.chatSearchFts = true;
    } catch (error) {
      if (!(error instanceof Error) || !/no such (module|tokenizer)/i.test(error.message)) throw error;
    }

    const hasTriggers = () => Boolean(this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'chat_fts_insert'",
    ).get());
    const version = () => this.getKv<number>('schema_version') ?? 1;
    if (version() >= 7 && this.chatSearchFts === hasTriggers()) return;
    this.transaction(() => {
      if (this.chatSearchFts && !hasTriggers()) {
        this.db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(content, tokenize='trigram');
          DELETE FROM chat_messages_fts;
          INSERT INTO chat_messages_fts(rowid, content)
            SELECT rowid, json_extract(data_json, '$.content') FROM chat_messages;
          CREATE TRIGGER chat_fts_insert AFTER INSERT ON chat_messages BEGIN
            INSERT INTO chat_messages_fts(rowid, content) VALUES (new.rowid, json_extract(new.data_json, '$.content'));
          END;
          CREATE TRIGGER chat_fts_delete AFTER DELETE ON chat_messages BEGIN
            DELETE FROM chat_messages_fts WHERE rowid = old.rowid;
          END;
          CREATE TRIGGER chat_fts_update AFTER UPDATE ON chat_messages BEGIN
            DELETE FROM chat_messages_fts WHERE rowid = old.rowid;
            INSERT INTO chat_messages_fts(rowid, content) VALUES (new.rowid, json_extract(new.data_json, '$.content'));
          END;
        `);
      } else if (!this.chatSearchFts && hasTriggers()) {
        // Allow writes when a database indexed by an earlier runtime is opened without FTS5.
        this.db.exec('DROP TRIGGER chat_fts_insert; DROP TRIGGER chat_fts_delete; DROP TRIGGER chat_fts_update;');
      }
      if (version() < 7) this.setKv('schema_version', 7);
    });
  }

  private seedDefaultsIfEmpty(): void {
    this.transaction(() => {
      if (this.listProfiles().length === 0) {
        for (const profile of createDefaultProfiles()) {
          this.upsertProfile(profile);
        }
      }
      if (!this.getKv<HubSettings>('hub_settings')) {
        this.setKv('hub_settings', createDefaultSettings());
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.filePath) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint error if DB is closing under contention
      }
    }
    this.db.close();
  }

  protected queryAll(sql: string, params: SQLInputValue[] = []): RowRecord[] {
    return this.db.prepare(sql).all(...params) as RowRecord[];
  }

  protected run(sql: string, params: SQLInputValue[] = []): void {
    this.db.prepare(sql).run(...params);
  }

  getKv<T>(key: string): T | null {
    const rows = this.queryAll('SELECT value_json FROM kv_store WHERE key = ?', [key]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].value_json)) as T;
  }

  setKv<T>(key: string, value: T): void {
    this.run('INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)', [
      key,
      JSON.stringify(value),
      new Date().toISOString(),
    ]);
  }

  deleteKv(key: string): void {
    this.run('DELETE FROM kv_store WHERE key = ?', [key]);
  }

  getLeadSession(leadId: string, conversationId: string): string | null {
    return this.getKv<string>(`lead_session_id:${leadId}:${conversationId}`) ??
      (conversationId === DEFAULT_CONVERSATION_ID ? this.getKv<string>(`lead_session_id:${leadId}`) : null);
  }

  setLeadSession(leadId: string, conversationId: string, sessionId: string): void {
    this.setKv(`lead_session_id:${leadId}:${conversationId}`, sessionId);
  }

  resetLeadSessions(leadId: string, conversationId?: string): void {
    const legacyKey = `lead_session_id:${leadId}`;
    if (!conversationId) {
      const prefix = `${legacyKey}:`;
      this.run('DELETE FROM kv_store WHERE key = ? OR substr(key, 1, length(?)) = ?', [legacyKey, prefix, prefix]);
      return;
    }
    this.deleteKv(`${legacyKey}:${conversationId}`);
    if (conversationId === DEFAULT_CONVERSATION_ID) this.deleteKv(legacyKey);
  }

  getSettings(): HubSettings {
    const defaults = createDefaultSettings();
    const stored = this.getKv<Partial<HubSettings>>('hub_settings');
    if (!stored) return defaults;
    const rawLoops = Number(stored.maxHandoffLoops ?? defaults.maxHandoffLoops);
    const clampedLoops = Number.isFinite(rawLoops)
      ? Math.min(5, Math.max(1, Math.trunc(rawLoops)))
      : defaults.maxHandoffLoops;
    return {
      ...defaults,
      ...stored,
      maxHandoffLoops: clampedLoops,
      codexPool: {
        ...defaults.codexPool,
        ...(stored.codexPool ?? {}),
      },
    };
  }

  saveSettings(settings: HubSettings): HubSettings {
    this.setKv('hub_settings', settings);
    return settings;
  }

  listProfiles(): AgentProfile[] {
    const rows = this.queryAll('SELECT data_json FROM agent_profiles ORDER BY id ASC');
    return rows.map((r) => JSON.parse(String(r.data_json)) as AgentProfile);
  }

  getProfile(id: string): AgentProfile | null {
    const rows = this.queryAll('SELECT data_json FROM agent_profiles WHERE id = ?', [id]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].data_json)) as AgentProfile;
  }

  upsertProfile(profile: AgentProfile): AgentProfile {
    this.run('INSERT OR REPLACE INTO agent_profiles (id, data_json, updated_at) VALUES (?, ?, ?)', [
      profile.id,
      JSON.stringify(profile),
      new Date().toISOString(),
    ]);
    return profile;
  }

  deleteProfile(id: string): boolean {
    const existed = this.getProfile(id) !== null;
    this.run('DELETE FROM agent_profiles WHERE id = ?', [id]);
    return existed;
  }

  saveQuotaSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
    const id = snapshot.id ?? `qs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const record: QuotaSnapshot = { ...snapshot, id };
    this.run(
      'INSERT OR REPLACE INTO quota_snapshots (id, agent_id, source, captured_at, data_json) VALUES (?, ?, ?, ?, ?)',
      [id, record.agentId, record.source, record.capturedAt, JSON.stringify(record)],
    );
    return record;
  }

  getLatestQuotaSnapshot(agentId: string): QuotaSnapshot | null {
    const rows = this.queryAll(
      'SELECT data_json FROM quota_snapshots WHERE agent_id = ? ORDER BY captured_at DESC LIMIT 1',
      [agentId],
    );
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].data_json)) as QuotaSnapshot;
  }

  listQuotaHistory(agentId?: string, limit = 50): QuotaSnapshot[] {
    const rows = agentId
      ? this.queryAll(
          'SELECT data_json FROM quota_snapshots WHERE agent_id = ? ORDER BY captured_at DESC LIMIT ?',
          [agentId, limit],
        )
      : this.queryAll('SELECT data_json FROM quota_snapshots ORDER BY captured_at DESC LIMIT ?', [
          limit,
        ]);
    return rows.map((r) => JSON.parse(String(r.data_json)) as QuotaSnapshot);
  }

  saveQuotaDelta(delta: QuotaDelta): QuotaDelta {
    this.run(
      'INSERT OR REPLACE INTO quota_deltas (task_id, agent_id, computed_at, data_json) VALUES (?, ?, ?, ?)',
      [delta.taskId, delta.agentId, delta.computedAt, JSON.stringify(delta)],
    );
    return delta;
  }

  listQuotaDeltas(limit = 50): QuotaDelta[] {
    const rows = this.queryAll(
      'SELECT data_json FROM quota_deltas ORDER BY computed_at DESC LIMIT ?',
      [limit],
    );
    return rows.map((r) => JSON.parse(String(r.data_json)) as QuotaDelta);
  }

  listTaskCostSamples(limit = 200): TaskCostSample[] {
    return this.db.prepare(`
      SELECT json_extract(tasks.data_json, '$.model') AS model,
             json_extract(tasks.data_json, '$.reasoningEffort') AS effort,
             CASE WHEN COALESCE(json_extract(recent.data_json, '$.before.secondaryUsedPct'), -1)
                     > COALESCE(json_extract(recent.data_json, '$.before.primaryUsedPct'), -1)
               THEN ROUND(json_extract(recent.data_json, '$.after.secondaryUsedPct')
                        - json_extract(recent.data_json, '$.before.secondaryUsedPct'), 2)
               ELSE json_extract(recent.data_json, '$.deltaUsedPct')
             END AS deltaUsedPct
      FROM (SELECT task_id, data_json FROM quota_deltas ORDER BY computed_at DESC LIMIT ?) AS recent
      JOIN tasks ON tasks.id = recent.task_id
    `).all(limit) as unknown as TaskCostSample[];
  }

  upsertTask(task: TaskRecord): TaskRecord {
    const { logs: _omittedLogs, ...metadata } = task;
    this.run(
      'INSERT OR REPLACE INTO tasks (id, status, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?)',
      [task.id, task.status, task.createdAt, task.updatedAt, JSON.stringify(metadata)],
    );
    return task;
  }

  getTask(id: string): TaskRecord | null {
    const rows = this.queryAll('SELECT data_json FROM tasks WHERE id = ?', [id]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].data_json)) as TaskRecord;
  }

  listTasks(limit = 100): TaskRecord[] {
    const rows = this.queryAll('SELECT data_json FROM tasks ORDER BY created_at DESC LIMIT ?', [
      limit,
    ]);
    return rows.map((r) => JSON.parse(String(r.data_json)) as TaskRecord);
  }

  listActiveTasks(): TaskRecord[] {
    const rows = this.queryAll(
      "SELECT data_json FROM tasks WHERE status IN ('queued', 'running', 'fixing', 'reviewing')",
    );
    return rows.map((r) => JSON.parse(String(r.data_json)) as TaskRecord);
  }

  getMaxTaskLogSeq(taskId: string): number {
    const rows = this.queryAll('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_logs WHERE task_id = ?', [
      taskId,
    ]);
    return Number(rows[0]?.max_seq ?? 0);
  }

  appendTaskLog(
    taskId: string,
    stream: TaskLogEntry['stream'],
    text: string,
    ts = new Date().toISOString(),
  ): TaskLogEntry {
    const seq = this.getMaxTaskLogSeq(taskId) + 1;
    this.run(
      'INSERT INTO task_logs (task_id, seq, ts, stream, text) VALUES (?, ?, ?, ?, ?)',
      [taskId, seq, ts, stream, text],
    );
    return { seq, timestamp: ts, stream, text };
  }

  appendTaskLogsBatch(items: TaskLogBatchItem[], maxLogsPerTask = 20_000): void {
    if (items.length === 0) return;
    this.transaction(() => {
      const insert = this.db.prepare(
        'INSERT INTO task_logs (task_id, seq, ts, stream, text) VALUES (?, ?, ?, ?, ?)',
      );
      const maxSeqByTask = new Map<string, number>();
      for (const item of items) {
        insert.run(item.taskId, item.seq, item.ts, item.stream, item.text);
        const prev = maxSeqByTask.get(item.taskId) ?? 0;
        if (item.seq > prev) maxSeqByTask.set(item.taskId, item.seq);
      }

      if (maxLogsPerTask > 0) {
        const pruneStmt = this.db.prepare(
          'DELETE FROM task_logs WHERE task_id = ? AND seq <= ?',
        );
        for (const [taskId, latestSeq] of maxSeqByTask.entries()) {
          if (latestSeq > maxLogsPerTask) {
            pruneStmt.run(taskId, latestSeq - maxLogsPerTask);
          }
        }
      }
    });
  }

  getTaskLogs(
    taskId: string,
    afterSeq = 0,
    limit = 200,
  ): { logs: TaskLogEntry[]; nextAfter: number; hasMore: boolean } {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const safeAfter = Math.max(0, Math.trunc(afterSeq));
    const rows = this.queryAll(
      'SELECT seq, ts, stream, text FROM task_logs WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
      [taskId, safeAfter, safeLimit + 1],
    );
    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const logs: TaskLogEntry[] = slice.map((r) => ({
      seq: Number(r.seq),
      timestamp: String(r.ts),
      stream: String(r.stream) as TaskLogEntry['stream'],
      text: String(r.text),
    }));
    const nextAfter = logs.length > 0 ? (logs[logs.length - 1].seq ?? safeAfter) : safeAfter;
    return { logs, nextAfter, hasMore };
  }

  getRecentTaskLogs(taskId: string, limit = 100): TaskLogEntry[] {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = this.queryAll(
      'SELECT seq, ts, stream, text FROM task_logs WHERE task_id = ? ORDER BY seq DESC LIMIT ?',
      [taskId, safeLimit],
    );
    return rows.reverse().map((r) => ({
      seq: Number(r.seq),
      timestamp: String(r.ts),
      stream: String(r.stream) as TaskLogEntry['stream'],
      text: String(r.text),
    }));
  }

  getWatcherOffset(filePath: string): WatcherOffsetRecord | null {
    const rows = this.queryAll(
      'SELECT file_path, offset, size, mtime_ms, file_id, updated_at FROM watcher_offsets WHERE file_path = ?',
      [filePath],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      filePath: String(r.file_path),
      offset: Number(r.offset),
      size: Number(r.size),
      mtimeMs: Number(r.mtime_ms),
      fileId: r.file_id === null || r.file_id === undefined ? null : String(r.file_id),
      updatedAt: String(r.updated_at),
    };
  }

  upsertWatcherOffset(record: WatcherOffsetRecord): void {
    this.run(
      'INSERT OR REPLACE INTO watcher_offsets (file_path, offset, size, mtime_ms, file_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        record.filePath,
        record.offset,
        record.size,
        record.mtimeMs,
        record.fileId,
        record.updatedAt,
      ],
    );
  }

  upsertApproval(approval: ApprovalRequest): ApprovalRequest {
    this.run(
      'INSERT OR REPLACE INTO approvals (id, status, created_at, data_json) VALUES (?, ?, ?, ?)',
      [approval.id, approval.status, approval.createdAt, JSON.stringify(approval)],
    );
    return approval;
  }

  getApproval(id: string): ApprovalRequest | null {
    const rows = this.queryAll('SELECT data_json FROM approvals WHERE id = ?', [id]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].data_json)) as ApprovalRequest;
  }

  listApprovals(status?: ApprovalRequest['status']): ApprovalRequest[] {
    const rows = status
      ? this.queryAll('SELECT data_json FROM approvals WHERE status = ? ORDER BY created_at DESC', [
          status,
        ])
      : this.queryAll('SELECT data_json FROM approvals ORDER BY created_at DESC');
    return rows.map((r) => JSON.parse(String(r.data_json)) as ApprovalRequest);
  }

  recordApprovalAudit(entry: ApprovalAuditEntry): ApprovalAuditEntry {
    this.run(
      'INSERT INTO approval_audit_log (id, approval_id, decision, resolved_by, resolved_scope, resolved_device_id, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        entry.id,
        entry.approvalId,
        entry.decision,
        entry.resolvedBy,
        entry.resolvedScope,
        entry.resolvedDeviceId,
        entry.resolvedAt,
      ],
    );
    return entry;
  }

  listApprovalAudits(approvalId?: string): ApprovalAuditEntry[] {
    const rows = approvalId
      ? this.queryAll(
          'SELECT id, approval_id, decision, resolved_by, resolved_scope, resolved_device_id, resolved_at FROM approval_audit_log WHERE approval_id = ? ORDER BY resolved_at DESC',
          [approvalId],
        )
      : this.queryAll(
          'SELECT id, approval_id, decision, resolved_by, resolved_scope, resolved_device_id, resolved_at FROM approval_audit_log ORDER BY resolved_at DESC',
        );
    return rows.map((r) => ({
      id: String(r.id),
      approvalId: String(r.approval_id),
      decision: String(r.decision) as 'approved' | 'rejected',
      resolvedBy: String(r.resolved_by),
      resolvedScope: String(r.resolved_scope) as 'admin' | 'remote',
      resolvedDeviceId: r.resolved_device_id ? String(r.resolved_device_id) : null,
      resolvedAt: String(r.resolved_at),
    }));
  }

  listConversations(): Conversation[] {
    return this.queryAll(
      'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM conversations ORDER BY updated_at DESC, rowid DESC',
    ) as unknown as Conversation[];
  }

  getConversation(id: string): Conversation | undefined {
    return this.db.prepare(
      'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM conversations WHERE id = ?',
    ).get(id) as unknown as Conversation | undefined;
  }

  defaultConversationId(): string {
    const row = this.db.prepare('SELECT id FROM conversations ORDER BY (id = ?) DESC, rowid LIMIT 1')
      .get(DEFAULT_CONVERSATION_ID);
    return String(row?.id ?? DEFAULT_CONVERSATION_ID);
  }

  createConversation(title = NEW_CONVERSATION_TITLE): Conversation {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.run('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, title, now, now]);
    return { id, title, createdAt: now, updatedAt: now };
  }

  renameConversation(id: string, title: string): Conversation | undefined {
    this.run('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?', [title, new Date().toISOString(), id]);
    return this.getConversation(id);
  }

  deleteConversation(id: string): 'deleted' | 'missing' | 'last' {
    return this.transaction(() => {
      if (!this.getConversation(id)) return 'missing';
      if (Number(this.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()?.count) === 1) return 'last';
      this.clearConversationData(id);
      this.run('DELETE FROM conversations WHERE id = ?', [id]);
      return 'deleted';
    });
  }

  addChatMessage(msg: ChatMessage): ChatMessage {
    const conversationId = msg.conversationId ?? this.defaultConversationId();
    const message = { ...msg, conversationId };
    return this.transaction(() => {
      if (!this.getConversation(conversationId)) return message;
      if (msg.role === 'user') {
        const title = [...msg.content.trim().replace(/\s+/g, ' ')].slice(0, 40).join('');
        if (title) {
          this.run(
            `UPDATE conversations SET title = ? WHERE id = ? AND title = ?
              AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE conversation_id = ? AND json_extract(data_json, '$.role') = 'user')`,
            [title, conversationId, NEW_CONVERSATION_TITLE, conversationId],
          );
        }
      }
      this.run(
        `INSERT INTO chat_messages (id, created_at, data_json, conversation_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at,
           data_json = excluded.data_json, conversation_id = excluded.conversation_id`,
        [msg.id, msg.createdAt, JSON.stringify(message), conversationId],
      );
      this.run('UPDATE conversations SET updated_at = ? WHERE id = ?', [new Date().toISOString(), conversationId]);
      return message;
    });
  }

  clearConversationData(conversationId: string): void {
    this.run('DELETE FROM chat_messages WHERE conversation_id = ?', [conversationId]);
    const suffix = `:${conversationId}`;
    this.run("DELETE FROM kv_store WHERE key GLOB 'lead_session_id:*:*' AND substr(key, -length(?)) = ?", [suffix, suffix]);
    this.run("DELETE FROM kv_store WHERE key GLOB 'lead_compacted_summary:*' AND substr(key, -length(?)) = ?", [suffix, suffix]);
    if (conversationId === DEFAULT_CONVERSATION_ID) {
      this.run("DELETE FROM kv_store WHERE key GLOB 'lead_session_id:*' AND key NOT GLOB 'lead_session_id:*:*'");
    }
  }

  getChatMessage(id: string): ChatMessage | undefined {
    const [row] = this.queryAll('SELECT data_json, conversation_id FROM chat_messages WHERE id = ?', [id]);
    if (!row || typeof row.conversation_id !== 'string') return undefined;
    return { ...(JSON.parse(String(row.data_json)) as ChatMessage), conversationId: row.conversation_id };
  }

  listChatMessages(limit = 200, beforeId?: string, conversationId = this.defaultConversationId()): ChatMessage[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    let rows: RowRecord[];
    if (beforeId) {
      const cursor = this.queryAll('SELECT created_at FROM chat_messages WHERE id = ? AND conversation_id = ?', [beforeId, conversationId]);
      if (cursor.length > 0) {
        const cursorTs = String(cursor[0].created_at);
        rows = this.queryAll(
          'SELECT data_json FROM chat_messages WHERE conversation_id = ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?',
          [conversationId, cursorTs, beforeId, safeLimit],
        );
      } else {
        rows = [];
      }
    } else {
      rows = this.queryAll(
        'SELECT data_json FROM chat_messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        [conversationId, safeLimit],
      );
    }
    return rows.reverse().map((r) => ({ ...(JSON.parse(String(r.data_json)) as ChatMessage), conversationId }));
  }

  searchChatMessages(query: string, limit = 30): ChatSearchMatch[] {
    const q = query.trim().slice(0, 200);
    if (!q || q.includes('\0')) return [];
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.min(100, Math.trunc(limit))) : 30;
    // Trigrams need at least three characters. Quote MATCH phrases so punctuation is literal.
    const useFts = this.chatSearchFts && [...q].length >= 3;
    const predicate = useFts
      ? 'm.rowid IN (SELECT rowid FROM chat_messages_fts WHERE chat_messages_fts MATCH ?)'
      : "json_extract(m.data_json, '$.content') LIKE ? ESCAPE '!'";
    const term = useFts ? `"${q.replaceAll('"', '""')}"` : `%${q.replace(/[!%_]/g, '!$&')}%`;
    const rows = this.queryAll(
      `SELECT m.conversation_id AS conversationId, c.title AS conversationTitle, m.id AS messageId,
         json_extract(m.data_json, '$.role') AS role, json_extract(m.data_json, '$.content') AS content,
         m.created_at AS createdAt
       FROM chat_messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE ${predicate} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
      [term, safeLimit],
    ) as unknown as Array<Omit<ChatSearchMatch, 'snippet'> & { content: string }>;
    const literal = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    return rows.map(({ content: rawContent, ...match }) => {
      const content = String(rawContent ?? '');
      const index = Math.max(0, content.search(literal));
      const start = Math.max(0, index - 50);
      const end = index + q.length + 100;
      const snippet = `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
      return { ...match, snippet };
    });
  }

  upsertWorktree(record: WorktreeRecord): WorktreeRecord {
    this.run(
      'INSERT OR REPLACE INTO worktrees (task_id, repo_path, worktree_path, branch_name, base_commit, base_strategy, status, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        record.taskId,
        record.repoPath,
        record.worktreePath,
        record.branchName,
        record.baseCommit,
        record.baseStrategy,
        record.status,
        record.createdAt,
        record.completedAt,
      ],
    );
    return record;
  }

  getWorktree(taskId: string): WorktreeRecord | null {
    const rows = this.queryAll(
      'SELECT task_id, repo_path, worktree_path, branch_name, base_commit, base_strategy, status, created_at, completed_at FROM worktrees WHERE task_id = ?',
      [taskId],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      taskId: String(r.task_id),
      repoPath: String(r.repo_path),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      baseStrategy: (String(r.base_strategy) === 'snapshot' ? 'snapshot' : 'head') as WorktreeBaseStrategy,
      status: String(r.status) as WorktreeRecord['status'],
      createdAt: String(r.created_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
  }

  listWorktrees(status?: WorktreeRecord['status']): WorktreeRecord[] {
    const rows = status
      ? this.queryAll(
          'SELECT task_id, repo_path, worktree_path, branch_name, base_commit, base_strategy, status, created_at, completed_at FROM worktrees WHERE status = ? ORDER BY created_at DESC',
          [status],
        )
      : this.queryAll(
          'SELECT task_id, repo_path, worktree_path, branch_name, base_commit, base_strategy, status, created_at, completed_at FROM worktrees ORDER BY created_at DESC',
        );
    return rows.map((r) => ({
      taskId: String(r.task_id),
      repoPath: String(r.repo_path),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommit: String(r.base_commit),
      baseStrategy: (String(r.base_strategy) === 'snapshot' ? 'snapshot' : 'head') as WorktreeBaseStrategy,
      status: String(r.status) as WorktreeRecord['status'],
      createdAt: String(r.created_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    }));
  }

  deleteWorktree(taskId: string): void {
    this.run('DELETE FROM worktrees WHERE task_id = ?', [taskId]);
  }

  recordAudit(
    input: Omit<AuditLogEntry, 'id' | 'createdAt' | 'targetId'> & {
      id?: string;
      createdAt?: string;
      targetId?: string | null;
    },
  ): AuditLogEntry {
    const entry: AuditLogEntry = {
      id: input.id ?? crypto.randomUUID(),
      action: input.action,
      actor: input.actor,
      scope: input.scope,
      deviceId: input.deviceId,
      targetId: input.targetId ?? null,
      details: input.details,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    this.run(
      'INSERT INTO audit_log (id, action, actor, scope, device_id, target_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        entry.id,
        entry.action,
        entry.actor,
        entry.scope,
        entry.deviceId,
        entry.targetId,
        JSON.stringify(entry.details),
        entry.createdAt,
      ],
    );
    return entry;
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.queryAll(
      'SELECT id, action, actor, scope, device_id, target_id, details_json, created_at FROM audit_log ORDER BY created_at DESC LIMIT ?',
      [safeLimit],
    );
    return rows.map((r) => ({
      id: String(r.id),
      action: String(r.action),
      actor: String(r.actor),
      scope: String(r.scope) as AuditLogEntry['scope'],
      deviceId: r.device_id ? String(r.device_id) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      details: JSON.parse(String(r.details_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  upsertPushSubscription(sub: PushSubscriptionRecord): void {
    this.run(
      'INSERT OR REPLACE INTO push_subscriptions (endpoint, p256dh, auth, device_id, created_at) VALUES (?, ?, ?, ?, ?)',
      [sub.endpoint, sub.p256dh, sub.auth, sub.deviceId, sub.createdAt],
    );
  }

  listPushSubscriptions(): PushSubscriptionRecord[] {
    const rows = this.queryAll(
      'SELECT endpoint, p256dh, auth, device_id, created_at FROM push_subscriptions ORDER BY created_at DESC',
    );
    return rows.map((r) => ({
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
      deviceId: r.device_id ? String(r.device_id) : null,
      createdAt: String(r.created_at),
    }));
  }

  deletePushSubscription(endpoint: string): void {
    this.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
  }

  upsertPairedDevice(device: PairedDevice): PairedDevice {
    this.run(
      'INSERT OR REPLACE INTO paired_devices (id, revoked, created_at, data_json) VALUES (?, ?, ?, ?)',
      [device.id, device.revoked ? 1 : 0, device.createdAt, JSON.stringify(device)],
    );
    return device;
  }

  getPairedDevice(id: string): PairedDevice | null {
    const rows = this.queryAll('SELECT data_json FROM paired_devices WHERE id = ?', [id]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].data_json)) as PairedDevice;
  }

  listPairedDevices(): PairedDevice[] {
    const rows = this.queryAll('SELECT data_json FROM paired_devices ORDER BY created_at DESC');
    return rows.map((r) => JSON.parse(String(r.data_json)) as PairedDevice);
  }

  getAuthLockout(lockKey: string): AuthLockoutRecord | null {
    const rows = this.queryAll(
      'SELECT lock_key, failures, lockout_level, locked_until_ms, window_start_ms, updated_at FROM auth_lockouts WHERE lock_key = ?',
      [lockKey],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      lockKey: String(r.lock_key),
      failures: Number(r.failures),
      lockoutLevel: Number(r.lockout_level),
      lockedUntilMs: Number(r.locked_until_ms),
      windowStartMs: Number(r.window_start_ms),
      updatedAt: String(r.updated_at),
    };
  }

  upsertAuthLockout(record: AuthLockoutRecord): AuthLockoutRecord {
    this.run(
      'INSERT OR REPLACE INTO auth_lockouts (lock_key, failures, lockout_level, locked_until_ms, window_start_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        record.lockKey,
        record.failures,
        record.lockoutLevel,
        record.lockedUntilMs,
        record.windowStartMs,
        record.updatedAt,
      ],
    );
    return record;
  }

  deleteAuthLockout(lockKey: string): void {
    this.run('DELETE FROM auth_lockouts WHERE lock_key = ?', [lockKey]);
  }

  upsertRefreshToken(record: RefreshTokenRecord): RefreshTokenRecord {
    this.run(
      'INSERT OR REPLACE INTO refresh_tokens (device_id, token_hash, created_at, expires_at, revoked) VALUES (?, ?, ?, ?, ?)',
      [
        record.deviceId,
        record.tokenHash,
        record.createdAt,
        record.expiresAt,
        record.revoked ? 1 : 0,
      ],
    );
    return record;
  }

  getRefreshTokenByHash(tokenHash: string): RefreshTokenRecord | null {
    const rows = this.queryAll(
      'SELECT device_id, token_hash, created_at, expires_at, revoked FROM refresh_tokens WHERE token_hash = ?',
      [tokenHash],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      deviceId: String(r.device_id),
      tokenHash: String(r.token_hash),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      revoked: Number(r.revoked) === 1,
    };
  }

  revokeRefreshTokensForDevice(deviceId: string): void {
    this.run('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ?', [deviceId]);
  }
}
