import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { AgentHubDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/database.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import {
  computeQuotaDelta,
  detectRateLimitOnExit,
  detectStructuredRateLimit,
  evaluateSnapshotConfidence,
  parseClaudeStreamLine,
  parseCodexRolloutLine,
  parseStreamOrJsonlLine,
} from '../src/quota/parsers.js';
import { HybridQuotaEngine } from '../src/quota/quota-engine.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
const fixturesDir = fileURLToPath(new URL('../test/fixtures/quota/', import.meta.url));

describe('Quota Engine, Real Fixtures, 429 Detection & Probe Migration', () => {
  let db: AgentHubDatabase;
  let pool: CodexPoolManager;
  let tmpDir: string;

  beforeEach(async () => {
    db = await AgentHubDatabase.create(null);
    pool = new CodexPoolManager(db);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses real Codex rollout fixture (primary 5h + secondary 7d) and returns null for unrelated lines', () => {
    const lines = fs
      .readFileSync(path.join(fixturesDir, 'codex-rollout-real.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);

    // Line 0: session_meta -> null
    expect(parseCodexRolloutLine('codex-1', lines[0], null)).toBeNull();

    // Line 1: real event_msg/token_count -> exact primary & secondary windows + cached_input_tokens
    const snap = parseCodexRolloutLine('codex-1', lines[1], null);
    expect(snap).not.toBeNull();
    expect(snap!.status).toBe('ok');
    expect(snap!.source).toBe('rollout_file');
    expect(snap!.confidence).toBe('high');
    expect(snap!.observedAt).toBe('2026-12-15T12:02:19.039Z');
    expect(snap!.primary).toEqual({
      label: '5h',
      usedPct: 8,
      remainingPct: 92,
      windowMinutes: 300,
      resetsAt: new Date(1797352151 * 1000).toISOString(),
    });
    expect(snap!.secondary).toEqual({
      label: '7d',
      usedPct: 14,
      remainingPct: 86,
      windowMinutes: 10080,
      resetsAt: new Date(1797660900 * 1000).toISOString(),
    });
    expect(snap!.primaryUsedPct).toBe(8);
    expect(snap!.secondaryUsedPct).toBe(14);
    expect(snap!.tokenUsage.inputTokens).toBe(7980519);
    expect(snap!.tokenUsage.cacheReadInputTokens).toBe(7850813);
    expect(snap!.tokenUsage.outputTokens).toBe(19010);

    // Line 2: assistant response_item mentioning "rate limiter" and "429 tests passed" -> null & NOT rate limited
    expect(parseCodexRolloutLine('codex-1', lines[2], snap)).toBeNull();
    expect(detectStructuredRateLimit('codex', lines[2]).rateLimited).toBe(false);
  });

  it('parses Claude stream-json rate_limit_event and result usage fixtures', () => {
    const lines = fs
      .readFileSync(path.join(fixturesDir, 'claude-stream-rate-limit.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);

    const warnSnap = parseClaudeStreamLine('claude', lines[0], null);
    expect(warnSnap?.status).toBe('ok');
    expect(warnSnap?.primaryUsedPct).toBe(85);
    expect(warnSnap?.primaryRemainingPct).toBe(15);
    expect(detectStructuredRateLimit('claude', lines[0]).rateLimited).toBe(false);

    const rejectedSnap = parseClaudeStreamLine('claude', lines[1], warnSnap);
    expect(rejectedSnap?.status).toBe('rate_limited');
    expect(rejectedSnap?.secondaryUsedPct).toBe(100);
    expect(detectStructuredRateLimit('claude', lines[1]).rateLimited).toBe(true);

    const resultSnap = parseClaudeStreamLine('claude', lines[2], warnSnap);
    expect(resultSnap?.tokenUsage.inputTokens).toBe(3000);
    expect(resultSnap?.tokenUsage.cacheReadInputTokens).toBe(8000);
    expect(resultSnap?.tokenUsage.totalCostUsd).toBe(0.18);
  });

  it('detects 429 only on verified structured events / fatal exit lines and ignores false-positive prose', () => {
    const rlLines = fs
      .readFileSync(path.join(fixturesDir, 'codex-rate-limit-events.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);

    // Positive: structured JSON error events & 100% token_count
    expect(detectStructuredRateLimit('codex', rlLines[0]).rateLimited).toBe(true);
    expect(detectStructuredRateLimit('codex', rlLines[1]).rateLimited).toBe(true);
    expect(detectStructuredRateLimit('codex', rlLines[2]).rateLimited).toBe(true);

    // Positive: non-zero exit + verified Codex fatal stderr
    expect(
      detectRateLimitOnExit(
        'codex',
        1,
        ['ERROR: exceeded retry limit, last status: 429 Too Many Requests'],
        null,
      ).rateLimited,
    ).toBe(true);

    // Negative: normal prose / code / test output containing "rate limiter", "429", "100%"
    const falsePositives = [
      'Implementing rate limiter middleware in Express',
      'PASS tests/rate-limit.test.ts — 429 tests passed (100% coverage)',
      'Error: quota exceeded in mock test case',
      '{"type":"item.completed","text":"Fixed HTTP 429 rate_limit retry bug"}',
    ];
    for (const line of falsePositives) {
      expect(detectStructuredRateLimit('codex', line).rateLimited).toBe(false);
      expect(parseStreamOrJsonlLine('codex-1', line, null)).toBeNull();
    }
    expect(detectRateLimitOnExit('codex', 0, falsePositives, null).rateLimited).toBe(false);
    expect(detectRateLimitOnExit('codex', 1, falsePositives, null).rateLimited).toBe(false);
  });

  it('degrades snapshot confidence when stale (>30 min) or past resetsAt', () => {
    const lines = fs
      .readFileSync(path.join(fixturesDir, 'codex-rollout-real.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);
    const snap = parseCodexRolloutLine('codex-1', lines[1], null)!;

    // 5 minutes after observedAt -> high confidence
    expect(evaluateSnapshotConfidence(snap, new Date('2026-12-15T12:07:00.000Z'), 30)).toBe('high');
    // 45 minutes after observedAt -> low confidence
    expect(evaluateSnapshotConfidence(snap, new Date('2026-12-15T12:47:00.000Z'), 30)).toBe('low');
    // Past resetsAt -> low confidence
    expect(
      evaluateSnapshotConfidence(snap, new Date(1797352151 * 1000 + 60_000), 10_000),
    ).toBe('low');
  });

  it('Layer 1/3 uses rollout watcher without running invalid CLI probes and computes delta accurately', async () => {
    let probeCalls = 0;
    const engine = new HybridQuotaEngine(db, pool, async () => {
      probeCalls += 1;
      return { stdout: '', stderr: 'should not be called', exitCode: 2 };
    });

    const codexHome = path.join(tmpDir, 'codex-1');
    const sessionsDir = path.join(codexHome, 'sessions', '2026');
    fs.mkdirSync(sessionsDir, { recursive: true });
    db.upsertProfile({ ...db.getProfile('codex-1')!, codexHome });
    engine.refreshWatcherTargets(path.join(tmpDir, 'claude-logs'));

    // Before any rollout exists -> unknown, zero CLI probe calls
    const initial = await engine.preCheck('codex-1');
    expect(initial.status).toBe('unknown');
    expect(initial.primaryUsedPct).toBeNull();
    expect(probeCalls).toBe(0);

    // Rollout file appears -> watcher reads it, preCheck & postCheckAndComputeDelta use rollout snapshots
    const rolloutFile = path.join(sessionsDir, 'rollout-1.jsonl');
    const realLines = fs
      .readFileSync(path.join(fixturesDir, 'codex-rollout-real.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);
    fs.writeFileSync(rolloutFile, realLines[1] + '\n', 'utf8');

    const before = await engine.preCheck('codex-1', { forceRefresh: true });
    expect(before.primaryUsedPct).toBe(8);
    expect(before.secondaryUsedPct).toBe(14);
    expect(probeCalls).toBe(0);

    // Simulate second rollout event after task runs (used_percent 8% -> 15%)
    const afterObj = JSON.parse(realLines[1]) as Record<string, any>;
    afterObj.payload.rate_limits.primary.used_percent = 15;
    afterObj.payload.info.total_token_usage.input_tokens = 8_000_000;
    fs.appendFileSync(rolloutFile, JSON.stringify(afterObj) + '\n', 'utf8');

    const { after, delta } = await engine.postCheckAndComputeDelta('task-1', 'codex-1', before);
    expect(after.primaryUsedPct).toBe(15);
    expect(delta.deltaUsedPct).toBe(7);
    expect(delta.deltaInputTokens).toBe(8_000_000 - 7_980_519);
    expect(probeCalls).toBe(0);

    // Direct computeQuotaDelta with unknown before -> deltaUsedPct is null
    const unknownDelta = computeQuotaDelta('task-u', initial, after);
    expect(unknownDelta.deltaUsedPct).toBeNull();
  });

  it('migrates legacy profiles with "codex usage", "agy status", "claude /usage" to empty probe command', async () => {
    const dbPath = path.join(tmpDir, 'legacy-probes.sqlite');
    const raw: NodeDatabaseSync = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE agent_profiles (id TEXT PRIMARY KEY, data_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    const now = new Date().toISOString();
    raw
      .prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('schema_version', '2', now);
    const legacyProfiles = [
      { id: 'codex-1', name: 'Codex #1', provider: 'codex', enabled: true, poolGroup: 'codex-pool', cliCommand: 'codex', cliArgs: ['exec'], quotaProbeCommand: 'codex usage' },
      { id: 'agy', name: 'AGY', provider: 'agy', enabled: true, poolGroup: null, cliCommand: 'agy', cliArgs: [], quotaProbeCommand: 'agy status' },
      { id: 'claude', name: 'Claude', provider: 'claude', enabled: true, poolGroup: null, cliCommand: 'claude', cliArgs: ['-p'], quotaProbeCommand: 'claude /usage' },
    ];
    for (const p of legacyProfiles) {
      raw
        .prepare('INSERT INTO agent_profiles (id, data_json, updated_at) VALUES (?, ?, ?)')
        .run(p.id, JSON.stringify(p), now);
    }
    raw.close();

    const migratedDb = await AgentHubDatabase.create(dbPath);
    try {
      expect(migratedDb.getKv<number>('schema_version')).toBe(CURRENT_SCHEMA_VERSION);
      expect(migratedDb.getProfile('codex-1')?.quotaProbeCommand).toBe('');
      expect(migratedDb.getProfile('agy')?.quotaProbeCommand).toBe('');
      expect(migratedDb.getProfile('claude')?.quotaProbeCommand).toBe('');
    } finally {
      migratedDb.close();
    }
  });
});
