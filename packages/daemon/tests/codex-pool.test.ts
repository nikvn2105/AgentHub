import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  QuotaSnapshot,
  QuotaWindow,
  createDefaultProfiles,
  resolveCodexHomePath,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../src/db/database.js';
import { buildIsolatedEnv } from '../src/agents/adapters.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import { createUnknownSnapshot } from '../src/quota/parsers.js';

function makeWindow(
  label: string,
  usedPct: number,
  windowMinutes: number,
  resetsAt: string | null,
): QuotaWindow {
  return {
    label,
    usedPct,
    remainingPct: Math.max(0, 100 - usedPct),
    windowMinutes,
    resetsAt,
  };
}

function makeSnapshot(
  agentId: string,
  primaryUsedPct: number,
  secondaryUsedPct: number | null = null,
  options: {
    primaryReset?: string | null;
    secondaryReset?: string | null;
    status?: QuotaSnapshot['status'];
    observedAt?: string;
    confidence?: QuotaSnapshot['confidence'];
  } = {},
): QuotaSnapshot {
  const observedAt = options.observedAt ?? new Date().toISOString();
  const primary = makeWindow('5h', primaryUsedPct, 300, options.primaryReset ?? null);
  const secondary =
    secondaryUsedPct !== null
      ? makeWindow('7d', secondaryUsedPct, 10080, options.secondaryReset ?? null)
      : null;
  const windows = secondary ? [primary, secondary] : [primary];
  return {
    agentId,
    source: 'rollout_file',
    confidence: options.confidence ?? 'high',
    observedAt,
    capturedAt: observedAt,
    windows,
    primary,
    secondary,
    primaryUsedPct,
    primaryRemainingPct: primary.remainingPct,
    secondaryUsedPct,
    secondaryRemainingPct: secondary ? secondary.remainingPct : null,
    resetsAt: primary.resetsAt ?? secondary?.resetsAt ?? null,
    tokenUsage: {
      inputTokens: 0,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
    },
    status: options.status ?? 'ok',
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

  it('creates 5 isolated Codex profiles with distinct CODEX_HOME paths and no invalid probe commands', () => {
    const winPath = resolveCodexHomePath('codex-3', 'win32', {
      LOCALAPPDATA: 'C:\\Users\\NiK\\AppData\\Local',
    });
    expect(winPath).toBe('C:\\Users\\NiK\\AppData\\Local\\AgentHub\\profiles\\codex-3');

    const linuxPath = resolveCodexHomePath('codex-2', 'linux', {
      HOME: '/home/nik',
    });
    expect(linuxPath).toBe('/home/nik/.local/share/agenthub/profiles/codex-2');

    const defaults = createDefaultProfiles('linux', { HOME: '/home/nik' });
    const codexProfiles = defaults.filter((p) => p.provider === 'codex');
    expect(new Set(codexProfiles.map((p) => p.codexHome)).size).toBe(5);
    for (const p of defaults) {
      expect(p.quotaProbeCommand).toBe('');
    }

    const p1 = defaults.find((p) => p.id === 'codex-1')!;
    const p2 = defaults.find((p) => p.id === 'codex-2')!;
    const env1 = buildIsolatedEnv(p1, { PATH: '/usr/bin' });
    const env2 = buildIsolatedEnv(p2, { PATH: '/usr/bin' });
    expect(env1.CODEX_HOME).not.toBe(env2.CODEX_HOME);
  });

  it('scores accounts by min(primaryRemaining, secondaryRemaining) and formats Vietnamese reason', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const fourMinAgo = new Date(now.getTime() - 4 * 60_000).toISOString();
    const futureReset = '2026-12-16T10:00:00.000Z';

    const snaps = new Map<string, QuotaSnapshot>([
      // 5h còn 80%, tuần còn 20% -> min = 20%
      ['codex-1', makeSnapshot('codex-1', 20, 80, { observedAt: fourMinAgo, primaryReset: futureReset })],
      // 5h còn 62%, tuần còn 40% -> min = 40% (highest!)
      ['codex-3', makeSnapshot('codex-3', 38, 60, { observedAt: fourMinAgo, primaryReset: futureReset })],
      // 5h còn 50%, tuần còn 35% -> min = 35%
      ['codex-4', makeSnapshot('codex-4', 50, 65, { observedAt: fourMinAgo, primaryReset: futureReset })],
    ]);

    const res = pool.selectAccount(
      snaps,
      { strategy: 'highest_remaining', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(res?.profile.id).toBe('codex-3');
    expect(res?.reason).toContain('codex-3');
    expect(res?.reason).toContain('5h còn 62%');
    expect(res?.reason).toContain('tuần còn 40%');
    expect(res?.reason).toContain('4 phút trước');
  });

  it.each([
    { remaining: 20, weeklyBinding: false, hours: 1 / 6, winner: 'codex-1' },
    { remaining: 20, weeklyBinding: true, hours: 1 / 6, winner: 'codex-1' },
    { remaining: 3, weeklyBinding: true, hours: 1 / 6, winner: 'codex-2' },
    { remaining: 20, weeklyBinding: true, hours: 48, winner: 'codex-2' },
    { remaining: 20, weeklyBinding: true, hours: null, winner: 'codex-2' },
  ])('picks $winner when the binding window has $remaining% left and resets in $hours h', ({ remaining, weeklyBinding, hours, winner }) => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const soon = hours === null ? null : new Date(now.getTime() + hours * 3_600_000).toISOString();
    const later = '2026-12-22T05:00:00.000Z';
    const snaps = new Map([
      ['codex-1', makeSnapshot('codex-1', weeklyBinding ? 5 : 100 - remaining, weeklyBinding ? 100 - remaining : 5, {
        observedAt: now.toISOString(),
        primaryReset: weeklyBinding ? '2026-12-16T05:10:00.000Z' : soon,
        secondaryReset: weeklyBinding ? soon : later,
      })],
      ['codex-2', makeSnapshot('codex-2', 5, 60, { observedAt: now.toISOString(), secondaryReset: later })],
    ]);
    const selected = pool.selectAccount(snaps, {
      strategy: 'highest_remaining', quotaThresholdPct: 99, autoCooldownOn429: true,
    }, now, { urgency: 'normal' });
    expect(selected?.profile.id).toBe(winner);
    if (winner === 'codex-1') expect(selected?.reason).toContain('cộng 24 điểm do quota sắp reset');
  });

  it('never lets unknown or error snapshots beat a trusted account with 50% remaining', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const snaps = new Map<string, QuotaSnapshot>([
      ['codex-1', createUnknownSnapshot('codex-1', 'none', now)],
      ['codex-2', { ...createUnknownSnapshot('codex-2', 'probe', now), status: 'error' }],
      ['codex-3', makeSnapshot('codex-3', 50, 50, { observedAt: now.toISOString() })],
      // codex-4 and codex-5 have no snapshot at all (null)
    ]);

    const res = pool.selectAccount(
      snaps,
      { strategy: 'highest_remaining', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(res?.profile.id).toBe('codex-3');
  });

  it('rejects weekly-exhausted accounts even when 5h window still has plenty left, cooling down until weekly resetsAt', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const reset5h = '2026-12-16T09:00:00.000Z';
    const resetWeekly = '2026-12-22T05:00:00.000Z';

    const snaps = new Map<string, QuotaSnapshot>([
      // 5h only 10% used (90% left), but weekly is 96% used (>= 95%)!
      [
        'codex-1',
        makeSnapshot('codex-1', 10, 96, {
          observedAt: now.toISOString(),
          primaryReset: reset5h,
          secondaryReset: resetWeekly,
        }),
      ],
      [
        'codex-2',
        makeSnapshot('codex-2', 45, 40, {
          observedAt: now.toISOString(),
          primaryReset: reset5h,
          secondaryReset: resetWeekly,
        }),
      ],
    ]);

    const res = pool.selectAccount(
      snaps,
      { strategy: 'highest_remaining', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(res?.profile.id).toBe('codex-2');
    expect(db.getProfile('codex-1')?.cooldownUntil).toBe(resetWeekly);
  });

  it('picks least-recently-used account when all eligible accounts are unknown', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    // Mark codex-1, 2, 4, 5 as recently used; codex-3 was used earliest (or never)
    db.upsertProfile({ ...db.getProfile('codex-1')!, lastUsedAt: '2026-12-16T04:50:00.000Z' });
    db.upsertProfile({ ...db.getProfile('codex-2')!, lastUsedAt: '2026-12-16T04:40:00.000Z' });
    db.upsertProfile({ ...db.getProfile('codex-3')!, lastUsedAt: null });
    db.upsertProfile({ ...db.getProfile('codex-4')!, lastUsedAt: '2026-12-16T04:30:00.000Z' });
    db.upsertProfile({ ...db.getProfile('codex-5')!, lastUsedAt: '2026-12-16T04:20:00.000Z' });

    const res = pool.selectAccount(
      new Map(),
      { strategy: 'highest_remaining', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(res?.profile.id).toBe('codex-3');
    expect(res?.reason).toContain('unknown');
  });

  it('returns clear error with earliest reset time when entire pool is exhausted', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const resets = [
      '2026-12-16T09:00:00.000Z',
      '2026-12-16T07:30:00.000Z', // earliest!
      '2026-12-16T10:00:00.000Z',
      '2026-12-16T08:15:00.000Z',
      '2026-12-16T11:00:00.000Z',
    ];
    const snaps = new Map<string, QuotaSnapshot>();
    for (let i = 1; i <= 5; i++) {
      snaps.set(
        `codex-${i}`,
        makeSnapshot(`codex-${i}`, 98, 50, {
          observedAt: now.toISOString(),
          primaryReset: resets[i - 1],
        }),
      );
    }

    const outcome = pool.selectAccountOrExplain(
      snaps,
      { strategy: 'highest_remaining', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(outcome.selected).toBeNull();
    expect(outcome.earliestResetAt).toBe('2026-12-16T07:30:00.000Z');
    expect(outcome.error).toContain('2026-12-16T07:30:00.000Z');
  });

  it('keeps a rate-limited account in cooldown until both exhausted windows have reset', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const primaryReset = '2026-12-16T09:00:00.000Z';
    const secondaryReset = '2026-12-16T06:00:00.000Z';
    const snap = makeSnapshot('codex-1', 100, 100, {
      observedAt: now.toISOString(), primaryReset, secondaryReset, status: 'rate_limited',
    });
    const config = db.getSettings().codexPool;
    pool.evaluateQuotaForCooldown('codex-1', snap, config, now);
    pool.handleRateLimit429('codex-1', secondaryReset, config, now);
    expect(db.getProfile('codex-1')?.cooldownUntil).toBe(primaryReset);
  });

  it('supports soonest_reset and round_robin among trusted accounts and clears expired cooldowns', () => {
    const now = new Date('2026-12-16T05:00:00.000Z');
    const snaps = new Map<string, QuotaSnapshot>([
      ['codex-1', makeSnapshot('codex-1', 40, 20, { observedAt: now.toISOString(), primaryReset: '2026-12-16T10:00:00.000Z' })],
      ['codex-2', makeSnapshot('codex-2', 20, 20, { observedAt: now.toISOString(), primaryReset: '2026-12-16T06:30:00.000Z' })],
      ['codex-3', makeSnapshot('codex-3', 30, 20, { observedAt: now.toISOString(), primaryReset: '2026-12-16T08:00:00.000Z' })],
    ]);

    const soonest = pool.selectAccount(
      snaps,
      { strategy: 'soonest_reset', quotaThresholdPct: 95, autoCooldownOn429: true },
      now,
    );
    expect(soonest?.profile.id).toBe('codex-2');

    const rrCfg = { strategy: 'round_robin' as const, quotaThresholdPct: 95, autoCooldownOn429: true };
    const picked = [
      pool.selectAccount(snaps, rrCfg, now)!.profile.id,
      pool.selectAccount(snaps, rrCfg, now)!.profile.id,
      pool.selectAccount(snaps, rrCfg, now)!.profile.id,
      pool.selectAccount(snaps, rrCfg, now)!.profile.id,
    ];
    expect(picked).toEqual(['codex-1', 'codex-2', 'codex-3', 'codex-1']);

    // Cooldown clears after reset passes
    pool.markCooldown('codex-1', '2026-12-16T06:00:00.000Z', '429', 30, now);
    expect(pool.isInCooldown(db.getProfile('codex-1')!, now)).toBe(true);
    const cleared = pool.clearExpiredCooldowns(new Date('2026-12-16T06:01:00.000Z'));
    expect(cleared.map((p) => p.id)).toContain('codex-1');
  });
});
