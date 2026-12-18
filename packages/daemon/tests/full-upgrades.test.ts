import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { QuotaSnapshot, TaskRecord } from '@agenthub/shared';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';
import { computeAnalyticsSummary } from '../src/observability/analytics.js';
import { TaskSchedulerService } from '../src/orchestrator/scheduler-service.js';
import { parseClaudeStreamLine, parseProviderProbeOutput } from '../src/quota/parsers.js';
import { extractTextAndSessionFromCliLine } from '../src/orchestrator/lead-critic-cli.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTask(overrides: Partial<TaskRecord> & { id: string; title: string; repoPath: string }): TaskRecord {
  const now = new Date().toISOString();
  return {
    id: overrides.id,
    title: overrides.title,
    prompt: overrides.prompt ?? overrides.title,
    repoPath: overrides.repoPath,
    worktreePath: overrides.worktreePath ?? null,
    branchName: overrides.branchName ?? null,
    leadAgentId: overrides.leadAgentId ?? 'codex-3',
    executorAgentId: overrides.executorAgentId ?? 'codex-1',
    criticAgentId: overrides.criticAgentId ?? 'claude',
    status: overrides.status ?? 'completed',
    autonomyMode: overrides.autonomyMode ?? 'supervised',
    handoffLoop: overrides.handoffLoop ?? 1,
    maxHandoffLoops: overrides.maxHandoffLoops ?? 3,
    diffText: overrides.diffText ?? '',
    criticReviews: overrides.criticReviews ?? [],
    quotaBefore: overrides.quotaBefore ?? null,
    quotaLive: overrides.quotaLive ?? null,
    quotaAfter: overrides.quotaAfter ?? null,
    quotaDelta: overrides.quotaDelta ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    completedAt: overrides.completedAt ?? now,
  };
}

