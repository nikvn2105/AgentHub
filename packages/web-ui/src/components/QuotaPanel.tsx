import React, { useState } from 'react';
import { ChevronDown, Clock, Layers, RefreshCw, Zap } from 'lucide-react';
import { AgentProfile, HubSettings, PoolStrategy, QuotaSnapshot } from '@agenthub/shared';

interface QuotaData {
  profiles: AgentProfile[];
  snapshots: Record<string, QuotaSnapshot>;
}

interface QuotaChipProps extends QuotaData {
  onOpenQuota: () => void;
  expanded?: boolean;
}

export function QuotaChip({ profiles, snapshots, onOpenQuota, expanded }: QuotaChipProps) {
  const poolSlots = profiles.filter((profile) => profile.enabled && profile.poolGroup === 'codex-pool').map((profile) => {
    const snapshot = snapshots[profile.id];
    const primary = snapshot?.primaryRemainingPct ?? null;
    const secondary = snapshot?.secondaryRemainingPct ?? null;
    const remaining = Math.min(primary ?? Infinity, secondary ?? Infinity);
    const exhausted = remaining <= 0 || snapshot?.status === 'rate_limited' || snapshot?.status === 'cooldown' ||
      Boolean(profile.cooldownUntil && Date.parse(profile.cooldownUntil) > Date.now());
    return { id: profile.id, primary, secondary, remaining, exhausted, status: snapshot?.status };
  });
  const bestSlot = poolSlots.filter((slot) => slot.status === 'ok' && !slot.exhausted && Number.isFinite(slot.remaining))
    .sort((a, b) => b.remaining - a.remaining)[0];
  const poolExhausted = poolSlots.length > 0 && poolSlots.every((slot) => slot.exhausted);
  const quotaRemaining = bestSlot?.remaining ?? (poolExhausted ? 0 : null);
  const formatRemaining = (value: number | null) => value === null ? 'chưa rõ' : `còn ${Math.floor(value)}%`;
  const describeSlot = (slot: typeof poolSlots[number]) =>
    `${slot.id} · 5h ${formatRemaining(slot.primary)} · tuần ${formatRemaining(slot.secondary)}`;
  const quotaLabel = `${expanded ? 'Thu gọn' : 'Mở'} bảng Quota · ${bestSlot ? describeSlot(bestSlot) : poolExhausted
    ? `Hết quota khả dụng · ${poolSlots.map(describeSlot).join(' / ')}`
    : 'Chưa có dữ liệu quota khả dụng'}`;
  const quotaTone = quotaRemaining === null ? 'text-slate-400' : quotaRemaining < 10
    ? 'text-rose-300' : quotaRemaining < 30 ? 'text-amber-300' : 'text-slate-200';

  return (
    <button
      type="button"
      title={quotaLabel}
      aria-label={quotaLabel}
      onClick={onOpenQuota}
      aria-expanded={expanded}
      className={`inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg border border-hub-border bg-hub-bg/90 px-2 font-mono text-xs hover:bg-hub-card focus-visible:outline-sky-400 md:min-h-8 ${expanded === undefined ? '' : 'w-full'} ${quotaTone}`}
    >
      <Zap aria-hidden="true" className="h-3 w-3" />
      {expanded !== undefined && <span className="mr-auto font-sans font-medium">Quota</span>}
      {quotaRemaining === null ? '—' : `${Math.floor(quotaRemaining)}%`}
      {expanded !== undefined && <ChevronDown aria-hidden="true" className={`size-3 ${expanded ? 'rotate-180' : ''}`} />}
    </button>
  );
}

interface QuotaPanelProps extends QuotaData {
  settings: HubSettings;
  onRefreshQuota: () => Promise<void>;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
}

