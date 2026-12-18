import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitWorktreeManager, resolveWorktreesBaseDir } from '../src/git/worktree-manager.js';
import { trivialDiffLineCount } from '../src/orchestrator/lead-critic-cli.js';

describe('GitWorktreeManager', () => {
  let repoDir: string;
  let manager: GitWorktreeManager;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-git-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@agenthub.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'AgentHub Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });
    manager = new GitWorktreeManager();
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('creates an isolated worktree, extracts tracked + untracked diff, and cleans up cleanly', async () => {
    expect(await manager.isGitRepo(repoDir)).toBe(true);

    const wt = await manager.createWorktree(repoDir, 'task-wt-01');
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    expect(wt.branchName).toBe('agenthub/task-wt-01');
    expect(wt.worktreePath.startsWith(resolveWorktreesBaseDir())).toBe(true);
    expect(wt.worktreePath.startsWith(repoDir)).toBe(false);

    // Modify tracked file and create untracked file inside isolated worktree only
    fs.writeFileSync(path.join(wt.worktreePath, 'app.txt'), 'line 1\nline 2 from executor\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'new-feature.ts'), 'export const x = 42;\n');

    // Main repo remains completely untouched
    expect(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8')).toBe('line 1\n');
    expect(fs.existsSync(path.join(repoDir, 'new-feature.ts'))).toBe(false);

    const diff = await manager.getDiff(wt.worktreePath, wt.baseCommit);
    expect(diff).toContain('+line 2 from executor');
    expect(diff).toContain('new-feature.ts');
    expect(diff).toContain('+export const x = 42;');
    expect(trivialDiffLineCount(diff)).toBe(2);

    fs.writeFileSync(path.join(wt.worktreePath, 'icon.png'), Buffer.from([0, 1, 2]));
    expect(trivialDiffLineCount(await manager.getDiff(wt.worktreePath, wt.baseCommit))).toBeNull();

    // Cleanup removes directory and branch
    await manager.cleanupWorktree(repoDir, 'task-wt-01');
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(manager.listActiveWorktrees().length).toBe(0);
  });
});
