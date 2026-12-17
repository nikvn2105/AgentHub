import { AnalyticsSummary } from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';

function toLocalDayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function computeAnalyticsSummary(db: AgentHubDatabase, rawDays = 7): AnalyticsSummary {
  const days = Math.max(1, Math.min(30, Math.trunc(rawDays || 7)));
  const now = new Date();
  const todayKey = toLocalDayKey(now.toISOString());
  const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;

  const allTasks = db.listTasks(500).filter((t) => Date.parse(t.createdAt) >= cutoffMs);
  const deltas = db.listQuotaDeltas(500);
  const deltaByTask = new Map(deltas.map((d) => [d.taskId, d]));

  let todayCompleted = 0;
  let todayFailed = 0;
  let periodCompleted = 0;
  let periodFailed = 0;
  let periodKilled = 0;
  let criticTotalReviewed = 0;
  let criticFirstPassApproved = 0;

  const dayMap = new Map<string, { completed: number; failed: number; other: number }>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    dayMap.set(toLocalDayKey(d.toISOString()), { completed: 0, failed: 0, other: 0 });
  }

  const agentMap = new Map<
    string,
    {
      total: number;
      completed: number;
      failed: number;
      durationSumSec: number;
      durationCount: number;
      totalInputTokens: number;
      totalOutputTokens: number;
      totalCostUsd: number;
    }
  >();

  for (const t of allTasks) {
    const dayKey = toLocalDayKey(t.createdAt);
    const dayBucket = dayMap.get(dayKey);

    if (t.status === 'completed') {
      periodCompleted += 1;
      if (dayKey === todayKey) todayCompleted += 1;
      if (dayBucket) dayBucket.completed += 1;
    } else if (t.status === 'failed') {
      periodFailed += 1;
      if (dayKey === todayKey) todayFailed += 1;
      if (dayBucket) dayBucket.failed += 1;
    } else if (t.status === 'killed' || t.status === 'interrupted') {
      periodKilled += 1;
      if (dayBucket) dayBucket.other += 1;
    } else if (dayBucket) {
      dayBucket.other += 1;
    }

    if (t.criticReviews && t.criticReviews.length > 0) {
      criticTotalReviewed += 1;
      if (String(t.criticReviews[0].verdict).toLowerCase() === 'approve') {
        criticFirstPassApproved += 1;
      }
    }

    const agentId = t.executorAgentId || t.leadAgentId || 'unknown';
    let ag = agentMap.get(agentId);
    if (!ag) {
      ag = {
        total: 0,
        completed: 0,
        failed: 0,
        durationSumSec: 0,
        durationCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
      };
      agentMap.set(agentId, ag);
    }
    ag.total += 1;
    if (t.status === 'completed') ag.completed += 1;
    if (t.status === 'failed') ag.failed += 1;

    if (t.completedAt) {
      const startMs = Date.parse(t.process?.startedAt ?? t.createdAt);
      const endMs = Date.parse(t.completedAt);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        ag.durationSumSec += (endMs - startMs) / 1000;
        ag.durationCount += 1;
      }
    }

    const delta = t.quotaDelta ?? deltaByTask.get(t.id);
    if (delta) {
      ag.totalInputTokens += Math.max(0, delta.deltaInputTokens || 0);
      ag.totalOutputTokens += Math.max(0, delta.deltaOutputTokens || 0);
      ag.totalCostUsd += Math.max(0, delta.deltaCostUsd || 0);
    }
  }

  return {
    days,
    todayCompleted,
    todayFailed,
    periodTotal: allTasks.length,
    periodCompleted,
    periodFailed,
    periodKilled,
    criticFirstPassRatePct:
      criticTotalReviewed > 0 ? Math.round((criticFirstPassApproved / criticTotalReviewed) * 100) : null,
    criticTotalReviewed,
    byAgent: [...agentMap.entries()]
      .map(([agentId, a]) => ({
        agentId,
        total: a.total,
        completed: a.completed,
        failed: a.failed,
        avgDurationSec: a.durationCount > 0 ? Math.round(a.durationSumSec / a.durationCount) : 0,
        totalInputTokens: a.totalInputTokens,
        totalOutputTokens: a.totalOutputTokens,
        totalCostUsd: Math.round(a.totalCostUsd * 10_000) / 10_000,
      }))
      .sort((a, b) => b.total - a.total),
    byDay: [...dayMap.entries()].map(([date, d]) => ({ date, ...d })),
  };
}
