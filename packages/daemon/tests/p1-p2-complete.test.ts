import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';
import { AgentHubDatabase } from '../src/db/database.js';
import { GitWorktreeManager, resolveWorktreesBaseDir } from '../src/git/worktree-manager.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import { QuotaRealtimeWatcher } from '../src/quota/watcher.js';
import { HybridQuotaEngine } from '../src/quota/quota-engine.js';
import { parseStructuredStreamCard } from '../src/orchestrator/stream-cards.js';
import { createDaemonLogger } from '../src/observability/logger.js';
import { ROUTE_POLICIES } from '../src/security/rbac.js';
import { AgentProcessRunner } from '../src/agents/process-runner.js';

const FIXTURES_DIR = path.resolve(import.meta.dirname, '..', 'test', 'fixtures', 'stream');

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@agenthub.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'AgentHub Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

describe('P1 & P2 Complete Verification Suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  // =========================================================================
  // A1-A5 + #20: Worktree outside repo, Unicode/spaces paths, dirty snapshot,
  // DB GC, Apply (merge + conflict abort), Paginated diff + oversized notice
  // =========================================================================
  it('A1-A5 & #20: worktree outside repo with Vietnamese/spaces path, dirty snapshot, apply merge & conflict, paginated diff, DB GC', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1p2-'));
    const repoDir = path.join(tmpRoot, 'Dự án Tiếng Việt có dấu cách');
    initGitRepo(repoDir);
    const db = await AgentHubDatabase.create(null);
    const mgr = new GitWorktreeManager(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // A2: Dirty repo detection + snapshot strategy preserves working tree
    fs.mkdirSync(path.join(repoDir, '.agenthub'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 2; // dirty\n', 'utf8');
    expect((await mgr.isRepoDirty(repoDir)).dirty).toBe(true);

    const wtSnap = await mgr.createWorktree(repoDir, 'task-snap-01', 'snapshot');
    cleanups.push(async () => {
      try {
        await mgr.cleanupWorktree(repoDir, 'task-snap-01');
      } catch {
        // already cleaned
      }
    });

    // A1: Outside repo & .agenthub/ excluded
    expect(wtSnap.worktreePath.startsWith(resolveWorktreesBaseDir())).toBe(true);
    expect(wtSnap.worktreePath.startsWith(repoDir)).toBe(false);
    expect(fs.readFileSync(path.join(wtSnap.worktreePath, 'index.ts'), 'utf8')).toContain('v = 2');
    const excludeFile = path.join(repoDir, '.git', 'info', 'exclude');
    expect(fs.readFileSync(excludeFile, 'utf8')).toContain('.agenthub/');

    // A3: Persisted in DB
    expect(db.getWorktree('task-snap-01')?.worktreePath).toBe(wtSnap.worktreePath);

    // Commit a change inside worktree + add an oversized untracked file (> 256 KB)
    fs.writeFileSync(path.join(wtSnap.worktreePath, 'feature.ts'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', 'feature.ts'], { cwd: wtSnap.worktreePath });
    execFileSync('git', ['commit', '-m', 'add feature'], { cwd: wtSnap.worktreePath });
    fs.writeFileSync(path.join(wtSnap.worktreePath, 'huge.txt'), 'A'.repeat(300 * 1024), 'utf8');

    // A5: Paginated diff stat + per-file diff + oversized warning
    const statFiles = await mgr.getDiffStat(wtSnap.worktreePath, wtSnap.baseCommit);
    expect(statFiles.some((f) => f.path === 'feature.ts')).toBe(true);
    expect(statFiles.some((f) => f.path === 'huge.txt' && f.tooLarge)).toBe(true);

    const featureDiff = await mgr.getFileDiff(wtSnap.worktreePath, 'feature.ts', wtSnap.baseCommit);
    expect(featureDiff.diff).toContain('+export const ok = true;');
    const hugeDiff = await mgr.getFileDiff(wtSnap.worktreePath, 'huge.txt', wtSnap.baseCommit);
    expect(hugeDiff.tooLarge).toBe(true);
    expect(hugeDiff.diff).toContain('quá lớn');

    // Clean dirty file on main so we can test clean merge & conflict abort
    execFileSync('git', ['checkout', '--', 'index.ts'], { cwd: repoDir });
    fs.rmSync(path.join(wtSnap.worktreePath, 'huge.txt'), { force: true });

    // A4: Apply merge cleanly on a fresh head-based worktree
    const wtClean = await mgr.createWorktree(repoDir, 'task-merge-01', 'head');
    cleanups.push(async () => {
      try {
        await mgr.cleanupWorktree(repoDir, 'task-merge-01');
      } catch {
        // already cleaned
      }
    });
    fs.writeFileSync(path.join(wtClean.worktreePath, 'merged.ts'), 'export const merged = 1;\n', 'utf8');
    execFileSync('git', ['add', 'merged.ts'], { cwd: wtClean.worktreePath });
    execFileSync('git', ['commit', '-m', 'add merged'], { cwd: wtClean.worktreePath });

    const mergeRes = await mgr.applyWorktreeResult({
      repoPath: repoDir,
      taskId: 'task-merge-01',
      branchName: wtClean.branchName,
      baseCommit: wtClean.baseCommit,
      mode: 'merge',
      targetBranch: 'main',
    });
    expect(mergeRes.ok).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'merged.ts'))).toBe(true);

    // A4: Conflict abort returns conflict file list without leaving main repo dirty
    const wtConflict = await mgr.createWorktree(repoDir, 'task-conf-01', 'head');
    cleanups.push(async () => {
      try {
        await mgr.cleanupWorktree(repoDir, 'task-conf-01');
      } catch {
        // already cleaned
      }
    });
    fs.writeFileSync(path.join(wtConflict.worktreePath, 'index.ts'), 'export const v = 999;\n', 'utf8');
    execFileSync('git', ['add', 'index.ts'], { cwd: wtConflict.worktreePath });
    execFileSync('git', ['commit', '-m', 'branch edit'], { cwd: wtConflict.worktreePath });

    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 777;\n', 'utf8');
    execFileSync('git', ['add', 'index.ts'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'main edit'], { cwd: repoDir });

    const confRes = await mgr.applyWorktreeResult({
      repoPath: repoDir,
      taskId: 'task-conf-01',
      branchName: wtConflict.branchName,
      baseCommit: wtConflict.baseCommit,
      mode: 'merge',
      targetBranch: 'main',
    });
    expect(confRes.ok).toBe(false);
    expect(confRes.conflicts).toContain('index.ts');

    // A3: A worktree without a matching terminal task is ineligible for automatic cleanup.
    await mgr.cleanupFinishedWorktrees();
    expect(fs.existsSync(wtClean.worktreePath)).toBe(true);
  });

  // =========================================================================
  // A6: Non-git workspace blocked by default until approved
  // =========================================================================
  it('A6: blocks non-git workspace by default and creates explicit non_git_workspace approval', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-nongit-'));
    const ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });
    cleanups.push(async () => {
      await ctx.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      autonomyMode: 'autonomous',
      allowedWorkspaceRoots: [tmpDir],
      defaultRepoPath: tmpDir,
    });

    const res = await ctx.orchestrator.dispatchTask({
      title: 'Non-git test',
      prompt: 'Chạy trong thư mục không có .git',
      repoPath: tmpDir,
    });
    expect(res.approval).toBeDefined();
    expect(res.approval?.kind).toBe('non_git_workspace');
    expect(res.approval?.summary).toContain('không cô lập');
  });

  // =========================================================================
  // B7-B9: Claude CLAUDE_CONFIG_DIR watcher, task-scoped delta, chat pagination
  // =========================================================================
  it('B7-B9: Claude watcher respects CLAUDE_CONFIG_DIR, quota delta is task-scoped, chat returns newest DESC + before pagination', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-b789-'));
    const claudeDir = path.join(tmpDir, 'custom-claude-config');
    fs.mkdirSync(claudeDir, { recursive: true });
    const db = await AgentHubDatabase.create(null);
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // B7: Claude watcher reads from profile.env.CLAUDE_CONFIG_DIR
    const claudeProfile = db.listProfiles().find((p) => p.provider === 'claude')!;
    db.upsertProfile({
      ...claudeProfile,
      env: { ...(claudeProfile.env ?? {}), CLAUDE_CONFIG_DIR: claudeDir },
    });
    const observed: string[] = [];
    const watcher = new QuotaRealtimeWatcher((snap) => observed.push(snap.agentId), db);
    watcher.configureProfiles(db.listProfiles());
    fs.writeFileSync(
      path.join(claudeDir, 'session.jsonl'),
      `${JSON.stringify({ type: 'result', usage: { input_tokens: 100, output_tokens: 50 } })}\n`,
      'utf8',
    );
    await watcher.scanOnce();
    expect(observed).toContain(claudeProfile.id);

    // B8: Task-scoped quota delta does not subtract unrelated cumulative history
    const pool = new CodexPoolManager(db);
    const engine = new HybridQuotaEngine(db, pool);
    const beforeSnap = {
      agentId: 'codex-1',
      provider: 'codex' as const,
      status: 'ok' as const,
      source: 'rollout_file' as const,
      confidence: 'high' as const,
      observedAt: new Date().toISOString(),
      capturedAt: new Date().toISOString(),
      primary: { usedPct: 40, remainingPct: 60, windowMinutes: 300, resetsAt: null },
      secondary: { usedPct: 20, remainingPct: 80, windowMinutes: 10080, resetsAt: null },
      primaryUsedPct: 40,
      primaryRemainingPct: 60,
      primaryWindowMinutes: 300,
      secondaryUsedPct: 20,
      secondaryRemainingPct: 80,
      secondaryWindowMinutes: 10080,
      resetAt: null,
      tokenUsage: { inputTokens: 1000, cacheReadInputTokens: 0, outputTokens: 200, totalCostUsd: 0 },
      rawSummary: 'before',
    };
    const taskLiveSnap = {
      ...beforeSnap,
      source: 'live_stream' as const,
      primary: { usedPct: 46, remainingPct: 54, windowMinutes: 300, resetsAt: null },
      primaryUsedPct: 46,
      primaryRemainingPct: 54,
      tokenUsage: { inputTokens: 250, cacheReadInputTokens: 0, outputTokens: 80, totalCostUsd: 0 },
      rawSummary: 'task live',
    };
    const { delta } = await engine.postCheckAndComputeDelta(
      'task-delta-1',
      'codex-1',
      beforeSnap,
      taskLiveSnap,
    );
    expect(delta.deltaInputTokens).toBe(250);

    // B9: Chat pagination returns newest messages in ascending order and supports beforeId
    for (let i = 1; i <= 5; i++) {
      db.addChatMessage({
        id: `msg-${i}`,
        role: 'user',
        content: `Tin nhắn ${i}`,
        createdAt: `2026-01-01T00:00:0${i}.000Z`,
      });
    }
    const latestTwo = db.listChatMessages(2);
    expect(latestTwo.map((m) => m.id)).toEqual(['msg-4', 'msg-5']);
    const olderTwo = db.listChatMessages(2, 'msg-4');
    expect(olderTwo.map((m) => m.id)).toEqual(['msg-2', 'msg-3']);
  });

  // =========================================================================
  // D13: Structured stream cards from verified Codex & Claude fixtures
  // =========================================================================
  it('D13: parses Codex and Claude stream JSONL fixtures into structured cards', () => {
    const codexLines = fs
      .readFileSync(path.join(FIXTURES_DIR, 'codex-exec-stream.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);
    const codexCards = codexLines
      .map((line) => parseStructuredStreamCard(line))
      .filter((c) => c !== null);
    expect(codexCards.map((c) => c!.kind)).toEqual([
      'thinking',
      'shell',
      'file_edit',
      'text',
      'usage',
    ]);

    const claudeLines = fs
      .readFileSync(path.join(FIXTURES_DIR, 'claude-stream-json.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);
    const claudeCards = claudeLines
      .map((line) => parseStructuredStreamCard(line))
      .filter((c) => c !== null);
    expect(claudeCards.map((c) => c!.kind)).toEqual(['thinking', 'shell', 'text', 'usage']);
  });

  // =========================================================================
  // D17: Smart Codex Pool scoring + backup account reservation
  // =========================================================================
  it('D17: selects Codex account by score (remaining * urgency - active) and respects reserveBackupAccount', async () => {
    const db = await AgentHubDatabase.create(null);
    cleanups.push(() => db.close());

    // Keep only codex-1 and codex-2 enabled
    for (const p of db.listProfiles()) {
      if (p.poolGroup === 'codex-pool' && p.id !== 'codex-1' && p.id !== 'codex-2') {
        db.upsertProfile({ ...p, enabled: false });
      }
    }
    const now = new Date().toISOString();
    db.saveQuotaSnapshot({
      agentId: 'codex-1',
      provider: 'codex',
      status: 'ok',
      source: 'rollout_file',
      confidence: 'high',
      observedAt: now,
      capturedAt: now,
      primary: { usedPct: 20, remainingPct: 80, windowMinutes: 300, resetsAt: null },
      secondary: { usedPct: 20, remainingPct: 80, windowMinutes: 10080, resetsAt: null },
      primaryUsedPct: 20,
      primaryRemainingPct: 80,
      primaryWindowMinutes: 300,
      secondaryUsedPct: 20,
      secondaryRemainingPct: 80,
      secondaryWindowMinutes: 10080,
      resetAt: null,
      tokenUsage: { inputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalCostUsd: 0 },
      rawSummary: 'c1',
    });
    db.saveQuotaSnapshot({
      agentId: 'codex-2',
      provider: 'codex',
      status: 'ok',
      source: 'rollout_file',
      confidence: 'high',
      observedAt: now,
      capturedAt: now,
      primary: { usedPct: 30, remainingPct: 70, windowMinutes: 300, resetsAt: null },
      secondary: { usedPct: 30, remainingPct: 70, windowMinutes: 10080, resetsAt: null },
      primaryUsedPct: 30,
      primaryRemainingPct: 70,
      primaryWindowMinutes: 300,
      secondaryUsedPct: 30,
      secondaryRemainingPct: 70,
      secondaryWindowMinutes: 10080,
      resetAt: null,
      tokenUsage: { inputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalCostUsd: 0 },
      rawSummary: 'c2',
    });

    const pool = new CodexPoolManager(db);
    // codex-1 has 1 active task -> score 80 - 25 = 55; codex-2 has 0 active -> score 70
    const sel1 = pool.selectAccount(new Map(), undefined, new Date(), {
      activeTasksByAccount: new Map([['codex-1', 1]]),
      urgency: 'normal',
    });
    expect(sel1?.profile.id).toBe('codex-2');
    expect(sel1?.reason).toContain('điểm');

    // Reserve backup account for normal urgency: only codex-1 (higher remaining) is reserved, codex-2 runs
    db.saveSettings({
      ...db.getSettings(),
      codexPool: { ...db.getSettings().codexPool, reserveBackupAccount: true },
    });
    const selReserve = pool.selectAccount(new Map(), undefined, new Date(), { urgency: 'normal' });
    expect(selReserve?.profile.id).toBe('codex-2');

    // High urgency CAN use the reserved backup account (codex-1)
    const selUrgent = pool.selectAccount(new Map(), undefined, new Date(), { urgency: 'high' });
    expect(selUrgent?.profile.id).toBe('codex-1');
  });

  // =========================================================================
  // C10, D18, D19, D21, D22: WS seq replay, Push, Pino redact, Diagnostics,
  // Audit Log, Remote Approval PIN, and Auto-generated RBAC matrix
  // =========================================================================
  it('C10, D18, D19, D21, D22: WS seq replay, Web Push, pino redact, diagnostics, audit log, remote PIN & full RBAC route matrix', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-http-p2-'));
    const logFile = path.join(tmpDir, 'structured.log');
    const logger = createDaemonLogger(logFile);
    logger.info({ token: 'super-secret-jwt', OPENAI_API_KEY: 'sk-secret', msg: 'audit test' });

    const ctx: AgentHubServerContext = await createAgentHubServer({
      dbPath: null,
      startWatcher: false,
    });
    await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
    const addr = ctx.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 4789;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await ctx.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // D19: Pino log redacted secrets
    const logContent = fs.readFileSync(logFile, 'utf8');
    expect(logContent).not.toContain('super-secret-jwt');
    expect(logContent).not.toContain('sk-secret');
    expect(logContent).toContain('[REDACTED]');

    // Pair a remote device + set Shell PIN
    const pairSession = await ctx.auth.createPairingSession(baseUrl);
    const pairRes = await fetch(`${baseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairSession.code, deviceName: 'iPhone Test' }),
    });
    expect(pairRes.status).toBe(200);
    const { token: remoteToken } = (await pairRes.json()) as { token: string };
    ctx.auth.setShellPin('246810');

    // Remote can switch Lead/Executor/Critic & autonomyMode via /api/session/roles, but NOT admin settings
    const roleOk = await fetch(`${baseUrl}/api/session/roles`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({ autonomyMode: 'supervised', executorTarget: 'codex-pool' }),
    });
    expect(roleOk.status).toBe(200);

    const roleRejectAdminField = await fetch(`${baseUrl}/api/session/roles`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({ allowedWorkspaceRoots: ['C:\\'] }),
    });
    expect(roleRejectAdminField.status).toBe(400);

    const agentRoleBlocked = await fetch(`${baseUrl}/api/session/roles`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.agentToken}`,
      },
      body: JSON.stringify({ autonomyMode: 'autonomous' }),
    });
    expect(agentRoleBlocked.status).toBe(403);

    // D18: VAPID public key + push subscribe with remote token
    const vapidRes = await fetch(`${baseUrl}/api/push/vapid-public-key`, {
      headers: { Authorization: `Bearer ${remoteToken}` },
    });
    expect(vapidRes.status).toBe(200);
    const { publicKey } = (await vapidRes.json()) as { publicKey: string };
    expect(publicKey.length).toBeGreaterThan(20);

    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({
        endpoint: 'https://push.example.test/sub-1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      }),
    });
    expect(subRes.status).toBe(201);

    // D19: Diagnostics endpoint
    const diagRes = await fetch(`${baseUrl}/api/diagnostics`, {
      headers: { Authorization: `Bearer ${ctx.localAdminToken}` },
    });
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as { pid: number; nodeVersion: string; mcpEndpoint: string };
    expect(diag.pid).toBe(process.pid);
    expect(diag.nodeVersion).toBe(process.version);
    expect(diag.mcpEndpoint).toContain('/mcp');

    // D21: requirePinForRemoteApproval blocks remote without x-shell-token, allows after unlock & records audit
    ctx.db.saveSettings({ ...ctx.db.getSettings(), requirePinForRemoteApproval: true });
    const apr = ctx.db.upsertApproval({
      id: 'apr-pin-test',
      taskId: null,
      kind: 'external_action',
      title: 'Test PIN Approval',
      summary: 'Cần PIN từ xa',
      payload: { prompt: 'hello' },
      status: 'pending',
      createdAt: new Date().toISOString(),
    });

    const blockedApr = await fetch(`${baseUrl}/api/approvals/${apr.id}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(blockedApr.status).toBe(403);

    const unlockRes = await fetch(`${baseUrl}/api/remote/shell-unlock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({ pin: '246810' }),
    });
    const { shellToken } = (await unlockRes.json()) as { shellToken: string };

    const okApr = await fetch(`${baseUrl}/api/approvals/${apr.id}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
        'x-shell-token': shellToken,
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(okApr.status).toBe(200);

    const auditRes = await fetch(`${baseUrl}/api/audit-log`, {
      headers: { Authorization: `Bearer ${ctx.localAdminToken}` },
    });
    const { entries } = (await auditRes.json()) as { entries: Array<{ action: string }> };
    expect(entries.some((e) => e.action === 'device_paired')).toBe(true);
    expect(entries.some((e) => e.action === 'approval_approved')).toBe(true);

    // C10: WS seq & replay after reconnect
    ctx.broadcast({ type: 'settings_updated', settings: ctx.db.getSettings() });
    ctx.broadcast({ type: 'profiles_updated', profiles: ctx.db.listProfiles() });
    const ticketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.localAdminToken}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const replayed = await new Promise<Array<{ type: string; seq?: number }>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?lastSeq=1`, [
        'agenthub-v1',
        `agenthub-ticket.${ticket}`,
      ]);
      const received: Array<{ type: string; seq?: number }> = [];
      ws.on('message', (data) => {
        received.push(JSON.parse(String(data)) as { type: string; seq?: number });
        if (received.length >= 1) {
          ws.close();
          resolve(received);
        }
      });
      ws.on('error', reject);
      setTimeout(() => {
        ws.close();
        resolve(received);
      }, 1500);
    });
    expect(replayed.length).toBeGreaterThanOrEqual(1);
    expect(typeof replayed[0].seq).toBe('number');
    expect(replayed[0].seq!).toBeGreaterThan(1);

    // D22: Auto-generated RBAC matrix from ROUTE_POLICIES for every route & role
    const roleTokens: Array<{ role: 'anon' | 'admin' | 'remote' | 'agent'; token?: string }> = [
      { role: 'anon' },
      { role: 'admin', token: ctx.localAdminToken },
      { role: 'remote', token: remoteToken },
      { role: 'agent', token: ctx.agentToken },
    ];

    for (const policy of ROUTE_POLICIES) {
      const samplePath = policy.pattern.replace(/:[^/]+/g, 'nonexistent-id');
      const method = policy.method;

      for (const { role, token } of roleTokens) {
        if (samplePath === '/api/shutdown' && role === 'admin') continue;
        if (samplePath === '/api/kill-switch' && role === 'admin') continue;

        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        if (method === 'POST' || method === 'PUT') headers['Content-Type'] = 'application/json';

        const res = await fetch(`${baseUrl}${samplePath}`, {
          method,
          headers,
          body: method === 'POST' || method === 'PUT' ? '{}' : undefined,
        });

        if (policy.allowedScopes === 'public') {
          // Public routes pass RBAC middleware (handler itself may return 400/401 for missing pairing code/refreshToken)
          const bodyText = await res.text();
          expect(bodyText, `${method} ${samplePath} as ${role}`).not.toContain('Thiếu Bearer token xác thực');
          expect(res.status, `${method} ${samplePath} as ${role}`).not.toBe(403);
        } else if (role === 'anon') {
          expect(res.status, `${method} ${samplePath} as anon`).toBe(401);
        } else if (!policy.allowedScopes.includes(role)) {
          expect(res.status, `${method} ${samplePath} as ${role}`).toBe(403);
        } else {
          // Allowed role must pass auth middleware (status may be 200/201/400/404/406 depending on payload, never 401)
          expect(res.status, `${method} ${samplePath} as ${role}`).not.toBe(401);
        }
      }
    }
  });

  // =========================================================================
  // D22: Integration test with fake-codex & fake-claude CLI emitting JSONL
  // =========================================================================
  it('D22: executes fake-codex and fake-claude CLI scripts (with .cmd shim on Windows) and parses JSONL', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-fakecli-'));
    const repoDir = path.join(tmpDir, 'repo');
    initGitRepo(repoDir);

    const fakeCodexJs = path.join(tmpDir, 'fake-codex.js');
    const codexFixture = fs.readFileSync(path.join(FIXTURES_DIR, 'codex-exec-stream.jsonl'), 'utf8');
    fs.writeFileSync(
      fakeCodexJs,
      `process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(${JSON.stringify(codexFixture)}); });`,
      'utf8',
    );
    const fakeCmdPath =
      process.platform === 'win32' ? path.join(tmpDir, 'fake-codex.cmd') : path.join(tmpDir, 'fake-codex');
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeCmdPath, `@echo off\r\n"${process.execPath}" "${fakeCodexJs}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(fakeCmdPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeCodexJs}" "$@"\n`, 'utf8');
      fs.chmodSync(fakeCmdPath, 0o755);
    }

    const ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });
    cleanups.push(async () => {
      await ctx.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const codex1 = ctx.db.getProfile('codex-1')!;
    ctx.db.upsertProfile({
      ...codex1,
      cliCommand: fakeCmdPath,
      cliArgs: [],
      promptInput: 'stdin',
    });
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      autonomyMode: 'autonomous',
      allowedWorkspaceRoots: [repoDir],
      defaultRepoPath: repoDir,
      maxHandoffLoops: 1,
    });

    const dispatched = await ctx.orchestrator.dispatchTask({
      title: 'Fake Codex JSONL integration',
      prompt: 'Chạy fake codex',
      repoPath: repoDir,
      executorTarget: 'codex-1',
    });
    expect(dispatched.task).toBeDefined();

    // Wait for task completion
    const taskId = dispatched.task!.id;
    for (let i = 0; i < 40; i++) {
      const t = ctx.db.getTask(taskId);
      if (t && ['completed', 'failed', 'review_needed'].includes(t.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    ctx.orchestrator.flushLogs();
    const logs = ctx.db.getTaskLogs(taskId, 0, 100).logs;
    const parsedCards = logs
      .map((l) => parseStructuredStreamCard(l.text))
      .filter((c) => c !== null);
    expect(parsedCards.length).toBeGreaterThanOrEqual(4);
    expect(parsedCards.some((c) => c!.kind === 'shell')).toBe(true);
    expect(parsedCards.some((c) => c!.kind === 'file_edit')).toBe(true);
    expect(parsedCards.some((c) => c!.kind === 'usage')).toBe(true);

    // Ensure runner type import stays used for compile safety
    const _runnerCheck: AgentProcessRunner | null = null;
    expect(_runnerCheck).toBeNull();
  });
});
