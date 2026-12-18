import {
  AgentProfile,
  CodexPoolConfig,
  QuotaConfidence,
  QuotaSnapshot,
  TaskUrgency,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import {
  DEFAULT_STALE_SNAPSHOT_MINUTES,
  evaluateSnapshotConfidence,
  withoutExpiredQuotaWindows,
} from '../quota/parsers.js';

export interface PoolSelectionResult {
  profile: AgentProfile;
  snapshot: QuotaSnapshot | null;
  reason: string;
}

export interface PoolSelectionOutcome {
  selected: PoolSelectionResult | null;
  earliestResetAt: string | null;
  error?: string;
}

export interface SmartSelectOptions {
  urgency?: TaskUrgency;
  activeTasksByAccount?: ReadonlyMap<string, number>;
  excludeAccountIds?: ReadonlySet<string>;
  estimatedCostPct?: number;
}

const URGENCY_MULTIPLIER: Record<TaskUrgency, number> = {
  low: 0.8,
  normal: 1.0,
  high: 1.25,
};

export function computeSmartAccountScore(
  remainingPct: number,
  urgency: TaskUrgency = 'normal',
  activeTasksOnAccount = 0,
  resetBonus = 0,
): number {
  const raw = remainingPct * URGENCY_MULTIPLIER[urgency] - activeTasksOnAccount * 25 + resetBonus;
  return Math.round(raw * 100) / 100;
}

export function computeEffectiveRemainingPct(snapshot: QuotaSnapshot | null): number | null {
  if (!snapshot) return null;
  const vals = [snapshot.primaryRemainingPct, snapshot.secondaryRemainingPct].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  if (vals.length === 0) return null;
  return Math.min(...vals);
}

function computeResetBonus(snapshot: QuotaSnapshot, remaining: number, now: Date): number {
  if (remaining <= 5) return 0;
  const bindingResets = [
    { remaining: snapshot.primaryRemainingPct, resetsAt: snapshot.primary?.resetsAt },
    { remaining: snapshot.secondaryRemainingPct, resetsAt: snapshot.secondary?.resetsAt },
  ].filter((window) => window.remaining === remaining);
  const weights = bindingResets.map(({ resetsAt }) => {
    const hours = (Date.parse(resetsAt ?? '') - now.getTime()) / 3_600_000;
    return hours > 0 ? Math.max(0, (48 - Math.max(1, hours)) / 47) : 0;
  });
  // Up to 24 points for 20% usable quota that would otherwise expire within an hour.
  return Math.round(Math.min(remaining / 20, 1) * 24 * Math.min(...weights) * 100) / 100;
}

function formatAgeVi(observedAt: string, now: Date): string {
  const ms = now.getTime() - Date.parse(observedAt);
  if (!Number.isFinite(ms) || ms < 60_000) return 'vừa cập nhật';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `dữ liệu ${mins} phút trước`;
  const hours = Math.round(mins / 60);
  return `dữ liệu ${hours} giờ trước`;
}

function formatSelectionReason(
  profile: AgentProfile,
  snapshot: QuotaSnapshot | null,
  confidence: QuotaConfidence,
  now: Date,
  resetBonus = 0,
): string {
  if (!snapshot || confidence === 'none') {
    return `${profile.id}: chưa có dữ liệu quota (unknown), chọn tài khoản lâu chưa dùng nhất`;
  }
  const parts: string[] = [];
  if (snapshot.primaryRemainingPct !== null) {
    parts.push(`5h còn ${Math.round(snapshot.primaryRemainingPct)}%`);
  }
  if (snapshot.secondaryRemainingPct !== null) {
    parts.push(`tuần còn ${Math.round(snapshot.secondaryRemainingPct)}%`);
  }
  if (resetBonus > 0) parts.push(`cộng ${resetBonus} điểm do quota sắp reset`);
  const age = formatAgeVi(snapshot.observedAt || snapshot.capturedAt, now);
  const suffix = confidence === 'low' ? `${age}, độ tin cậy thấp` : age;
  return `${profile.id}: ${parts.join(', ')}, ${suffix}`;
}

export class CodexPoolManager {
  private roundRobinCursor = 0;

  constructor(private readonly db: AgentHubDatabase) {}

  getPoolProfiles(): AgentProfile[] {
    return this.db
      .listProfiles()
      .filter((p) => p.poolGroup === 'codex-pool' && p.enabled);
  }

  isInCooldown(profile: AgentProfile, now = new Date()): boolean {
    if (!profile.cooldownUntil) return false;
    const until = Date.parse(profile.cooldownUntil);
    if (Number.isNaN(until)) return false;
    return until > now.getTime();
  }

  markCooldown(
    profileId: string,
    resetsAt: string | null,
    reason: string,
    fallbackMinutes = 30,
    now = new Date(),
  ): AgentProfile | null {
    const profile = this.db.getProfile(profileId);
    if (!profile) return null;
    const parsedReset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    const until =
      !Number.isNaN(parsedReset) && parsedReset > now.getTime()
        ? new Date(parsedReset).toISOString()
        : new Date(now.getTime() + fallbackMinutes * 60_000).toISOString();
    const updated: AgentProfile = {
      ...profile,
      cooldownUntil: until,
      cooldownReason: reason,
    };
    return this.db.upsertProfile(updated);
  }

  markUsed(profileId: string, now = new Date()): AgentProfile | null {
    const profile = this.db.getProfile(profileId);
    if (!profile) return null;
    return this.db.upsertProfile({ ...profile, lastUsedAt: now.toISOString() });
  }

  clearExpiredCooldowns(now = new Date()): AgentProfile[] {
    const cleared: AgentProfile[] = [];
    for (const profile of this.db.listProfiles()) {
      if (profile.cooldownUntil && !this.isInCooldown(profile, now)) {
        const updated: AgentProfile = {
          ...profile,
          cooldownUntil: null,
          cooldownReason: null,
        };
        this.db.upsertProfile(updated);
        cleared.push(updated);
      }
    }
    return cleared;
  }

  evaluateQuotaForCooldown(
    profileId: string,
    snapshot: QuotaSnapshot,
    poolConfig: CodexPoolConfig,
    now = new Date(),
  ): boolean {
    if (snapshot.status === 'unknown' || snapshot.status === 'error') {
      return false;
    }

    const threshold = poolConfig.quotaThresholdPct ?? 95;
    const rateLimited = snapshot.status === 'rate_limited' && poolConfig.autoCooldownOn429;
    const primaryExhausted =
      snapshot.primaryUsedPct !== null && snapshot.primaryUsedPct >= threshold;
    const secondaryExhausted =
      snapshot.secondaryUsedPct !== null && snapshot.secondaryUsedPct >= threshold;

    if (rateLimited || primaryExhausted || secondaryExhausted) {
      // Pick reset time of the exhausted window (prefer later reset if both exhausted)
      const resetCandidates: string[] = [];
      if (primaryExhausted && snapshot.primary?.resetsAt) {
        resetCandidates.push(snapshot.primary.resetsAt);
      }
      if (secondaryExhausted && snapshot.secondary?.resetsAt) {
        resetCandidates.push(snapshot.secondary.resetsAt);
      }
      const chosenReset =
        resetCandidates
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? snapshot.resetsAt;
      const reason = rateLimited
        ? 'HTTP 429 / Rate limited'
        : secondaryExhausted
          ? `Quota tuần ${snapshot.secondaryUsedPct!.toFixed(1)}% >= ngưỡng ${threshold}%`
          : `Quota 5h ${snapshot.primaryUsedPct!.toFixed(1)}% >= ngưỡng ${threshold}%`;
      this.markCooldown(profileId, chosenReset, reason, 30, now);
      return true;
    }
    return false;
  }

  handleRateLimit429(
    profileId: string,
    resetsAt: string | null = null,
    poolConfig?: CodexPoolConfig,
    now = new Date(),
  ): AgentProfile | null {
    const cfg = poolConfig ?? this.db.getSettings().codexPool;
    const profile = this.db.getProfile(profileId);
    if (!cfg.autoCooldownOn429 || !profile) return profile;
    const cooldownMs = Date.parse(profile.cooldownUntil ?? '');
    const resetMs = Date.parse(resetsAt ?? '');
    if (cooldownMs > now.getTime() && !(resetMs > cooldownMs)) {
      return profile;
    }
    return this.markCooldown(profileId, resetsAt, 'HTTP 429 Rate Limit', 30, now);
  }

  getEarliestCooldownReset(now = new Date()): string | null {
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const profile of this.getPoolProfiles()) {
      if (!profile.cooldownUntil) continue;
      const ms = Date.parse(profile.cooldownUntil);
      if (!Number.isNaN(ms) && ms > now.getTime() && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    return Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : null;
  }

  selectAccountOrExplain(
    snapshots: Map<string, QuotaSnapshot>,
    config?: CodexPoolConfig,
    now = new Date(),
    smartOptions?: SmartSelectOptions,
  ): PoolSelectionOutcome {
    const selected = this.selectAccount(snapshots, config, now, smartOptions);
    if (selected) {
      return { selected, earliestResetAt: null };
    }
    const earliestResetAt = this.getEarliestCooldownReset(now);
    const error = earliestResetAt
      ? `Tất cả tài khoản trong Codex Pool đều đã cạn quota hoặc đang Cooldown. Tài khoản sớm nhất sẽ reset lúc ${earliestResetAt}.`
      : 'Tất cả tài khoản trong Codex Pool đang bị vô hiệu hóa hoặc không khả dụng.';
    return { selected: null, earliestResetAt, error };
  }

  selectAccount(
    snapshots: Map<string, QuotaSnapshot>,
    config?: CodexPoolConfig,
    now = new Date(),
    smartOptions?: SmartSelectOptions,
  ): PoolSelectionResult | null {
    this.clearExpiredCooldowns(now);
    const poolCfg = config ?? this.db.getSettings().codexPool;
    const staleMinutes = poolCfg.staleSnapshotMinutes ?? DEFAULT_STALE_SNAPSHOT_MINUTES;
    const urgency: TaskUrgency = smartOptions?.urgency ?? 'normal';
    const activeMap = smartOptions?.activeTasksByAccount;
    const profiles = this.getPoolProfiles();
    if (profiles.length === 0) return null;

    type Candidate = {
      profile: AgentProfile;
      snapshot: QuotaSnapshot | null;
      confidence: QuotaConfidence;
      effectiveRemaining: number | null;
      activeCount: number;
      score: number;
      resetBonus: number;
    };

    const eligible: Candidate[] = [];
    for (const profile of profiles) {
      if (smartOptions?.excludeAccountIds?.has(profile.id) || this.isInCooldown(profile, now)) continue;
      const latest = snapshots.get(profile.id) ?? this.db.getLatestQuotaSnapshot(profile.id);
      const snap = latest && withoutExpiredQuotaWindows(latest, now);
      if (snap && this.evaluateQuotaForCooldown(profile.id, snap, poolCfg, now)) {
        continue;
      }
      const confidence = evaluateSnapshotConfidence(snap, now, staleMinutes);
      const effectiveRemaining = confidence === 'none' ? null : computeEffectiveRemainingPct(snap);
      const activeCount = activeMap?.get(profile.id) ?? 0;
      const resetBonus = snap && effectiveRemaining !== null ? computeResetBonus(snap, effectiveRemaining, now) : 0;
      const score =
        effectiveRemaining !== null
          ? computeSmartAccountScore(effectiveRemaining, urgency, activeCount, resetBonus)
          : -activeCount * 25;
      eligible.push({ profile, snapshot: snap, confidence, effectiveRemaining, activeCount, score, resetBonus });
    }

    if (eligible.length === 0) return null;

    const estimate = smartOptions?.estimatedCostPct;
    const estimateNote = estimate === undefined ? '' : ` • ước tính ~${Number(estimate.toFixed(1))}%/task`;
    let candidates = eligible;
    if (estimate !== undefined) {
      const affordable = eligible.filter((c) => c.effectiveRemaining !== null && c.effectiveRemaining >= estimate * 1.3);
      const unmeasured = eligible.filter((c) => c.effectiveRemaining === null);
      if (affordable.length > 0) candidates = affordable;
      else if (unmeasured.length > 0) candidates = unmeasured;
    }

    // Partition: trusted (high) -> stale (low) -> unknown (none)
    const trusted = candidates.filter((c) => c.confidence === 'high' && c.effectiveRemaining !== null);
    const stale = candidates.filter((c) => c.confidence === 'low' && c.effectiveRemaining !== null);
    const unknown = candidates.filter((c) => c.effectiveRemaining === null);

    // Unknown group: pick least-recently-used (tie-break by fewest active tasks)
    if (trusted.length === 0 && stale.length === 0) {
      const sortedUnknown = [...unknown].sort((a, b) => {
        if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
        const aUsed = a.profile.lastUsedAt ? Date.parse(a.profile.lastUsedAt) : 0;
        const bUsed = b.profile.lastUsedAt ? Date.parse(b.profile.lastUsedAt) : 0;
        if (aUsed !== bUsed) return aUsed - bUsed;
        return a.profile.id.localeCompare(b.profile.id);
      });
      const chosen = sortedUnknown[0];
      return {
        profile: chosen.profile,
        snapshot: chosen.snapshot,
        reason: formatSelectionReason(chosen.profile, chosen.snapshot, 'none', now) + estimateNote,
      };
    }

    let pool = trusted.length > 0 ? trusted : stale;

    // Optional backup account reservation: keep the highest-remaining idle account as reserve when >= 2 accounts exist and urgency !== 'high'
    let reserveNote = '';
    if (poolCfg.reserveBackupAccount && urgency !== 'high' && pool.length >= 2) {
      const byRemaining = [...pool].sort(
        (a, b) => (b.effectiveRemaining ?? -1) - (a.effectiveRemaining ?? -1),
      );
      const reservedId = byRemaining[0].profile.id;
      pool = pool.filter((c) => c.profile.id !== reservedId);
      reserveNote = ` (giữ ${reservedId} dự phòng)`;
    }

    if (poolCfg.strategy === 'round_robin') {
      const idx = this.roundRobinCursor % pool.length;
      this.roundRobinCursor = (this.roundRobinCursor + 1) % pool.length;
      const chosen = pool[idx];
      return {
        profile: chosen.profile,
        snapshot: chosen.snapshot,
        reason: `${formatSelectionReason(chosen.profile, chosen.snapshot, chosen.confidence, now)} [round_robin ${idx + 1}/${pool.length}]${reserveNote}${estimateNote}`,
      };
    }

    if (poolCfg.strategy === 'soonest_reset') {
      const sorted = [...pool].sort((a, b) => {
        const aTime = a.snapshot?.resetsAt ? Date.parse(a.snapshot.resetsAt) : Number.MAX_SAFE_INTEGER;
        const bTime = b.snapshot?.resetsAt ? Date.parse(b.snapshot.resetsAt) : Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        return b.score - a.score;
      });
      const chosen = sorted[0];
      return {
        profile: chosen.profile,
        snapshot: chosen.snapshot,
        reason: `${formatSelectionReason(chosen.profile, chosen.snapshot, chosen.confidence, now, chosen.resetBonus)} • điểm=${chosen.score}${reserveNote}${estimateNote}`,
      };
    }

    const sorted = [...pool].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.profile.id.localeCompare(b.profile.id);
    });
    const chosen = sorted[0];
    return {
      profile: chosen.profile,
      snapshot: chosen.snapshot,
      reason: `${formatSelectionReason(chosen.profile, chosen.snapshot, chosen.confidence, now, chosen.resetBonus)} • điểm=${chosen.score} (còn ${Math.round(chosen.effectiveRemaining ?? 0)}% × ${URGENCY_MULTIPLIER[urgency]} − ${chosen.activeCount} task đang chạy)${reserveNote}${estimateNote}`,
    };
  }
}
