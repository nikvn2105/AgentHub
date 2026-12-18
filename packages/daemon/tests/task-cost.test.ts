import { describe, expect, it } from 'vitest';
import { estimateTaskCost, type TaskCostSample } from '../src/quota/task-cost.js';

describe('task quota cost', () => {
  const samples: TaskCostSample[] = [
    { model: 'gpt-6.2-sol', effort: 'high', deltaUsedPct: 4 },
    { model: 'gpt-6.2-sol', effort: 'high', deltaUsedPct: 8 },
    { model: 'claude-opus-5-5', effort: 'high', deltaUsedPct: 2 },
    { model: 'gpt-6.2-sol', effort: 'low', deltaUsedPct: 0 },
  ];

  it('takes the median for the effective model and effort', () => {
    expect(estimateTaskCost(samples, 'GPT-6.2-SOL', 'high')).toBe(6);
    expect(estimateTaskCost(samples, 'gpt-6.2-sol', 'low')).toBe(0);
  });

  it('falls back to the same effort, then all samples, then 5%', () => {
    expect(estimateTaskCost(samples, 'another-model', 'high')).toBe(4);
    expect(estimateTaskCost(samples, 'gpt-6.2-sol', 'medium')).toBe(3);
    expect(estimateTaskCost([], 'gpt-6.2-sol', 'high')).toBe(5);
  });

  it('excludes invalid deltas and values above the 95th percentile', () => {
    const model = 'rare-model';
    const effort = 'high';
    const history: TaskCostSample[] = [
      ...Array.from({ length: 20 }, () => ({ model: 'other', effort, deltaUsedPct: 6 } as const)),
      ...[null, -1, Number.NaN, 6, 95].map((deltaUsedPct) => ({ model, effort, deltaUsedPct })),
    ];
    expect(estimateTaskCost(history, model, effort)).toBe(6);
    expect(estimateTaskCost(history.slice(20, 23), model, effort)).toBe(5);
  });
});
