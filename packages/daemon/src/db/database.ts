import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { Database as SqlJsDatabase, SqlValue } from 'sql.js';
import {
  AgentProfile,
  ApprovalRequest,
  ChatMessage,
  HubSettings,
  PairedDevice,
  QuotaDelta,
  QuotaSnapshot,
  TaskRecord,
  createDefaultProfiles,
  createDefaultSettings,
} from '@agenthub/shared';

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

async function loadSqlJsConfig(): Promise<Parameters<typeof initSqlJs>[0]> {
  try {
    const sea = await import('node:sea');
    if (sea.isSea()) {
      const raw = sea.getRawAsset('sql-wasm.wasm');
      if (raw instanceof ArrayBuffer) return { wasmBinary: raw };
    }
  } catch {
    // Running outside Node SEA
  }
  return undefined;
}

export class AgentHubDatabase {
  private db!: SqlJsDatabase;
  private filePath: string | null;

  private constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  static async create(filePath: string | null = null): Promise<AgentHubDatabase> {
    const instance = new AgentHubDatabase(filePath);
    const SQL = await initSqlJs(await loadSqlJsConfig());
    if (filePath && fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath);
      instance.db = new SQL.Database(data);
    } else {
      instance.db = new SQL.Database();
    }
    instance.migrate();
    instance.seedDefaultsIfEmpty();
    instance.persist();
    return instance;
  }

  private migrate(): void {
    this.db.run(`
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

  private seedDefaultsIfEmpty(): void {
    const existingProfiles = this.listProfiles();
    if (existingProfiles.length === 0) {
      for (const profile of createDefaultProfiles()) {
        this.upsertProfile(profile);
      }
    }
    const existingSettings = this.getKv<HubSettings>('hub_settings');
    if (!existingSettings) {
      this.setKv('hub_settings', createDefaultSettings());
    }
  }

  persist(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const data = this.db.export();
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, this.filePath);
  }

  close(): void {
    this.persist();
    this.db.close();
  }

  private queryAll(sql: string, params: SqlValue[] = []): Record<string, SqlValue>[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows: Record<string, SqlValue>[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  getKv<T>(key: string): T | null {
    const rows = this.queryAll('SELECT value_json FROM kv_store WHERE key = ?', [key]);
    if (rows.length === 0) return null;
    return JSON.parse(String(rows[0].value_json)) as T;
  }

  setKv<T>(key: string, value: T): void {
    this.db.run(
      'INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)',
      [key, JSON.stringify(value), new Date().toISOString()],
    );
    this.persist();
  }

  getSettings(): HubSettings {
    const defaults = createDefaultSettings();
    const stored = this.getKv<Partial<HubSettings>>('hub_settings');
    if (!stored) return defaults;
    return {
      ...defaults,
      ...stored,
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
    this.db.run(
      'INSERT OR REPLACE INTO agent_profiles (id, data_json, updated_at) VALUES (?, ?, ?)',
      [profile.id, JSON.stringify(profile), new Date().toISOString()],
    );
    this.persist();
    return profile;
  }

  deleteProfile(id: string): boolean {
    const existed = this.getProfile(id) !== null;
    this.db.run('DELETE FROM agent_profiles WHERE id = ?', [id]);
    this.persist();
    return existed;
  }

  saveQuotaSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
    const id = snapshot.id ?? `qs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const record: QuotaSnapshot = { ...snapshot, id };
    this.db.run(
      'INSERT OR REPLACE INTO quota_snapshots (id, agent_id, source, captured_at, data_json) VALUES (?, ?, ?, ?, ?)',
      [id, record.agentId, record.source, record.capturedAt, JSON.stringify(record)],
    );
    this.persist();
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
      : this.queryAll(
          'SELECT data_json FROM quota_snapshots ORDER BY captured_at DESC LIMIT ?',
          [limit],
        );
    return rows.map((r) => JSON.parse(String(r.data_json)) as QuotaSnapshot);
  }

  saveQuotaDelta(delta: QuotaDelta): QuotaDelta {
    this.db.run(
      'INSERT OR REPLACE INTO quota_deltas (task_id, agent_id, computed_at, data_json) VALUES (?, ?, ?, ?)',
      [delta.taskId, delta.agentId, delta.computedAt, JSON.stringify(delta)],
    );
    this.persist();
    return delta;
  }

  listQuotaDeltas(limit = 50): QuotaDelta[] {
    const rows = this.queryAll(
      'SELECT data_json FROM quota_deltas ORDER BY computed_at DESC LIMIT ?',
      [limit],
    );
    return rows.map((r) => JSON.parse(String(r.data_json)) as QuotaDelta);
  }

  upsertTask(task: TaskRecord): TaskRecord {
    this.db.run(
      'INSERT OR REPLACE INTO tasks (id, status, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?)',
      [task.id, task.status, task.createdAt, task.updatedAt, JSON.stringify(task)],
    );
    this.persist();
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
    const rows = this.queryAll("SELECT data_json FROM tasks WHERE status IN ('running', 'fixing', 'reviewing')");
    return rows.map((r) => JSON.parse(String(r.data_json)) as TaskRecord);
  }

  upsertApproval(approval: ApprovalRequest): ApprovalRequest {
    this.db.run(
      'INSERT OR REPLACE INTO approvals (id, status, created_at, data_json) VALUES (?, ?, ?, ?)',
      [approval.id, approval.status, approval.createdAt, JSON.stringify(approval)],
    );
    this.persist();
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
    this.db.run(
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
    this.persist();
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

  addChatMessage(msg: ChatMessage): ChatMessage {
    this.db.run(
      'INSERT OR REPLACE INTO chat_messages (id, created_at, data_json) VALUES (?, ?, ?)',
      [msg.id, msg.createdAt, JSON.stringify(msg)],
    );
    this.persist();
    return msg;
  }

  listChatMessages(limit = 200): ChatMessage[] {
    const rows = this.queryAll(
      'SELECT data_json FROM chat_messages ORDER BY created_at ASC LIMIT ?',
      [limit],
    );
    return rows.map((r) => JSON.parse(String(r.data_json)) as ChatMessage);
  }

  upsertPairedDevice(device: PairedDevice): PairedDevice {
    this.db.run(
      'INSERT OR REPLACE INTO paired_devices (id, revoked, created_at, data_json) VALUES (?, ?, ?, ?)',
      [device.id, device.revoked ? 1 : 0, device.createdAt, JSON.stringify(device)],
    );
    this.persist();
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
    this.db.run(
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
    this.persist();
    return record;
  }

  deleteAuthLockout(lockKey: string): void {
    this.db.run('DELETE FROM auth_lockouts WHERE lock_key = ?', [lockKey]);
    this.persist();
  }

  upsertRefreshToken(record: RefreshTokenRecord): RefreshTokenRecord {
    this.db.run(
      'INSERT OR REPLACE INTO refresh_tokens (device_id, token_hash, created_at, expires_at, revoked) VALUES (?, ?, ?, ?, ?)',
      [
        record.deviceId,
        record.tokenHash,
        record.createdAt,
        record.expiresAt,
        record.revoked ? 1 : 0,
      ],
    );
    this.persist();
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
    this.db.run('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ?', [deviceId]);
    this.persist();
  }
}
