import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentHubDatabase } from '../src/db/database.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import {
  computeQuotaDelta,
  parseAgyStatusOutput,
  parseClaudeUsageOutput,
  parseCodexUsageOutput,
  parseStreamOrJsonlLine,
} from '../src/quota/parsers.js';
import { HybridQuotaEngine, ProbeCommandExecutor } from '../src/quota/quota-engine.js';

describe('3-Layer Hybrid Quota Engine & Parsers', () => {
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

  it('parses codex usage, agy status, and Claude ANSI PTY /usage outputs accurately', () => {
    const now = new Date('2026-12-15T10:00:00.000Z');

    const codexSnap = parseCodexUsageOutput(
      'codex-1',
      '5h limit: 35% used (65% left) resets in 2h 30m\nWeekly limit: 18% used',
      'pre_check',
      now,
    );
    expect(codexSnap.primaryUsedPct).toBe(35);
    expect(codexSnap.primaryRemainingPct).toBe(65);
    expect(codexSnap.windows.length).toBe(2);
    expect(codexSnap.resetsAt).toBe('2026-12-15T12:30:00.000Z');

    const agySnap = parseAgyStatusOutput(
      'agy',
      'Quota: 28% used\nTokens: 12,400\nTotal cost: $0.45\nReset: 2026-12-15T18:00:00Z',
      'pre_check',
      now,
    );
    expect(agySnap.primaryUsedPct).toBe(28);
    expect(agySnap.tokenUsage.inputTokens).toBe(12400);
    expect(agySnap.tokenUsage.totalCostUsd).toBe(0.45);
    expect(agySnap.resetsAt).toBe('2026-12-15T18:00:00.000Z');

    const claudeSnap = parseClaudeUsageOutput(
      'claude',
      '\x1b[32mCurrent session: 42% used · Resets in 1h 15m\x1b[0m\nTotal cost: $1.25',
      'pre_check',
      now,
    );
    expect(claudeSnap.primaryUsedPct).toBe(42);
    expect(claudeSnap.primaryRemainingPct).toBe(58);
    expect(claudeSnap.tokenUsage.totalCostUsd).toBe(1.25);
    expect(claudeSnap.resetsAt).toBe('2026-12-15T11:15:00.000Z');
  });

  it('Layer 1 pre-check caches probes within TTL and refreshes on forceRefresh', async () => {
    let probeCalls = 0;
    const executor: ProbeCommandExecutor = async (profile) => {
      probeCalls += 1;
      return {
        stdout: `5h limit: ${probeCalls * 10}% used resets in 3h`,
        stderr: '',
        exitCode: 0,
      };
    };

    const engine = new HybridQuotaEngine(db, pool, executor);
    const first = await engine.preCheck('codex-1');
    const second = await engine.preCheck('codex-1'); // cache hit
    const third = await engine.preCheck('codex-1', { forceRefresh: true });

    expect(probeCalls).toBe(2);
    expect(first.primaryUsedPct).toBe(10);
    expect(second.primaryUsedPct).toBe(10);
    expect(third.primaryUsedPct).toBe(20);
  });

  it('Layer 2 watcher reads $CODEX_HOME/sessions/*.jsonl and live stream usage lines', async () => {
    const codexHome = path.join(tmpDir, 'codex-1');
    const sessionsDir = path.join(codexHome, 'sessions', '2026');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const profile = db.getProfile('codex-1')!;
    db.upsertProfile({ ...profile, codexHome });

    const received: number[] = [];
    const engine = new HybridQuotaEngine(db, pool);
    engine.onQuotaUpdate((snap) => received.push(snap.primaryUsedPct));
    engine.refreshWatcherTargets(path.join(tmpDir, 'claude-logs'));

    const jsonlFile = path.join(sessionsDir, 'session-1.jsonl');
    fs.writeFileSync(
      jsonlFile,
      JSON.stringify({
        type: 'token_count',
        rate_limits: { primary: { used_percent: 54, resets_at: '2026-12-15T16:00:00Z' } },
        info: {
          total_token_usage: {
            input_tokens: 4500,
            cache_read_input_tokens: 1200,
            output_tokens: 900,
          },
        },
      }) + '\n',
    );

    const emitted = await engine.watcher.scanOnce();
    expect(emitted.length).toBe(1);
    expect(emitted[0].primaryUsedPct).toBe(54);
    expect(emitted[0].tokenUsage.inputTokens).toBe(4500);
    expect(received).toContain(54);

    // Live Claude stream-json line
    const live = engine.ingestLiveLine(
      'claude',
      JSON.stringify({
        type: 'result',
        usage: {
          input_tokens: 3000,
          cache_read_input_tokens: 8000,
          output_tokens: 650,
        },
        total_cost_usd: 0.18,
      }),
    );
    expect(live?.tokenUsage.inputTokens).toBe(3000);
    expect(live?.tokenUsage.cacheReadInputTokens).toBe(8000);
    expect(live?.tokenUsage.outputTokens).toBe(650);
    expect(live?.tokenUsage.totalCostUsd).toBe(0.18);
  });

  it('Layer 3 post-check computes exact after - before delta and persists to SQLite', async () => {
    let callCount = 0;
    const executor: ProbeCommandExecutor = async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          stdout: JSON.stringify({
            used_pct: 20,
            input_tokens: 1000,
            cache_read_input_tokens: 500,
            output_tokens: 200,
            total_cost_usd: 0.1,
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          used_pct: 32.5,
          input_tokens: 4200,
          cache_read_input_tokens: 2500,
          output_tokens: 1100,
          total_cost_usd: 0.34,
        }),
        stderr: '',
        exitCode: 0,
      };
    };

    const engine = new HybridQuotaEngine(db, pool, executor);
    const before = await engine.preCheck('codex-1', { forceRefresh: true });
    const { delta } = await engine.postCheckAndComputeDelta('task_delta_1', 'codex-1', before);

    expect(delta.deltaUsedPct).toBe(12.5);
    expect(delta.deltaInputTokens).toBe(3200);
    expect(delta.deltaCacheReadTokens).toBe(2000);
    expect(delta.deltaOutputTokens).toBe(900);
    expect(delta.deltaCostUsd).toBe(0.24);

    const persisted = db.listQuotaDeltas();
    expect(persisted.length).toBe(1);
    expect(persisted[0].taskId).toBe('task_delta_1');

    // Also verify pure computeQuotaDelta helper directly
    const direct = computeQuotaDelta('t2', before, delta.after);
    expect(direct.deltaUsedPct).toBe(12.5);

    // Rate limit text detection
    const rl = parseStreamOrJsonlLine('codex-1', 'Error 429: Too Many Requests resets in 45m', before);
    expect(rl?.status).toBe('rate_limited');
  });
});
