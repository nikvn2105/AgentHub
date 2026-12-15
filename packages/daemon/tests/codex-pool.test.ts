import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  QuotaSnapshot,
  createDefaultProfiles,
  resolveCodexHomePath,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../src/db/database.js';
import { buildIsolatedEnv } from '../src/agents/adapters.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';

function makeSnapshot(
  agentId: string,
  usedPct: number,
  resetsAt: string | null = null,
  status: QuotaSnapshot['status'] = 'ok',
): QuotaSnapshot {
  return {
    agentId,
    source: 'pre_check',
    capturedAt: new Date().toISOString(),
    windows: [
      {
        label: '5h',
        usedPct,
        remainingPct: Math.max(0, 100 - usedPct),
        resetsAt,
      },
    ],
    primaryUsedPct: usedPct,
    primaryRemainingPct: Math.max(0, 100 - usedPct),
    resetsAt,
    tokenUsage: {
      inputTokens: 0,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
    },
    status,
  };
}

describe('CodexPoolManager & CODEX_HOME Isolation', () => {
  let db: AgentHubDatabase;
  let pool: CodexPoolManager;

  beforeEach(async () => {
    db = await AgentHubDatabase.create(null);
    pool = new CodexPoolManager(db);
  });

  afterEach(() => {
    db.close();
  });

  it('creates 5 isolated Codex profiles with distinct CODEX_HOME paths on Windows and Linux', () => {
    const winPath = resolveCodexHomePath('codex-3', 'win32', {
      LOCALAPPDATA: 'C:\\Users\\NiK\\AppData\\Local',
    });
    expect(winPath).toBe('C:\\Users\\NiK\\AppData\\Local\\AgentHub\\profiles\\codex-3');

    const linuxPath = resolveCodexHomePath('codex-2', 'linux', {
      HOME: '/home/nik',
    });
    expect(linuxPath).toBe('/home/nik/.local/share/agenthub/profiles/codex-2');

    const defaults = createDefaultProfiles('linux', { HOME: '/home/nik' });
    const codexHomes = new Set(
      defaults.filter((p) => p.provider === 'codex').map((p) => p.codexHome),
    );
    expect(codexHomes.size).toBe(5);

    const p1 = defaults.find((p) => p.id === 'codex-1')!;
    const p2 = defaults.find((p) => p.id === 'codex-2')!;
    const env1 = buildIsolatedEnv(p1, { PATH: '/usr/bin' });
    const env2 = buildIsolatedEnv(p2, { PATH: '/usr/bin' });
    expect(env1.CODEX_HOME).toBe('/home/nik/.local/share/agenthub/profiles/codex-1');
    expect(env2.CODEX_HOME).toBe('/home/nik/.local/share/agenthub/profiles/codex-2');
    expect(env1.CODEX_HOME).not.toBe(env2.CODEX_HOME);
  });

  it('selects highest remaining account with highest_remaining strategy', () => {
    const snaps = new Map<string, QuotaSnapshot>([
      ['codex-1', makeSnapshot('codex-1', 60)],
      ['codex-2', makeSnapshot('codex-2', 15)],
      ['codex-3', makeSnapshot('codex-3', 45)],
      ['codex-4', makeSnapshot('codex-4', 80)],
      ['codex-5', makeSnapshot('codex-5', 30)],
    ]);

    const res = pool.selectAccount(snaps, {
      strategy: 'highest_remaining',
      quotaThresholdPct: 90,
      autoCooldownOn429: true,
    });
    expect(res?.profile.id).toBe('codex-2');
  });

  it('selects soonest resetting account with soonest_reset strategy', () => {
    const snaps = new Map<string, QuotaSnapshot>([
      ['codex-1', makeSnapshot('codex-1', 40, '2026-12-15T18:00:00.000Z')],
      ['codex-2', makeSnapshot('codex-2', 20, '2026-12-15T12:00:00.000Z')],
      ['codex-3', makeSnapshot('codex-3', 10, '2026-12-15T15:00:00.000Z')],
      ['codex-4', makeSnapshot('codex-4', 50, '2026-12-15T20:00:00.000Z')],
      ['codex-5', makeSnapshot('codex-5', 30, '2026-12-15T16:00:00.000Z')],
    ]);

    const res = pool.selectAccount(snaps, {
      strategy: 'soonest_reset',
      quotaThresholdPct: 90,
      autoCooldownOn429: true,
    });
    expect(res?.profile.id).toBe('codex-2');
  });

  it('rotates deterministically with round_robin strategy', () => {
    const snaps = new Map<string, QuotaSnapshot>();
    const cfg = {
      strategy: 'round_robin' as const,
      quotaThresholdPct: 90,
      autoCooldownOn429: true,
    };
    const picked: string[] = [];
    for (let i = 0; i < 6; i++) {
      picked.push(pool.selectAccount(snaps, cfg)!.profile.id);
    }
    expect(picked).toEqual([
      'codex-1',
      'codex-2',
      'codex-3',
      'codex-4',
      'codex-5',
      'codex-1',
    ]);
  });

  it('automatically marks Cooldown when quota >= threshold or on 429 and fails over', () => {
    const futureReset = new Date(Date.now() + 3600_000).toISOString();
    const snaps = new Map<string, QuotaSnapshot>([
      ['codex-1', makeSnapshot('codex-1', 92, futureReset)], // >= 90% threshold -> cooldown
      ['codex-2', makeSnapshot('codex-2', 50, futureReset, 'rate_limited')], // 429 -> cooldown
      ['codex-3', makeSnapshot('codex-3', 40, futureReset)],
      ['codex-4', makeSnapshot('codex-4', 70, futureReset)],
      ['codex-5', makeSnapshot('codex-5', 65, futureReset)],
    ]);

    const res = pool.selectAccount(snaps, {
      strategy: 'highest_remaining',
      quotaThresholdPct: 90,
      autoCooldownOn429: true,
    });
    expect(res?.profile.id).toBe('codex-3');

    const p1 = db.getProfile('codex-1')!;
    const p2 = db.getProfile('codex-2')!;
    expect(p1.cooldownUntil).toBe(futureReset);
    expect(p2.cooldownUntil).toBe(futureReset);

    // After reset time passes, cooldowns clear automatically
    const afterReset = new Date(Date.now() + 7200_000);
    const cleared = pool.clearExpiredCooldowns(afterReset);
    expect(cleared.length).toBe(2);
    expect(db.getProfile('codex-1')?.cooldownUntil).toBeNull();
  });
});
