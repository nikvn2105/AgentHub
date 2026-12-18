import type { ReasoningEffort } from '@agenthub/shared';

export interface TaskCostSample {
  model: string | null;
  effort: ReasoningEffort | null;
  deltaUsedPct: number | null;
}

export function estimateTaskCost(
  samples: readonly TaskCostSample[],
  model: string | null,
  effort: ReasoningEffort | null,
): number {
  const sorted = samples
    .filter((sample): sample is TaskCostSample & { deltaUsedPct: number } =>
      sample.deltaUsedPct !== null && Number.isFinite(sample.deltaUsedPct) && sample.deltaUsedPct >= 0,
    )
    .sort((a, b) => a.deltaUsedPct - b.deltaUsedPct);
  if (sorted.length === 0) return 5;

  const cutoff = sorted[Math.ceil(sorted.length * 0.95) - 1].deltaUsedPct;
  const recent = sorted.filter((sample) => sample.deltaUsedPct <= cutoff);
  const sameEffort = recent.filter((sample) => (sample.effort ?? 'auto') === (effort ?? 'auto'));
  const sameModel = sameEffort.filter((sample) => sample.model?.toLowerCase() === model?.toLowerCase());
  const group = sameModel.length ? sameModel : sameEffort.length ? sameEffort : recent;
  const middle = Math.floor(group.length / 2);
  return group.length % 2
    ? group[middle].deltaUsedPct
    : (group[middle - 1].deltaUsedPct + group[middle].deltaUsedPct) / 2;
}
