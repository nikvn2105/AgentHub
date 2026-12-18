import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalRequest, TaskRecord, TaskStatus } from '@agenthub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubDatabase } from '../src/db/database.js';
import { GitWorktreeManager, type WorktreeInfo } from '../src/git/worktree-manager.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

const HOUR_MS = 3_600_000;

describe('worktree cleanup', () => {
  let root: string;
  let repo: string;
  let db: AgentHubDatabase;
  let manager: GitWorktreeManager;
  let server: AgentHubServerContext | undefined;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  }

  function hasBranch(wt: WorktreeInfo): boolean {
    return Boolean(git(repo, 'branch', '--list', wt.branchName));
  }

  async function makeTask(id: string, status: TaskStatus, ageHours: number, commit = false) {
    const worktree = await manager.createWorktree(repo, id);
    if (commit) {
      fs.writeFileSync(path.join(worktree.worktreePath, `${id}.txt`), `${id}\n`);
      git(worktree.worktreePath, 'add', '.');
      git(worktree.worktreePath, 'commit', '-m', id);
    }
    const updatedAt = new Date(Date.now() - ageHours * HOUR_MS).toISOString();
    const task: TaskRecord = {
      id, title: id, prompt: id, repoPath: repo,
      worktreePath: worktree.worktreePath, branchName: worktree.branchName, baseCommit: worktree.baseCommit,
      leadAgentId: 'lead', executorAgentId: 'executor', criticAgentId: null,
      status, autonomyMode: 'supervised', handoffLoop: 0, maxHandoffLoops: 1, diffText: '', criticReviews: [],
      quotaBefore: null, quotaLive: null, quotaAfter: null, quotaDelta: null,
      createdAt: new Date(Date.now() - 72 * HOUR_MS).toISOString(), updatedAt, completedAt: updatedAt,
    };
    db.upsertTask(task);
    return worktree;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-cleanup-'));
    vi.stubEnv('AGENTHUB_DATA_DIR', root);
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'AgentHub Test');
    git(repo, 'config', 'user.email', 'test@agenthub.local');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');
    db = await AgentHubDatabase.create(null);
    manager = new GitWorktreeManager(db, async () => 20);
  });

  afterEach(async () => {
    if (server) await server.close();
    else db.close();
    server = undefined;
    fs.rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('uses task update time and skips active, review-needed, pending and in-use worktrees', async () => {
    const recent = await makeTask('recent', 'completed', 2);
    db.upsertTask({ ...db.getTask(recent.taskId)!, completedAt: new Date(Date.now() - 48 * HOUR_MS).toISOString() });
    const running = await makeTask('running', 'running', 30);
    const needsReview = await makeTask('review', 'review_needed', 30);
    const pending = await makeTask('pending', 'completed', 30);
    const applying = await makeTask('applying', 'completed', 30);
    const old = await makeTask('old', 'interrupted', 25);
    const approval: ApprovalRequest = {
      id: 'apr_pending', kind: 'apply_result', taskId: pending.taskId, status: 'pending',
      requestedByAgentId: 'lead', targetAgentId: 'executor', title: 'Apply', summary: 'Apply',
      payload: {}, createdAt: new Date().toISOString(), resolvedAt: null, resolvedBy: null,
    };
    db.upsertApproval(approval);

    const result = await manager.withWorktreeUse(applying.taskId, () => manager.cleanupFinishedWorktrees());
    expect(result.removedWorktrees).toBe(1);
    for (const wt of [recent, running, needsReview, pending, applying]) {
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(hasBranch(wt)).toBe(true);
      expect(db.getWorktree(wt.taskId)?.status).toBe('active');
    }
    expect(fs.existsSync(old.worktreePath)).toBe(false);
    expect(db.getWorktree(old.taskId)?.status).toBe('cleaned');
  });

  it('keeps unapplied work, deletes merged and empty failed branches, and supports diff and apply after cleanup', async () => {
    const unapplied = await makeTask('unapplied', 'completed', 30, true);
    const merged = await makeTask('merged', 'completed', 30, true);
    git(repo, 'merge', '--no-ff', '-m', 'merge externally', merged.branchName);
    const applied = await makeTask('applied', 'completed', 30, true);
    fs.writeFileSync(path.join(repo, 'target.txt'), 'main progressed\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'main progressed');
    expect((await manager.applyWorktreeResult({ ...applied, mode: 'cherry-pick' })).ok).toBe(true);
    const empty = await makeTask('empty', 'failed', 30);
    const dirty = await makeTask('dirty', 'killed', 30);
    fs.writeFileSync(path.join(dirty.worktreePath, 'new.txt'), 'uncommitted\n');

    expect(await manager.cleanupFinishedWorktrees()).toEqual({
      removedWorktrees: 5, deletedBranches: 3, keptBranches: 2, freeGbBefore: 20, freeGbAfter: 20,
    });
    for (const wt of [unapplied, merged, applied, empty, dirty]) {
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      expect(db.getWorktree(wt.taskId)?.status).toBe('cleaned');
      expect(hasBranch(wt)).toBe(wt === unapplied || wt === dirty);
    }
    expect(await manager.getDiff(unapplied.worktreePath)).toContain('+unapplied');
    expect(await manager.getDiffStat(unapplied.worktreePath)).toEqual([
      { path: 'unapplied.txt', additions: 1, deletions: 0, status: 'added' },
    ]);
    expect((await manager.getFileDiff(unapplied.worktreePath, 'unapplied.txt')).diff).toContain('+unapplied');
    expect(await manager.getDiff(dirty.worktreePath)).toContain('+uncommitted');
    expect(await manager.getDiff(merged.worktreePath)).toContain('nhánh Git của tác vụ đã được dọn');
    expect((await manager.applyWorktreeResult({ ...unapplied, mode: 'merge' })).ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'unapplied.txt'), 'utf8')).toContain('unapplied');
    git(repo, 'merge', '--no-ff', '-m', 'merge after cleanup', dirty.branchName);
    expect((await manager.cleanupFinishedWorktrees()).deletedBranches).toBe(2);
  });

  it('shares overlapping runs and reclaims enough space oldest first, including young terminal tasks', async () => {
    const active = await makeTask('running', 'running', 40);
    const oldest = await makeTask('oldest', 'completed', 10, true);
    const older = await makeTask('older', 'failed', 6);
    const newest = await makeTask('newest', 'completed', 1);
    const freeSpace = vi.fn(async () => 4 + 4 * [oldest, older, newest].filter((wt) => !fs.existsSync(wt.worktreePath)).length);
    manager = new GitWorktreeManager(db, freeSpace);
    const onLowDisk = vi.fn();
    const run = manager.cleanupFinishedWorktrees({ onLowDisk });
    expect(manager.cleanupFinishedWorktrees()).toBe(run);
    expect(await run).toEqual({ removedWorktrees: 2, deletedBranches: 1, keptBranches: 1, freeGbBefore: 4, freeGbAfter: 12 });
    expect(onLowDisk).toHaveBeenCalledOnce();
    expect(hasBranch(oldest)).toBe(true);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
    expect(fs.existsSync(active.worktreePath)).toBe(true);
  });

  it('restricts manual cleanup to admins and serves all diff endpoints for cleaned tasks', async () => {
    db.close();
    server = await createAgentHubServer({ startWatcher: false });
    db = server.db;
    manager = server.worktrees;
    db.saveSettings({ ...db.getSettings(), worktreeCleanupEnabled: false, worktreeMinFreeGb: 0 });
    const kept = await makeTask('kept', 'completed', 30, true);
    const removed = await makeTask('removed', 'failed', 30);
    await new Promise<void>((resolve) => server!.server.listen(0, '127.0.0.1', resolve));
    const address = server.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const pairing = await server.auth.createPairingSession(baseUrl);
    const paired = server.auth.exchangePairingCode(pairing.code, 'Test device', 'Test', '127.0.0.1');
    if (!paired.ok) throw new Error('Test pairing failed');
    const remoteToken = paired.token;
    const post = (token?: string) => fetch(`${baseUrl}/api/maintenance/cleanup-worktrees`, {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    expect((await post()).status).toBe(401);
    expect((await post(server.agentToken)).status).toBe(403);
    expect((await post(remoteToken)).status).toBe(403);
    expect(fs.existsSync(kept.worktreePath)).toBe(true);
    const admin = await post(server.localAdminToken);
    expect(admin.status).toBe(200);
    expect(await admin.json()).toMatchObject({ removedWorktrees: 2, deletedBranches: 1, keptBranches: 1 });

    const get = async (id: string, suffix = '') => {
      const response = await fetch(`${baseUrl}/api/tasks/${id}/diff${suffix}`, { headers: { Authorization: `Bearer ${remoteToken}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await get(kept.taskId)).toMatchObject({ diff: expect.stringContaining('+kept') });
    expect(await get(kept.taskId, '/files')).toMatchObject({ 0: { path: 'kept.txt' }, worktreeCleaned: true });
    expect(await get(kept.taskId, '/file?path=kept.txt')).toMatchObject({ diff: expect.stringContaining('+kept') });
    expect(await get(removed.taskId, '/files')).toMatchObject({ message: expect.stringContaining('đã được dọn') });

    const approval = await server.orchestrator.requestApplyResult(kept.taskId);
    await server.orchestrator.resolveApproval(approval.id, 'approved');
    expect(fs.existsSync(path.join(repo, 'kept.txt'))).toBe(true);

    db.saveSettings({ ...db.getSettings(), worktreeMinFreeGb: 10 });
    const stats = await fs.promises.statfs(root);
    vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ ...stats, bavail: 0 });
    const notices = () => db.listChatMessages().filter((message) => message.role === 'system' && message.content.startsWith('Ổ đĩa còn'));
    expect((await post(server.localAdminToken)).status).toBe(200);
    expect((await post(server.localAdminToken)).status).toBe(200);
    expect(notices()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 6 * HOUR_MS);
    expect((await post(server.localAdminToken)).status).toBe(200);
    expect(notices()).toHaveLength(2);
  });
});
