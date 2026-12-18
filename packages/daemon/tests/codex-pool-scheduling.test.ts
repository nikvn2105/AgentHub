import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import type { AgentProcessRunner, ProcessCallbacks } from '../src/agents/process-runner.js';
import { recoverInterruptedTasks } from '../src/agents/recover-tasks.js';
import { AgentHubDatabase } from '../src/db/database.js';
import { GitWorktreeManager } from '../src/git/worktree-manager.js';
import { LeadOrchestrator } from '../src/orchestrator/lead-orchestrator.js';
import { parseCodexRolloutLine } from '../src/quota/parsers.js';
import { HybridQuotaEngine } from '../src/quota/quota-engine.js';

describe('Codex Pool task scheduling', () => {
  const minute = 60_000;
  let db: AgentHubDatabase;
  let pool: CodexPoolManager;
  let quota: HybridQuotaEngine;
  let worktrees: GitWorktreeManager;
  let orchestrator: LeadOrchestrator;
  let launches: Array<{ taskId: string; account: string; callbacks: ProcessCallbacks }>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T08:00:00.000Z'));
    db = await AgentHubDatabase.create(null);
    db.saveSettings({ ...db.getSettings(), autonomyMode: 'autonomous', executorTarget: 'codex-pool',
      agentAdminMode: true, maxHandoffLoops: 1, criticAgentId: null });
    for (const profile of db.listProfiles()) {
      db.upsertProfile({ ...profile, enabled: profile.id === 'codex-1', codexHome: undefined,
        env: { TEST_ACCOUNT: profile.id } });
    }
    pool = new CodexPoolManager(db);
    quota = new HybridQuotaEngine(db, pool, undefined, async () => null);
    worktrees = new GitWorktreeManager(db);
    vi.spyOn(worktrees, 'isGitRepo').mockResolvedValue(true);
    vi.spyOn(worktrees, 'isRepoDirty').mockResolvedValue({ dirty: false, changedCount: 0 });
    vi.spyOn(worktrees, 'createWorktree').mockImplementation(async (repoPath, taskId) => ({
      repoPath, taskId, worktreePath: repoPath, branchName: `agenthub/${taskId}`, baseCommit: 'base', baseStrategy: 'head',
    }));
    vi.spyOn(worktrees, 'getDiff').mockResolvedValue('');
    launches = [];
    const runner: AgentProcessRunner = {
      spawnTask(taskId, invocation, callbacks) {
        launches.push({ taskId, account: invocation.env.TEST_ACCOUNT, callbacks });
        return { taskId, writeInput: () => false, kill: async () => null };
      },
      sendInput: () => false,
      killTask: async () => null,
      hasRunning: () => false,
    };
    orchestrator = new LeadOrchestrator(db, pool, quota, worktrees, runner);
  });

  afterEach(() => {
    orchestrator.flushLogs();
    vi.useRealTimers();
    db.close();
  });

  function saveQuota(account: string, usedPct: number, resetIn = 10 * minute) {
    const snapshot = parseCodexRolloutLine(account, JSON.stringify({
      type: 'token_count', rate_limits: {
        primary: { used_percent: usedPct, window_minutes: 300, resets_at: Date.now() + resetIn },
      },
    }), null)!;
    db.saveQuotaSnapshot(snapshot);
  }

  function hit429(callbacks: ProcessCallbacks, resetIn = 10 * minute) {
    callbacks.onStderr(JSON.stringify({
      type: 'error', error: { code: 'rate_limit_exceeded', resets_at: Date.now() + resetIn },
    }));
    callbacks.onExit(1, null);
  }

  function dispatch(overrides: Partial<Parameters<LeadOrchestrator['dispatchTask']>[0]> = {}) {
    return orchestrator.dispatchTask({ title: 'Pool task', prompt: 'Run the task', ...overrides });
  }

  it('reselects with current quota, urgency and account load without consuming the final handoff', async () => {
    for (const account of ['codex-2', 'codex-3']) db.upsertProfile({ ...db.getProfile(account)!, enabled: true });
    saveQuota('codex-1', 5);
    saveQuota('codex-2', 20);
    saveQuota('codex-3', 28);
    const busy = await dispatch({ executorTarget: 'codex-2' });
    const select = vi.spyOn(pool, 'selectAccountOrExplain');
    const task = (await dispatch({ urgency: 'high' })).task!;
    await vi.advanceTimersByTimeAsync(0);

    hit429(launches.find(({ taskId }) => taskId === task.id)!.callbacks);
    await vi.advanceTimersByTimeAsync(0);
    const retries = launches.filter(({ taskId }) => taskId === task.id);
    expect(retries.map(({ account }) => account)).toEqual(['codex-1', 'codex-3']);
    expect(select).toHaveBeenLastCalledWith(expect.any(Map), db.getSettings().codexPool, expect.any(Date), expect.objectContaining({
      urgency: 'high', activeTasksByAccount: expect.any(Map),
    }));
    expect(select.mock.lastCall?.[0].get('codex-3')?.primaryRemainingPct).toBe(72);
    expect(select.mock.lastCall?.[3]?.activeTasksByAccount?.get('codex-2')).toBe(1);
    expect(db.getTask(task.id)?.handoffLoop).toBe(1);

    retries[1].callbacks.onExit(0, null);
    launches.find(({ taskId }) => taskId === busy.task!.id)!.callbacks.onExit(0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getTask(task.id)?.status).toBe('completed');
  });

  it('tries each account only once during immediate 429 failover even with cooldown disabled', async () => {
    db.upsertProfile({ ...db.getProfile('codex-2')!, enabled: true });
    const settings = db.getSettings();
    db.saveSettings({ ...settings, codexPool: { ...settings.codexPool, autoCooldownOn429: false } });
    const { task } = await dispatch();
    await vi.advanceTimersByTimeAsync(0);
    hit429(launches[0].callbacks);
    await vi.advanceTimersByTimeAsync(0);
    hit429(launches[1].callbacks);
    await vi.advanceTimersByTimeAsync(0);
    expect(launches.map(({ account }) => account)).toEqual(['codex-1', 'codex-2']);
    expect(db.getTask(task!.id)?.status).toBe('failed');
  });

  it('queues a dispatch and starts the same task one minute after reset with only a stale exhausted snapshot', async () => {
    saveQuota('codex-1', 100);
    const result = await dispatch();
    const task = result.task!;
    expect(result).toMatchObject({ status: 'dispatched', task: { status: 'queued' } });
    expect(result.message).toMatch(/Chờ quota reset lúc \d{2}:\d{2}/);
    expect(db.getChatMessage(`chat_task_${task.id}`)?.content).toContain(result.message);
    expect(worktrees.createWorktree).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(11 * minute - 1);
    expect(launches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(launches).toMatchObject([{ taskId: task.id, account: 'codex-1' }]);
    launches[0].callbacks.onExit(0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getTask(task.id)?.status).toBe('completed');
  });

  it('requeues after a 429 and reuses the worktree and handoff after reset', async () => {
    const { task } = await dispatch();
    await vi.advanceTimersByTimeAsync(0);
    hit429(launches[0].callbacks);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getTask(task!.id)).toMatchObject({ status: 'queued', handoffLoop: 1 });
    await vi.advanceTimersByTimeAsync(11 * minute);
    expect(launches).toMatchObject([{ taskId: task!.id }, { taskId: task!.id, account: 'codex-1' }]);
    expect(worktrees.createWorktree).toHaveBeenCalledTimes(1);
    expect(db.getTask(task!.id)?.handoffLoop).toBe(1);
    hit429(launches[1].callbacks);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getTask(task!.id)?.status).toBe('failed');
    expect(launches).toHaveLength(2);
  });

  it.each(['task kill', 'kill switch'])('cancels a deferred start on %s', async (kind) => {
    if (kind === 'task kill') saveQuota('codex-1', 100);
    const { task } = await dispatch();
    await vi.advanceTimersByTimeAsync(0);
    if (kind === 'kill switch') {
      hit429(launches[0].callbacks);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(db.getTask(task!.id)?.status).toBe('queued');
    const launchCount = launches.length;
    if (kind === 'task kill') {
      expect(await orchestrator.killTask(task!.id)).toMatchObject({ killed: true });
    } else {
      expect(await orchestrator.triggerKillSwitch()).toMatchObject({ killedTaskIds: [task!.id] });
    }
    await vi.advanceTimersByTimeAsync(11 * minute);
    expect(launches).toHaveLength(launchCount);
    expect(db.getTask(task!.id)?.status).toBe('killed');
  });

  it.each(['dispatch', '429 failover'])('fails %s when the next reset is over 24 hours away', async (phase) => {
    const resetIn = 24 * 60 * minute + 1;
    if (phase === 'dispatch') saveQuota('codex-1', 100, resetIn);
    const result = await dispatch();
    if (phase === 'dispatch') {
      expect(result.status).toBe('error');
      expect(result.message).toContain('Tất cả tài khoản trong Codex Pool');
    } else {
      await vi.advanceTimersByTimeAsync(0);
      hit429(launches[0].callbacks, resetIn);
      await vi.advanceTimersByTimeAsync(0);
      expect(db.getTask(result.task!.id)?.status).toBe('failed');
      expect(db.getRecentTaskLogs(result.task!.id, 20).map(({ text }) => text))
        .toContainEqual(expect.stringContaining('Tất cả tài khoản trong Codex Pool'));
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('marks a persisted quota wait as failed during restart recovery', async () => {
    saveQuota('codex-1', 100);
    const { task } = await dispatch();
    vi.clearAllTimers(); // In-memory timers are gone when a daemon process exits.
    await recoverInterruptedTasks(db);
    expect(db.getTask(task!.id)?.status).toBe('failed');
    expect(db.getChatMessage(`chat_task_${task!.id}`)?.content).toContain('Daemon đã khởi động lại');
  });
});