describe('Full 8-Item Upgrade Suite', () => {
  let ctx: AgentHubServerContext | undefined;
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await ctx?.close();
    ctx = undefined;
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error on Windows
      }
    }
  });

  it('persists per-project memory via REST API and compacts Lead session via POST /api/chat/compact', async () => {
    ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mem-'));
    tmpDirs.push(repoDir);
    const settings = ctx.db.getSettings();
    ctx.db.saveSettings({
      ...settings,
      activeRepoId: 'repo_mem',
      repos: [{ id: 'repo_mem', name: 'MemRepo', path: repoDir }],
    });

    await new Promise<void>((resolve) => ctx!.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = ctx.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.localAdminToken}`,
    };

    // PUT & GET Project Memory
    const putRes = await fetch(`${base}/api/projects/repo_mem/memory`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: 'Luon chay npm test truoc khi merge.' }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { memory: { repoId: string; content: string } };
    expect(putJson.memory.content).toContain('npm test');

    const getRes = await fetch(`${base}/api/projects/repo_mem/memory`, { headers });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { memory: { content: string } };
    expect(getJson.memory.content).toContain('npm test');

    // Seed chat + Lead session ID for active leadAgentId, then compact via POST /api/chat/compact
    const leadId = ctx.db.getSettings().leadAgentId;
    ctx.db.setKv(`lead_session_id:${leadId}`, 'sess_before_compact');
    ctx.db.addChatMessage({
      id: 'm1',
      role: 'user',
      agentId: null,
      content: 'Thiet ke luong auth va batch apply cho du an MemRepo',
      createdAt: new Date().toISOString(),
    });
    ctx.db.addChatMessage({
      id: 'm2',
      role: 'lead',
      agentId: leadId,
      content: 'Da chot xong auth RBAC va dang trien khai batch apply.',
      createdAt: new Date().toISOString(),
    });

    // Disable lead profile to force deterministic local fallback without spawning real codex CLI
    const leadProfile = ctx.db.getProfile(leadId);
    if (leadProfile) {
      ctx.db.upsertProfile({ ...leadProfile, enabled: false });
    }

    const compactRes = await fetch(`${base}/api/chat/compact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(compactRes.status).toBe(200);
    const compactJson = (await compactRes.json()) as { ok: boolean; summary: string };
    expect(compactJson.ok).toBe(true);
    expect(compactJson.summary).toContain('MemRepo');
    // Session ID must be cleared so next Lead turn starts fresh with compacted summary injected
    expect(ctx.db.getKv(`lead_session_id:${leadId}`)).toBeNull();
    expect(ctx.db.getKv('lead_compacted_summary:repo_mem:default')).toContain('MemRepo');
  });

  it('previews overlapping files across multiple completed branches and applies them sequentially', async () => {
    ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-batch-'));
    tmpDirs.push(repoDir);

    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'Test']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a0\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b0\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);

    // Branch 1 edits a.txt and shared.txt
    git(repoDir, ['checkout', '-b', 'agenthub/task_b1']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a1\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base\nfrom-b1\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'branch 1']);

    // Branch 2 edits b.txt and shared.txt (overlap on shared.txt!)
    git(repoDir, ['checkout', 'main']);
    git(repoDir, ['checkout', '-b', 'agenthub/task_b2']);
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b2\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base\nfrom-b2\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'branch 2']);

    // Branch 3 edits clean c.txt (no overlap with b1)
    git(repoDir, ['checkout', 'main']);
    git(repoDir, ['checkout', '-b', 'agenthub/task_b3']);
    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c3\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'branch 3']);

    git(repoDir, ['checkout', 'main']);

    ctx.db.upsertTask(makeTask({ id: 'task_b1', title: 'Task B1', repoPath: repoDir, branchName: 'agenthub/task_b1' }));
    ctx.db.upsertTask(makeTask({ id: 'task_b2', title: 'Task B2', repoPath: repoDir, branchName: 'agenthub/task_b2' }));
    ctx.db.upsertTask(makeTask({ id: 'task_b3', title: 'Task B3', repoPath: repoDir, branchName: 'agenthub/task_b3' }));

    // Preview b1 + b2 detects overlap on shared.txt
    const preview = await ctx.orchestrator.previewBatchApply(['task_b1', 'task_b2']);
    expect(preview.overlaps.map((o) => o.path)).toContain('shared.txt');

    // Sequential apply of non-overlapping b1 + b3 succeeds cleanly
    const cleanApply = await ctx.orchestrator.executeBatchApply(['task_b1', 'task_b3'], 'merge');
    expect(cleanApply.ok).toBe(true);
    expect(cleanApply.results.every((r) => r.ok)).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8')).toContain('a1');
    expect(fs.readFileSync(path.join(repoDir, 'c.txt'), 'utf8')).toContain('c3');
  });

  it('executes scheduled jobs (once, quota_reset), computes analytics, and serves /api/analytics, /api/schedules, /api/push/test', async () => {
    ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });

    const now = new Date().toISOString();
    ctx.db.upsertTask(
      makeTask({
        id: 't_an_1',
        title: 'Done Task',
        repoPath: process.cwd(),
        executorAgentId: 'codex-1',
        status: 'completed',
        criticReviews: [
          {
            criticAgentId: 'claude',
            verdict: 'approve',
            summary: 'Looks good',
            issues: [],
            reviewedAt: now,
          },
        ],
      }),
    );
    ctx.db.upsertTask(
      makeTask({
        id: 't_an_2',
        title: 'Failed Task',
        repoPath: process.cwd(),
        executorAgentId: 'claude',
        status: 'failed',
      }),
    );

    const analytics = computeAnalyticsSummary(ctx.db, 7);
    expect(analytics.periodTotal).toBe(2);
    expect(analytics.periodCompleted).toBe(1);
    expect(analytics.periodFailed).toBe(1);
    expect(analytics.criticTotalReviewed).toBe(1);
    expect(analytics.criticFirstPassRatePct).toBe(100);
    expect(analytics.byDay.length).toBe(7);

    // Test TaskSchedulerService directly (once + quota_reset)
    const triggered: string[] = [];
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const fakeSnapshots: Record<string, QuotaSnapshot> = {
      'codex-1': {
        agentId: 'codex-1',
        provider: 'codex',
        source: 'probe',
        primaryUsedPct: 100,
        resetsAt: pastIso,
        updatedAt: now,
      },
    };
    const scheduler = new TaskSchedulerService(
      ctx.db,
      () => fakeSnapshots,
      async (job) => {
        triggered.push(job.name);
        return 'ok';
      },
    );

    const onceJob = scheduler.create({
      name: 'Once Job',
      prompt: 'Run once',
      triggerKind: 'once',
      runAt: pastIso,
    });
    const qrJob = scheduler.create({
      name: 'Quota Reset Job',
      prompt: 'Run after reset',
      triggerKind: 'quota_reset',
    });
    // Force qrJob nextRunAt to past so tick fires it immediately
    const allJobs = scheduler.list().map((j) =>
      j.id === qrJob.id ? { ...j, nextRunAt: pastIso } : j,
    );
    ctx.db.setKv('scheduled_jobs_v1', allJobs);

    await scheduler.tick();
    expect(triggered).toContain('Once Job');
    expect(triggered).toContain('Quota Reset Job');
    // onceJob disables itself after firing
    expect(scheduler.list().find((j) => j.id === onceJob.id)?.enabled).toBe(false);
    expect(scheduler.list().find((j) => j.id === qrJob.id)?.lastRunAt).toBeTruthy();

    // Verify REST endpoints: /api/analytics, /api/schedules, /api/push/test
    await new Promise<void>((resolve) => ctx!.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = ctx.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.localAdminToken}`,
    };

    const anRes = await fetch(`${base}/api/analytics?days=7`, { headers });
    expect(anRes.status).toBe(200);
    const anJson = (await anRes.json()) as { summary: { periodTotal: number } };
    expect(anJson.summary.periodTotal).toBe(2);

    const createSch = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Hourly check',
        prompt: '/status',
        triggerKind: 'interval',
        everyMinutes: 60,
      }),
    });
    expect(createSch.status).toBe(201);

    const pushRes = await fetch(`${base}/api/push/test`, { method: 'POST', headers });
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { sent: number; failed: number };
    expect(pushJson.sent).toBe(0);
    expect(pushJson.failed).toBe(0);
  });

  it('parses AGY Gemini-only weekly/5h quota (ignoring 3p Claude bucket) and Claude unifiedWindows (5h + 7d)', () => {
    const agyRaw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4267, reset_time: '2026-12-22T12:00:06Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.7189, reset_time: '2026-12-17T04:50:11Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-23T00:54:46Z' },
                { id: '3p-5h', window: '5h', disabled: true, remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    const agySnap = parseProviderProbeOutput('agy', 'agy', agyRaw, 'probe');
    expect(agySnap.status).toBe('ok');
    expect(agySnap.primaryRemainingPct).toBe(71.9);
    expect(agySnap.secondaryRemainingPct).toBe(42.7);
    expect(agySnap.secondary?.resetsAt).toBe('2026-12-22T12:00:06Z');

    const claudeLine = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        resetsAt: 1797552000,
        rateLimitType: 'seven_day',
        utilization: 0.9,
        unifiedWindows: {
          five_hour: { utilization: 0.12, resetsAt: 1797489000, status: 'allowed' },
          seven_day: { utilization: 0.9, resetsAt: 1797552000, status: 'allowed_warning' },
        },
      },
    });
    const claudeSnap = parseClaudeStreamLine('claude', claudeLine, null, 'live_stream');
    expect(claudeSnap).not.toBeNull();
    expect(claudeSnap!.primaryUsedPct).toBe(12);
    expect(claudeSnap!.primaryRemainingPct).toBe(88);
    expect(claudeSnap!.secondaryUsedPct).toBe(90);
    expect(claudeSnap!.secondaryRemainingPct).toBe(10);

    // AGY stream-json extraction (init, step_update, result with structured_output)
    const agyInit = extractTextAndSessionFromCliLine(
      JSON.stringify({ event: 'init', conversation_id: 'conv-agy-1' }),
    );
    expect(agyInit.sessionId).toBe('conv-agy-1');
    const agyStep = extractTextAndSessionFromCliLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-agy-1',
          step_type: 'agent_response',
          text_delta: '{"verdict":"approve","summary":"ok","issues":[]}',
        },
      }),
    );
    expect(agyStep.text).toContain('"approve"');
    const agyRes = extractTextAndSessionFromCliLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-agy-1',
          status: 'SUCCESS',
          structured_output: { verdict: 'approve', summary: 'Tốt', issues: [] },
        },
      }),
    );
    expect(JSON.parse(agyRes.text!)).toEqual({ verdict: 'approve', summary: 'Tốt', issues: [] });
  });
});
