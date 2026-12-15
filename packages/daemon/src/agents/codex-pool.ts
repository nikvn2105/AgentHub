import { AgentProfile, CodexPoolConfig, QuotaSnapshot } from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';

export interface PoolSelectionResult {
  profile: AgentProfile;
  snapshot: QuotaSnapshot | null;
  reason: string;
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
  ): AgentProfile | null {
    const profile = this.db.getProfile(profileId);
    if (!profile) return null;
    const until =
      resetsAt && !Number.isNaN(Date.parse(resetsAt))
        ? resetsAt
        : new Date(Date.now() + fallbackMinutes * 60_000).toISOString();
    const updated: AgentProfile = {
      ...profile,
      cooldownUntil: until,
      cooldownReason: reason,
    };
    return this.db.upsertProfile(updated);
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
  ): boolean {
    if (
      snapshot.status === 'rate_limited' &&
      poolConfig.autoCooldownOn429
    ) {
      this.markCooldown(profileId, snapshot.resetsAt, 'HTTP 429 / Rate limited');
      return true;
    }
    if (snapshot.primaryUsedPct >= poolConfig.quotaThresholdPct) {
      this.markCooldown(
        profileId,
        snapshot.resetsAt,
        `Quota ${snapshot.primaryUsedPct.toFixed(1)}% >= threshold ${poolConfig.quotaThresholdPct}%`,
      );
      return true;
    }
    return false;
  }

  handleRateLimit429(
    profileId: string,
    resetsAt: string | null = null,
    poolConfig?: CodexPoolConfig,
  ): AgentProfile | null {
    const cfg = poolConfig ?? this.db.getSettings().codexPool;
    if (!cfg.autoCooldownOn429) return this.db.getProfile(profileId);
    return this.markCooldown(profileId, resetsAt, 'HTTP 429 Rate Limit');
  }

  selectAccount(
    snapshots: Map<string, QuotaSnapshot>,
    config?: CodexPoolConfig,
    now = new Date(),
  ): PoolSelectionResult | null {
    this.clearExpiredCooldowns(now);
    const poolCfg = config ?? this.db.getSettings().codexPool;
    const profiles = this.getPoolProfiles();
    if (profiles.length === 0) return null;

    // Evaluate any fresh snapshots against cooldown threshold
    const eligible: Array<{ profile: AgentProfile; snapshot: QuotaSnapshot | null }> = [];
    for (const profile of profiles) {
      if (this.isInCooldown(profile, now)) continue;
      const snap = snapshots.get(profile.id) ?? this.db.getLatestQuotaSnapshot(profile.id);
      if (snap && this.evaluateQuotaForCooldown(profile.id, snap, poolCfg)) {
        continue;
      }
      eligible.push({ profile, snapshot: snap });
    }

    if (eligible.length === 0) {
      return null;
    }

    if (poolCfg.strategy === 'round_robin') {
      const idx = this.roundRobinCursor % eligible.length;
      this.roundRobinCursor = (this.roundRobinCursor + 1) % eligible.length;
      const chosen = eligible[idx];
      return {
        profile: chosen.profile,
        snapshot: chosen.snapshot,
        reason: `round_robin (slot ${idx + 1}/${eligible.length})`,
      };
    }

    if (poolCfg.strategy === 'soonest_reset') {
      const sorted = [...eligible].sort((a, b) => {
        const aTime = a.snapshot?.resetsAt ? Date.parse(a.snapshot.resetsAt) : Number.MAX_SAFE_INTEGER;
        const bTime = b.snapshot?.resetsAt ? Date.parse(b.snapshot.resetsAt) : Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        const aRem = a.snapshot?.primaryRemainingPct ?? 100;
        const bRem = b.snapshot?.primaryRemainingPct ?? 100;
        return bRem - aRem;
      });
      const chosen = sorted[0];
      return {
        profile: chosen.profile,
        snapshot: chosen.snapshot,
        reason: `soonest_reset (${chosen.snapshot?.resetsAt ?? 'unknown'})`,
      };
    }

    // Default: highest_remaining
    const sorted = [...eligible].sort((a, b) => {
      const aRem = a.snapshot?.primaryRemainingPct ?? 100;
      const bRem = b.snapshot?.primaryRemainingPct ?? 100;
      if (bRem !== aRem) return bRem - aRem;
      return a.profile.id.localeCompare(b.profile.id);
    });
    const chosen = sorted[0];
    return {
      profile: chosen.profile,
      snapshot: chosen.snapshot,
      reason: `highest_remaining (${(chosen.snapshot?.primaryRemainingPct ?? 100).toFixed(1)}%)`,
    };
  }
}
