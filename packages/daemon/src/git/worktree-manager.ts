import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  taskId: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

export class GitWorktreeManager {
  private activeWorktrees = new Map<string, WorktreeInfo>();

  private async git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 20_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.trim();
  }

  async isGitRepo(repoPath: string): Promise<boolean> {
    if (!repoPath || !fs.existsSync(repoPath)) return false;
    try {
      const out = await this.git(repoPath, ['rev-parse', '--is-inside-work-tree']);
      return out === 'true';
    } catch {
      return false;
    }
  }

  async createWorktree(repoPath: string, taskId: string): Promise<WorktreeInfo> {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const worktreesRoot = path.join(repoPath, '.agenthub', 'worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });

    const worktreePath = path.join(worktreesRoot, safeId);
    const branchName = `agenthub/${safeId}`;
    const baseCommit = await this.git(repoPath, ['rev-parse', 'HEAD']);

    if (fs.existsSync(worktreePath)) {
      await this.cleanupWorktree(repoPath, safeId);
    }

    await this.git(repoPath, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit]);

    const info: WorktreeInfo = {
      taskId: safeId,
      repoPath,
      worktreePath,
      branchName,
      baseCommit,
    };
    this.activeWorktrees.set(safeId, info);
    return info;
  }

  async getDiff(worktreePath: string, baseCommit?: string): Promise<string> {
    if (!fs.existsSync(worktreePath)) return '';
    try {
      // Include tracked diffs + list of untracked files
      const trackedDiff = baseCommit
        ? await this.git(worktreePath, ['diff', baseCommit])
        : await this.git(worktreePath, ['diff', 'HEAD']);

      const untrackedRaw = await this.git(worktreePath, [
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      const untrackedFiles = untrackedRaw
        .split(/\r?\n/)
        .map((f) => f.trim())
        .filter(Boolean);

      const parts: string[] = [];
      if (trackedDiff) parts.push(trackedDiff);

      for (const rel of untrackedFiles) {
        const abs = path.join(worktreePath, rel);
        try {
          const content = fs.readFileSync(abs, 'utf8');
          const lines = content.split(/\r?\n/).map((l) => `+${l}`).join('\n');
          parts.push(
            `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${content.split(/\r?\n/).length} @@\n${lines}`,
          );
        } catch {
          parts.push(`diff --git a/${rel} b/${rel}\nnew file (binary or unreadable)`);
        }
      }

      return parts.join('\n\n');
    } catch {
      return '';
    }
  }

  async cleanupWorktree(repoPath: string, taskId: string): Promise<void> {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const info = this.activeWorktrees.get(safeId);
    const worktreePath = info?.worktreePath ?? path.join(repoPath, '.agenthub', 'worktrees', safeId);
    const branchName = info?.branchName ?? `agenthub/${safeId}`;

    try {
      await this.git(repoPath, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
      try {
        await this.git(repoPath, ['worktree', 'prune']);
      } catch {
        // ignore
      }
    }

    try {
      await this.git(repoPath, ['branch', '-D', branchName]);
    } catch {
      // Branch may already be deleted
    }

    this.activeWorktrees.delete(safeId);
  }

  listActiveWorktrees(): WorktreeInfo[] {
    return Array.from(this.activeWorktrees.values());
  }
}
