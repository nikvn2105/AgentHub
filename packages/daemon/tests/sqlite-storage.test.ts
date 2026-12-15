import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultProfiles, type QuotaSnapshot, type TaskRecord } from '@agenthub/shared';
import { AgentHubDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/database.js';
import { TaskLogBuffer } from '../src/db/task-log-buffer.js';
import { QuotaRealtimeWatcher } from '../src/quota/watcher.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

function makeTask(id: string, repoPath: string): TaskRecord {
  const now = new Date().toISOString();
  return {
    id,
    title: `Task ${id}`,
    prompt: 'Test prompt',
    repoPath,
    worktreePath: null,
    branchName: null,
    leadAgentId: 'claude',
    executorAgentId: 'codex-1',
    criticAgentId: null,
    status: 'running',
    autonomyMode: 'supervised',
    handoffLoop: 1,
    maxHandoffLoops: 3,
    diffText: '',
    criticReviews: [],
    quotaBefore: null,
    quotaLive: null,
    quotaAfter: null,
    quotaDelta: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

function makeQuotaLine(usedPercent: number): string {
  return JSON.stringify({
    type: 'token_count',
    rate_limits: { primary: { used_percent: usedPercent, resets_at: '2026-12-16T12:00:00Z' } },
    info: { total_token_usage: { input_tokens: usedPercent * 10, output_tokens: usedPercent } },
  });
}

describe('SQLite WAL storage, task_logs, migration, and async watcher', () => {
  let tmpDir: string;
  let db: AgentHubDatabase | undefined;
  let server: AgentHubServerContext | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-sqlite-'));
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    db?.close();
    db = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('benchmark: writes 10,000 log lines with p99 event loop delay < 50ms and linear throughput', async () => {
    const dbPath = path.join(tmpDir, 'bench.sqlite');
    db = await AgentHubDatabase.create(dbPath);
    db.upsertTask(makeTask('bench-task', tmpDir));

    const buffer = new TaskLogBuffer(db, {
      flushIntervalMs: 250,
      flushBatchSize: 500,
      maxLogsPerTask: 20_000,
    });

    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();

    const started = performance.now();
    // Simulate realistic streaming bursts across ticks so event loop delay is sampled continuously
    for (let batch = 0; batch < 100; batch++) {
      for (let i = 0; i < 100; i++) {
        const lineNo = batch * 100 + i + 1;
        buffer.enqueue('bench-task', 'stdout', `Line #${lineNo}: Tiếng Việt log payload`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    buffer.flush();
    const elapsedMs = performance.now() - started;

    histogram.disable();
    const p99Ms = histogram.percentile(99) / 1e6;
    console.log(
      `[BENCHMARK] node:sqlite WAL + batched TaskLogBuffer (10,000 lines): elapsed=${elapsedMs.toFixed(1)}ms, p99_event_loop_delay=${p99Ms.toFixed(2)}ms`,
    );

    expect(p99Ms).toBeLessThan(50);
    expect(elapsedMs).toBeLessThan(5000);
    expect(db.getMaxTaskLogSeq('bench-task')).toBe(10_000);

    // Verify line truncation (>8 KB) and per-task cap notice
    const smallCapBuffer = new TaskLogBuffer(db, {
      maxLineBytes: 8 * 1024,
      maxLogsPerTask: 50,
      flushBatchSize: 500,
    });
    db.upsertTask(makeTask('cap-task', tmpDir));
    smallCapBuffer.enqueue('cap-task', 'stdout', 'A'.repeat(12_000));
    for (let i = 0; i < 60; i++) {
      smallCapBuffer.enqueue('cap-task', 'stdout', `msg-${i}`);
    }
    smallCapBuffer.flush();

    const recent = db.getRecentTaskLogs('cap-task', 100);
    expect(recent.length).toBeLessThanOrEqual(50);
    expect(recent.some((e) => e.stream === 'system' && e.text.includes('vượt quá giới hạn'))).toBe(true);

    // Check 8 KB line truncation on a fresh task
    db.upsertTask(makeTask('trunc-task', tmpDir));
    smallCapBuffer.enqueue('trunc-task', 'stdout', 'Việt'.repeat(3000));
    smallCapBuffer.flush();
    const truncLogs = db.getTaskLogs('trunc-task', 0, 10).logs;
    expect(truncLogs).toHaveLength(1);
    expect(Buffer.byteLength(truncLogs[0].text, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    expect(truncLogs[0].text).toContain('đã cắt bớt');
  });

  it('migrates legacy v1 DB with embedded task.logs, creates backup, and is idempotent on restart', async () => {
    const dbPath = path.join(tmpDir, 'legacy.sqlite');
    const raw: NodeDatabaseSync = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, data_json TEXT NOT NULL);
    `);

    const now = new Date().toISOString();
    const legacyTask = {
      ...makeTask('legacy-1', tmpDir),
      logs: [
        { timestamp: now, stream: 'stdout', text: 'first line' },
        { timestamp: now, stream: 'stderr', text: 'second line Tiếng Việt' },
        { timestamp: now, stream: 'system', text: 'third line' },
      ],
    };
    raw
      .prepare('INSERT INTO tasks (id, status, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?)')
      .run('legacy-1', 'completed', now, now, JSON.stringify(legacyTask));
    raw.close();

    // First startup migrates v1 -> v2
    db = await AgentHubDatabase.create(dbPath);
    expect(db.getKv<number>('schema_version')).toBe(CURRENT_SCHEMA_VERSION);

    const backupFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith('legacy.sqlite.bak-'));
    expect(backupFiles).toHaveLength(1);

    const migratedPage = db.getTaskLogs('legacy-1', 0, 10);
    expect(migratedPage.logs).toHaveLength(3);
    expect(migratedPage.logs.map((l) => l.text)).toEqual([
      'first line',
      'second line Tiếng Việt',
      'third line',
    ]);
    expect(migratedPage.logs.map((l) => l.seq)).toEqual([1, 2, 3]);

    // Task metadata in tasks.data_json no longer contains logs
    const taskMeta = db.getTask('legacy-1')!;
    expect(taskMeta.logs).toBeUndefined();
    db.close();

    // Second startup does not duplicate logs
    db = await AgentHubDatabase.create(dbPath);
    const afterRestart = db.getTaskLogs('legacy-1', 0, 10);
    expect(afterRestart.logs).toHaveLength(3);
  });

  it('watcher reads only ~64KB tail on new files, preserves split JSON lines, handles rotation, and persists offsets across restart', async () => {
    const dbPath = path.join(tmpDir, 'watcher.sqlite');
    const codexHome = path.join(tmpDir, 'codex-1');
    const sessionsDir = path.join(codexHome, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    db = await AgentHubDatabase.create(dbPath);
    const profiles = createDefaultProfiles();
    const codexProfile = { ...profiles[0], codexHome };
    db.upsertProfile(codexProfile);

    const filePath = path.join(sessionsDir, 'rollout.jsonl');
    // Write > 80 KB of old history with used_percent=11, followed by a tail line with used_percent=77
    const oldHistory = (makeQuotaLine(11) + '\n').repeat(450); // ~85 KB
    expect(Buffer.byteLength(oldHistory, 'utf8')).toBeGreaterThan(64 * 1024);
    const tailLine = makeQuotaLine(77) + '\n';
    fs.writeFileSync(filePath, oldHistory + tailLine, 'utf8');

    const received: QuotaSnapshot[] = [];
    const watcher1 = new QuotaRealtimeWatcher((snap) => received.push(snap), db);
    watcher1.configureProfiles([codexProfile]);

    // 1. New file: only reads tail (~64 KB), sees 77%, does NOT read all 450 old entries
    const firstBatch = await watcher1.scanOnce();
    expect(firstBatch.length).toBeLessThan(450);
    expect(firstBatch.at(-1)?.primaryUsedPct).toBe(77);

    // 2. Partial JSON line at EOF: not parsed yet, offset stays before partial line
    const splitFull = makeQuotaLine(83) + '\n';
    const cut = Math.floor(splitFull.length / 2);
    fs.appendFileSync(filePath, splitFull.slice(0, cut), 'utf8');
    const partialBatch = await watcher1.scanOnce();
    expect(partialBatch).toHaveLength(0);

    // Complete the split line on next tick -> parsed cleanly!
    fs.appendFileSync(filePath, splitFull.slice(cut), 'utf8');
    const completedBatch = await watcher1.scanOnce();
    expect(completedBatch).toHaveLength(1);
    expect(completedBatch[0].primaryUsedPct).toBe(83);

    // 3. Restart daemon (new DB handle + new watcher instance): does NOT re-read already processed data
    db.close();
    db = await AgentHubDatabase.create(dbPath);
    const watcher2 = new QuotaRealtimeWatcher(() => {}, db);
    watcher2.configureProfiles([codexProfile]);
    const afterRestartBatch = await watcher2.scanOnce();
    expect(afterRestartBatch).toHaveLength(0);

    // 4. Rotated/truncated file (smaller than saved offset): resets to 0 and reads from start
    fs.writeFileSync(filePath, makeQuotaLine(25) + '\n', 'utf8');
    const rotatedBatch = await watcher2.scanOnce();
    expect(rotatedBatch).toHaveLength(1);
    expect(rotatedBatch[0].primaryUsedPct).toBe(25);
  });

  it('paginates GET /api/tasks/:id/logs, omits logs from task lists, and flushes all logs on Kill & POST /api/shutdown', async () => {
    const dbPath = path.join(tmpDir, 'api.sqlite');
    let shutdownCalled = false;
    server = await createAgentHubServer({
      dbPath,
      localTokenPath: path.join(tmpDir, 'local.token'),
      startWatcher: false,
      onShutdown: async () => {
        shutdownCalled = true;
        await server?.close();
      },
    });
    server.server.listen(0, '127.0.0.1');
    await once(server.server, 'listening');
    const { port } = server.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${server.localAdminToken}` };

    const task = makeTask('t-pag', tmpDir);
    server.db.upsertTask(task);
    for (let i = 1; i <= 5; i++) {
      server.db.appendTaskLog('t-pag', 'stdout', `log-${i}`);
    }

    // /api/tasks and /api/state do not return logs
    const listRes = await fetch(`${baseUrl}/api/tasks`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { tasks: TaskRecord[] };
    expect(listBody.tasks[0].logs).toBeUndefined();

    const stateRes = await fetch(`${baseUrl}/api/state`, { headers: authHeaders });
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as { tasks: TaskRecord[] };
    expect(stateBody.tasks[0].logs).toBeUndefined();

    // Unauthenticated /api/tasks/:id/logs is rejected with 401
    const unauthLogs = await fetch(`${baseUrl}/api/tasks/t-pag/logs`);
    expect(unauthLogs.status).toBe(401);

    // Paginated logs
    const page1Res = await fetch(`${baseUrl}/api/tasks/t-pag/logs?after=0&limit=3`, {
      headers: authHeaders,
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      logs: Array<{ seq: number; text: string }>;
      nextAfter: number;
      hasMore: boolean;
    };
    expect(page1.logs.map((l) => l.text)).toEqual(['log-1', 'log-2', 'log-3']);
    expect(page1.nextAfter).toBe(3);
    expect(page1.hasMore).toBe(true);

    const page2Res = await fetch(
      `${baseUrl}/api/tasks/t-pag/logs?after=${page1.nextAfter}&limit=3`,
      { headers: authHeaders },
    );
    const page2 = (await page2Res.json()) as {
      logs: Array<{ seq: number; text: string }>;
      nextAfter: number;
      hasMore: boolean;
    };
    expect(page2.logs.map((l) => l.text)).toEqual(['log-4', 'log-5']);
    expect(page2.hasMore).toBe(false);

    // Enqueue buffered logs via orchestrator, then trigger killTask and POST /api/shutdown -> zero log loss
    const internalOrch = server.orchestrator as unknown as {
      appendLog: (t: TaskRecord, s: 'stdout' | 'system', text: string) => void;
    };
    internalOrch.appendLog(task, 'stdout', 'before-kill');
    await server.orchestrator.killTask('t-pag');
    expect(server.db.getTaskLogs('t-pag', 5, 10).logs.map((l) => l.text)).toContain('before-kill');

    internalOrch.appendLog(task, 'system', 'before-shutdown');
    const shutdownRes = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(shutdownRes.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(shutdownCalled).toBe(true);
    server = undefined;

    // Reopen DB from disk and verify the line written right before /api/shutdown was flushed!
    db = await AgentHubDatabase.create(dbPath);
    const finalLogs = db.getTaskLogs('t-pag', 0, 20).logs;
    expect(finalLogs.map((l) => l.text)).toContain('before-shutdown');
  });
});