export function QuotaPanel({ settings, profiles, snapshots, onRefreshQuota, onUpdateSettings }: QuotaPanelProps) {
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshQuota();
    } finally {
      setRefreshing(false);
    }
  };

  const codexProfiles = profiles.filter((p) => p.poolGroup === 'codex-pool');
  const otherProfiles = profiles.filter((p) => p.poolGroup !== 'codex-pool');

  const formatSourceLabel = (source: QuotaSnapshot['source']) => {
    switch (source) {
      case 'rollout_file':
        return 'Rollout';
      case 'live_stream':
        return 'Stream';
      case 'probe':
        return 'Probe';
      default:
        return 'Chưa có';
    }
  };

  const formatAgeShort = (iso?: string) => {
    if (!iso) return '';
    const diffMs = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diffMs) || diffMs < 60_000) return 'vừa xong';
    const mins = Math.round(diffMs / 60_000);
    if (mins < 60) return `${mins}p trước`;
    return `${Math.round(mins / 60)}g trước`;
  };

  const formatReset = (iso: string | null, includeDate: boolean) => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return includeDate
      ? d.toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  };

  const renderWindowRow = (
    label: string,
    usedPct: number | null,
    resetsAt: string | null,
    includeDate: boolean,
    threshold: number,
  ) => {
    if (usedPct === null) return null;
    const rem = Math.max(0, 100 - usedPct);
    const barColor =
      usedPct >= threshold
        ? 'bg-rose-500'
        : usedPct >= 70
          ? 'bg-amber-400'
          : 'bg-emerald-400';
    const resetText = formatReset(resetsAt, includeDate);
    return (
      <div className="space-y-0.5">
        <div className="flex items-center justify-between text-[10px] text-slate-300">
          <span>
            {label}: còn <strong className="font-mono">{rem.toFixed(0)}%</strong>
          </span>
          {resetText && (
            <span className="flex items-center gap-0.5 text-slate-400">
              <Clock className="w-2.5 h-2.5" />
              {resetText}
            </span>
          )}
        </div>
        <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${barColor}`}
            style={{ width: `${Math.min(100, Math.max(2, usedPct))}%` }}
          />
        </div>
      </div>
    );
  };

  const renderQuotaBar = (profile: AgentProfile) => {
    const snap = snapshots[profile.id];
    const inCooldown = Boolean(
      profile.cooldownUntil && Date.parse(profile.cooldownUntil) > Date.now(),
    );
    const isUnknown =
      !snap ||
      snap.status === 'unknown' ||
      snap.status === 'error' ||
      snap.confidence === 'none' ||
      (snap.primaryUsedPct === null && snap.secondaryUsedPct === null);
    const threshold = settings.codexPool.quotaThresholdPct;

    return (
      <div
        key={profile.id}
        className={`rounded-lg border p-2.5 space-y-1.5 ${
          isUnknown
            ? 'bg-hub-card/40 border-dashed border-slate-700/80'
            : 'bg-hub-card/70 border-hub-border/70'
        }`}
      >
        <div className="flex items-center justify-between text-xs gap-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                !profile.enabled
                  ? 'bg-slate-600'
                  : inCooldown
                    ? 'bg-rose-500'
                    : isUnknown
                      ? 'bg-slate-400'
                      : snap.confidence === 'low'
                        ? 'bg-amber-400'
                        : 'bg-emerald-400'
              }`}
            />
            <span className="font-medium text-slate-200 truncate">{profile.name}</span>
          </div>
          <span
            className={`text-[10px] font-mono shrink-0 ${
              inCooldown
                ? 'text-rose-400'
                : isUnknown
                  ? 'text-slate-400 italic'
                  : 'text-slate-300'
            }`}
          >
            {inCooldown ? 'Cooldown' : isUnknown ? 'Chưa đo được' : formatSourceLabel(snap.source)}
          </span>
        </div>

        {isUnknown ? (
          <div className="h-1.5 w-full rounded-full bg-slate-800/80 border border-dashed border-slate-600/60" />
        ) : (
          <div className="space-y-1.5">
            {renderWindowRow('5h', snap.primaryUsedPct, snap.primary?.resetsAt ?? snap.resetsAt, false, threshold)}
            {renderWindowRow('Tuần', snap.secondaryUsedPct, snap.secondary?.resetsAt ?? null, true, threshold)}
          </div>
        )}

        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span>
            {isUnknown
              ? 'Không chặn task (unknown)'
              : `${formatAgeShort(snap.observedAt || snap.capturedAt)}${snap.confidence === 'low' ? ' • cũ' : ''}`}
          </span>
          {inCooldown && profile.cooldownUntil && (
            <span className="text-rose-400">
              Reset {formatReset(profile.cooldownUntil, true)}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5 focus-visible:outline-sky-400">
          <Layers className="w-3.5 h-3.5 text-emerald-400" />
          Codex Pool & Quota
        </h2>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-300 hover:bg-hub-card hover:text-white focus-visible:outline-sky-400 md:min-h-8 md:min-w-8"
            aria-label="Cập nhật Quota"
          title="Probe lại toàn bộ Quota"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <select
        value={settings.codexPool.strategy}
        onChange={(e) =>
          void onUpdateSettings({
            codexPool: {
              ...settings.codexPool,
              strategy: e.target.value as PoolStrategy,
            },
          })
        }
        aria-label="Chiến lược Codex Pool"
          className="min-h-11 md:min-h-0 w-full rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-xs text-slate-200"
      >
        <option value="highest_remaining">Chiến lược: Còn nhiều quota nhất</option>
        <option value="soonest_reset">Chiến lược: Reset sớm nhất</option>
        <option value="round_robin">Chiến lược: Xoay vòng (Round-robin)</option>
      </select>

      <div className="space-y-1.5">{codexProfiles.map(renderQuotaBar)}</div>
      <div className="pt-1 space-y-1.5">{otherProfiles.map(renderQuotaBar)}</div>
    </section>
  );
}
