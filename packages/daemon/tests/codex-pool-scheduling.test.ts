import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import type { AgentProcessRunner, ProcessCallbacks } from '../src/agents/process-runner.js';
import { recoverInterruptedTasks } from '../src/agents/recover-tasks.js';
import { AgentHubDatabase } from '../src/db/database.js';
import { GitWorktreeManager } from '../src/git/worktree-manager.js';
import { trivialDiffLineCount } from '../src/orchestrator/lead-critic-cli.js';
import { LeadOrchestrator, type CriticEvaluator } from '../src/orchestrator/lead-orchestrator.js';
import { computeQuotaDelta, createUnknownSnapshot, parseCodexRolloutLine } from '../src/quota/parsers.js';
import { HybridQuotaEngine } from '../src/quota/quota-engine.js';

function fileDiff(file: string, additions: number, deletions = 0): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${deletions} +1,${additions} @@`,
    ...Array<string>(deletions).fill('-deleted'),
    ...Array<string>(additions).fill('+++added'),
  ].join('\n');
}

describe('trivial Critic diffs', () => {
  it('counts additions and deletions across files, including content starting with diff markers', () => {
    expect(trivialDiffLineCount('')).toBe(0);
    expect(trivialDiffLineCount(`${fileDiff('a.ts', 3, 4)}\n${fileDiff('b.ts', 3)}`)).toBe(10);
    expect(trivialDiffLineCount(fileDiff('a.ts', 6, 5))).toBeNull();
  });

  it('skips large docs-only diffs and detects mixed changes and renames from code', () => {
    const docs = ['README.md', 'guide notes.txt', 'docs/config.json'].map((file) => fileDiff(file, 12)).join('\n');
    expect(trivialDiffLineCount(docs)).toBe(36);
    expect(trivialDiffLineCount(`${docs}\n${fileDiff('src/app.ts', 1)}`)).toBeNull();
    const rename = fileDiff('docs/app.ts', 11).replace('diff --git a/docs/app.ts b/docs/app.ts',
      'diff --git a/src/app.ts b/docs/app.ts\nrename from src/app.ts\nrename to docs/app.ts');
    expect(trivialDiffLineCount(rename)).toBeNull();
  });

  it('keeps binary and truncated diffs reviewable', () => {
    expect(trivialDiffLineCount('diff --git a/icon.png b/icon.png\nBinary files a/icon.png and b/icon.png differ')).toBeNull();
    expect(trivialDiffLineCount(`${fileDiff('a.ts', 1)}\n... [Diff quá lớn (> 2 MB)]`)).toBeNull();
  });
});

describe('Codex Pool task scheduling', () => {
  const minute = 60_000;
  let db: AgentHubDatabase;
  let pool: CodexPoolManager;
  let quota: HybridQuotaEngine;
  let worktrees: GitWorktreeManager;
  let orchestrator: LeadOrchestrator;
  const critic = vi.fn<CriticEvaluator>(async (profile, task) => ({
    criticAgentId: profile.id, verdict: 'approve', summary: 'Đã kiểm duyệt', issues: [],
    loopNumber: task.handoffLoop, reviewedAt: new Date().toISOString(),
  }));
  let launches: Array<{ taskId: string; account: string; callbacks: ProcessCallbacks; args: string[]; stdin?: string }>;

  beforeEach(async () => {
    vi.useFakeTimers();
    critic.mockClear();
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
        launches.push({ taskId, account: invocation.env.TEST_ACCOUNT, callbacks, args: invocation.args, stdin: invocation.stdin });
        return { taskId, writeInput: () => false, kill: async () => null };
      },
      sendInput: () => false,
      killTask: async () => null,
      hasRunning: () => false,
    };
    orchestrator = new LeadOrchestrator(db, pool, quota, worktrees, runner, undefined, critic);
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
    return snapshot;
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

  describe('Critic handoff', () => {
    beforeEach(() => {
      vi.mocked(worktrees.getDiff).mockResolvedValue(fileDiff('src/app.ts', 11));
      // Use saved snapshots for each provider without running a real CLI probe.
      vi.spyOn(quota, 'preCheck').mockImplementation(async (id) => db.getLatestQuotaSnapshot(id) ?? createUnknownSnapshot(id));
      saveQuota('codex-1', 5);
    });

    function enableAccount(id: string, usedPct: number) {
      db.upsertProfile({ ...db.getProfile(id)!, enabled: true });
      return saveQuota(id, usedPct);
    }

    async function runHandoff(criticAgentId: string) {
      const { task } = await dispatch({ executorTarget: 'codex-1', criticAgentId });
      await vi.advanceTimersByTimeAsync(0);
      launches[0].callbacks.onExit(0, null);
      await vi.advanceTimersByTimeAsync(0);
      return db.getTask(task!.id)!;
    }

    it('records a trivial approval without probing or invoking the Critic', async () => {
      vi.mocked(worktrees.getDiff).mockResolvedValue(fileDiff('src/app.ts', 10));
      enableAccount('claude', 20);
      const task = await runHandoff('claude');
      expect(task).toMatchObject({ status: 'completed', criticReviews: [{
        verdict: 'approve', summary: 'Bỏ qua Critic: thay đổi nhỏ/chỉ tài liệu (10 dòng)', loopNumber: 1,
      }] });
      expect(quota.preCheck).not.toHaveBeenCalledWith('claude');
      expect(critic).not.toHaveBeenCalled();
    });

    it('prefers a different provider over a configured account from the executor provider', async () => {
      enableAccount('codex-2', 20);
      enableAccount('claude', 40);
      const task = await runHandoff('codex-2');
      expect(task.criticReviews[0]?.criticAgentId).toBe('claude');
      expect(db.getRecentTaskLogs(task.id, 20)).toContainEqual(expect.objectContaining({
        text: expect.stringContaining('Chọn Critic claude (claude) thay cho codex-2'),
      }));
    });

    it('keeps the configured account when no different provider has usable quota and skipping is disabled', async () => {
      db.saveSettings({ ...db.getSettings(), criticSkipTrivial: false });
      vi.mocked(worktrees.getDiff).mockResolvedValue(fileDiff('src/app.ts', 1));
      enableAccount('codex-2', 20);
      enableAccount('claude', 100);
      const task = await runHandoff('codex-2');
      expect(task.criticReviews[0]?.criticAgentId).toBe('codex-2');
    });

    it('never uses the executor as its own Critic', async () => {
      enableAccount('claude', 20);
      const task = await runHandoff('codex-1');
      expect(critic).toHaveBeenCalledTimes(1);
      expect(critic).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude' }), expect.anything(), expect.any(String));
      await expect(orchestrator.askCritic(task.id, 'codex-1')).rejects.toThrow('Tài khoản Executor');
    });

    it('tries the next Critic when the configured account is rate-limited', async () => {
      const snapshot = enableAccount('claude', 30);
      await vi.advanceTimersByTimeAsync(1);
      db.saveQuotaSnapshot({ ...snapshot, capturedAt: new Date().toISOString(), status: 'rate_limited' });
      enableAccount('agy', 40);
      const task = await runHandoff('claude');
      expect(task.criticReviews[0]?.criticAgentId).toBe('agy');
    });

    it('leaves an exhausted-quota task for user review with its diff intact', async () => {
      enableAccount('claude', 100);
      const apply = vi.spyOn(worktrees, 'applyWorktreeResult');
      const task = await runHandoff('claude');
      expect(task).toMatchObject({
        status: 'review_needed', diffText: fileDiff('src/app.ts', 11),
        criticReviews: [{ verdict: 'comment', summary: 'Bỏ qua Critic: hết quota' }],
      });
      expect(critic).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    });
  });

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

  it('ranks affordable accounts before a higher-scoring account under the safety margin', () => {
    db.upsertProfile({ ...db.getProfile('codex-2')!, enabled: true });
    const small = saveQuota('codex-1', 89);
    const affordable = saveQuota('codex-2', 86);
    const snapshots = new Map([['codex-1', small], ['codex-2', affordable]]);
    const options = { estimatedCostPct: 10, activeTasksByAccount: new Map([['codex-2', 1]]) };

    expect(pool.selectAccount(snapshots, undefined, new Date(), options)).toMatchObject({
      profile: { id: 'codex-2' },
      reason: expect.stringContaining('ước tính ~10%/task'),
    });
    expect(pool.selectAccount(snapshots, undefined, new Date(), {
      ...options, excludeAccountIds: new Set(['codex-2']),
    })?.profile.id).toBe('codex-1');
  });

  it('loads recent task model and effort with the delta and refreshes the estimate after one minute', async () => {
    const before = saveQuota('codex-1', 30);
    const read = vi.spyOn(db, 'listTaskCostSamples');
    const { task } = await dispatch({ model: 'gpt-6.2-sol', reasoningEffort: 'high' });
    expect(quota.getEstimatedTaskCost('gpt-6.2-sol', 'high')).toBe(5);
    const secondaryBefore = { ...before, secondaryUsedPct: 50 };
    const secondaryAfter = { ...before, primaryUsedPct: 31, secondaryUsedPct: 62 };
    db.saveQuotaDelta(computeQuotaDelta(task!.id, secondaryBefore, secondaryAfter));
    await vi.advanceTimersByTimeAsync(minute - 1);
    expect(quota.getEstimatedTaskCost('gpt-6.2-sol', 'high')).toBe(5);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(quota.getEstimatedTaskCost('gpt-6.2-sol', 'high')).toBe(12);
    expect(read).toHaveBeenCalledTimes(2);
    launches[0].callbacks.onExit(0, null);
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each([true, false])('honors cross-provider fallback setting (%s) when Codex is exhausted before dispatch', async (enabled) => {
    db.upsertProfile({ ...db.getProfile('claude')!, enabled: true });
    db.saveSettings({ ...db.getSettings(), allowCrossProviderFallback: enabled });
    saveQuota('codex-1', 100);
    saveQuota('claude', 35);
    const { task } = await dispatch({ model: 'gpt-6.2-sol', reasoningEffort: 'ultra' });
    await vi.advanceTimersByTimeAsync(0);

    if (enabled) {
      expect(launches.map(({ account }) => account)).toEqual(['claude']);
      expect(db.getTask(task!.id)).toMatchObject({
        executorAgentId: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'max',
      });
      expect(launches[0].args).toContain('claude-opus-5-5');
      launches[0].callbacks.onExit(0, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(db.getRecentTaskLogs(task!.id, 20)).toContainEqual(expect.objectContaining({
        text: expect.stringContaining('Chuyển Executor sang Claude (claude)'),
      }));
    } else {
      expect(launches).toHaveLength(0);
      expect(db.getTask(task!.id)?.status).toBe('queued');
      await orchestrator.killTask(task!.id);
    }
  });

  it('switches providers on the last Codex 429 and keeps the task and worktree', async () => {
    db.upsertProfile({ ...db.getProfile('claude')!, enabled: true });
    saveQuota('claude', 35);
    const { task } = await dispatch({ model: 'gpt-6.2-sol', reasoningEffort: 'ultra' });
    await vi.advanceTimersByTimeAsync(0);
    hit429(launches[0].callbacks);
    await vi.advanceTimersByTimeAsync(0);
    expect(launches.map(({ account, taskId }) => [account, taskId])).toEqual([
      ['codex-1', task!.id], ['claude', task!.id],
    ]);
    expect(worktrees.createWorktree).toHaveBeenCalledTimes(1);
    launches[1].callbacks.onExit(0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getTask(task!.id)).toMatchObject({
      executorAgentId: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'max', status: 'completed', handoffLoop: 1,
    });
  });

  it('waits for Codex when a fallback profile has less quota than the estimated cost', async () => {
    db.upsertProfile({ ...db.getProfile('claude')!, enabled: true });
    db.saveSettings({ ...db.getSettings(), quotaCeilingPct: 100 });
    saveQuota('codex-1', 100);
    saveQuota('claude', 96);
    const { task } = await dispatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(launches).toHaveLength(0);
    expect(db.getTask(task!.id)?.status).toBe('queued');
    await orchestrator.killTask(task!.id);
  });

  it.each(['rate limit', 'pre-check'])('continues a Lead turn on a different provider after %s', async (trigger) => {
    db.saveSettings({ ...db.getSettings(), leadAgentId: 'codex-1' });
    db.upsertProfile({ ...db.getProfile('claude')!, enabled: true });
    db.upsertProfile({ ...db.getProfile('codex-1')!, id: 'a-codex', env: { TEST_ACCOUNT: 'a-codex' } });
    const conversationId = db.defaultConversationId();
    db.setLeadSession('codex-1', conversationId, 'configured-session');
    db.setLeadSession('claude', conversationId, 'old-fallback-session');
    db.addChatMessage({
      id: 'earlier', role: 'user', agentId: null, content: 'Ngữ cảnh trước đó',
      createdAt: new Date(Date.now() - minute).toISOString(), conversationId,
    });
    if (trigger === 'pre-check') saveQuota('codex-1', 100);
    const turn = orchestrator.handleLeadChat('Tiếp tục công việc');
    await vi.advanceTimersByTimeAsync(0);
    if (trigger === 'rate limit') {
      expect(launches[0]).toMatchObject({ account: 'codex-1', args: expect.arrayContaining(['resume', 'configured-session']) });
      launches[0].callbacks.onStderr('ERROR: exceeded retry limit, last status: 429 Too Many Requests');
      launches[0].callbacks.onExit(1, null);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(launches.map(({ account }) => account)).toEqual(trigger === 'rate limit' ? ['codex-1', 'claude'] : ['claude']);
    const fallback = launches.at(-1)!;
    expect(fallback.args).not.toContain('--resume');
    expect(fallback.stdin).toContain('Bạn đang tiếp tục cuộc trò chuyện');
    expect(fallback.stdin).toContain('Ngữ cảnh trước đó');
    expect(fallback.stdin?.match(/Tiếp tục công việc/g)).toHaveLength(1);
    fallback.callbacks.onStdout(JSON.stringify({ type: 'result', result: 'Đã tiếp tục', session_id: 'new-session' }));
    fallback.callbacks.onExit(0, null);
    const { leadMsg } = await turn;
    expect(leadMsg).toMatchObject({ agentId: 'claude', content: 'Đã tiếp tục' });
    expect(db.listChatMessages()).toContainEqual(expect.objectContaining({
      role: 'system', content: expect.stringContaining('Lead tạm chuyển sang claude vì codex-1'),
    }));
    expect(db.getLeadSession('claude', conversationId)).toBe('new-session');
    expect(db.getLeadSession('codex-1', conversationId)).toBe('configured-session');
    expect(db.getSettings().leadAgentId).toBe('codex-1');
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
