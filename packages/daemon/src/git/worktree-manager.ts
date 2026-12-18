import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ApplyResultMode,
  DiffFileSummary,
  WorktreeBaseStrategy,
} from '@agenthub/shared';
import type { AgentHubDatabase, WorktreeRecord } from '../db/database.js';

const execFileAsync = promisify(execFile);

const MAX_UNTRACKED_FILE_BYTES = 256 * 1024; // 256 KB per untracked file
const MAX_TOTAL_DIFF_BYTES = 2 * 1024 * 1024; // 2 MB cap for combined diff

export interface WorktreeInfo {
  taskId: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  baseStrategy: WorktreeBaseStrategy;
}

export interface ApplyWorktreeOutcome {
  ok: boolean;
  mode: ApplyResultMode;
  targetBranch?: string;
  conflicts?: string[];
  prCommand?: string;
  message: string;
}

export function resolveWorktreesBaseDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.AGENTHUB_DATA_DIR?.trim()) {
    return path.join(env.AGENTHUB_DATA_DIR.trim(), 'wt');
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AgentHub', 'wt');
  }
  return path.join(os.homedir(), '.local', 'share', 'agenthub', 'wt');
}

function shortRepoHash(repoPath: string): string {
  let canonical = path.resolve(repoPath);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {
    // use resolved path if repo doesn't exist yet
  }
  return crypto
    .createHash('sha256')
    .update(process.platform === 'win32' ? canonical.toLowerCase() : canonical)
    .digest('hex')
    .slice(0, 8);
}

function shortTaskId(taskId: string): string {
  const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safe.length <= 16) return safe;
  return `${safe.slice(0, 8)}_${crypto.createHash('sha256').update(safe).digest('hex').slice(0, 6)}`;
}

export class GitWorktreeManager {
  private fallbackWorktrees = new Map<string, WorktreeRecord>();

  constructor(private readonly db?: AgentHubDatabase) {}

  private async git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 25_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.trim();
  }

  private saveRecord(record: WorktreeRecord): void {
    if (this.db) this.db.upsertWorktree(record);
    else this.fallbackWorktrees.set(record.taskId, record);
  }

  private loadRecord(taskId: string): WorktreeRecord | null {
    return this.db ? this.db.getWorktree(taskId) : (this.fallbackWorktrees.get(taskId) ?? null);
  }

  private removeRecord(taskId: string): void {
    if (this.db) this.db.deleteWorktree(taskId);
    else this.fallbackWorktrees.delete(taskId);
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

  async isRepoDirty(repoPath: string): Promise<{ dirty: boolean; changedCount: number }> {
    try {
      const status = await this.git(repoPath, ['status', '--porcelain']);
      const lines = status.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return { dirty: lines.length > 0, changedCount: lines.length };
    } catch {
      return { dirty: false, changedCount: 0 };
    }
  }

  private ensureGitInfoExclude(repoPath: string): void {
    try {
      const legacyDir = path.join(repoPath, '.agenthub');
      const excludePath = path.join(repoPath, '.git', 'info', 'exclude');
      if (!fs.existsSync(legacyDir) || !fs.existsSync(excludePath)) return;
      const content = fs.readFileSync(excludePath, 'utf8');
      if (!content.split(/\r?\n/).some((line) => line.trim() === '.agenthub/')) {
        fs.appendFileSync(excludePath, `${content.endsWith('\n') ? '' : '\n'}.agenthub/\n`, 'utf8');
      }
    } catch {
      // Non-fatal if repo uses gitdir file or read-only .git/info/exclude
    }
  }

  async createWorktree(
    repoPath: string,
    taskId: string,
    baseStrategy: WorktreeBaseStrategy = 'head',
  ): Promise<WorktreeInfo> {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const repoHash = shortRepoHash(repoPath);
    const shortId = shortTaskId(safeId);
    const worktreesRoot = path.join(resolveWorktreesBaseDir(), repoHash);
    fs.mkdirSync(worktreesRoot, { recursive: true });
    this.ensureGitInfoExclude(repoPath);

    const worktreePath = path.join(worktreesRoot, shortId);
    const branchName = `agenthub/${shortId}`;

    let baseCommit = await this.git(repoPath, ['rev-parse', 'HEAD']);
    if (baseStrategy === 'snapshot') {
      // `git stash create` creates a dangling commit capturing tracked uncommitted changes without touching working tree
      const stashCommit = await this.git(repoPath, ['stash', 'create']).catch(() => '');
      if (stashCommit && /^[0-9a-f]{7,40}$/i.test(stashCommit)) {
        baseCommit = stashCommit;
      }
    }

    if (fs.existsSync(worktreePath)) {
      await this.cleanupWorktree(repoPath, safeId);
    }

    let lastWtErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.git(repoPath, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit]);
        lastWtErr = null;
        break;
      } catch (err) {
        lastWtErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 2 && /lock|index\.lock|config\.lock|Permission denied|EBUSY/i.test(msg)) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 350 : 900));
          continue;
        }
        break;
      }
    }
    if (lastWtErr) throw lastWtErr;

    const record: WorktreeRecord = {
      taskId: safeId,
      repoPath,
      worktreePath,
      branchName,
      baseCommit,
      baseStrategy,
      status: 'active',
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.saveRecord(record);

    return {
      taskId: safeId,
      repoPath,
      worktreePath,
      branchName,
      baseCommit,
      baseStrategy,
    };
  }

  async getDiffStat(worktreePath: string, baseCommit?: string): Promise<DiffFileSummary[]> {
    if (!fs.existsSync(worktreePath)) return [];
    const files = new Map<string, DiffFileSummary>();

    try {
      // Compare baseCommit directly to working tree (captures both commits on HEAD and uncommitted edits)
      const numstat = await this.git(worktreePath, [
        'diff',
        '--numstat',
        baseCommit || 'HEAD',
      ]);
      for (const line of numstat.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [addStr, delStr, ...pathParts] = line.split('\t');
        const filePath = pathParts.join('\t').trim();
        if (!filePath) continue;
        const additions = addStr === '-' ? 0 : Number(addStr) || 0;
        const deletions = delStr === '-' ? 0 : Number(delStr) || 0;
        files.set(filePath, {
          path: filePath,
          additions,
          deletions,
          status: 'modified',
        });
      }

      const nameStatus = await this.git(worktreePath, [
        'diff',
        '--name-status',
        baseCommit || 'HEAD',
      ]);
      for (const line of nameStatus.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [code, ...rest] = line.split('\t');
        const filePath = rest[rest.length - 1]?.trim();
        if (!filePath) continue;
        const existing = files.get(filePath);
        const status: DiffFileSummary['status'] = code.startsWith('A')
          ? 'added'
          : code.startsWith('D')
            ? 'deleted'
            : code.startsWith('R')
              ? 'renamed'
              : 'modified';
        if (existing) existing.status = status;
        else files.set(filePath, { path: filePath, additions: 0, deletions: 0, status });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/maxBuffer/i.test(msg)) {
        return [{ path: '(diff quá lớn vượt maxBuffer)', additions: 0, deletions: 0, status: 'modified', tooLarge: true }];
      }
    }

    try {
      const untrackedRaw = await this.git(worktreePath, [
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      for (const rel of untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        const abs = path.join(worktreePath, rel);
        try {
          const stat = fs.statSync(abs);
          const tooLarge = stat.size > MAX_UNTRACKED_FILE_BYTES;
          const lineCount = tooLarge ? 0 : fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
          files.set(rel, {
            path: rel,
            additions: lineCount,
            deletions: 0,
            status: 'untracked',
            tooLarge,
            sizeBytes: stat.size,
          });
        } catch {
          files.set(rel, { path: rel, additions: 0, deletions: 0, status: 'untracked' });
        }
      }
    } catch {
      // ignore ls-files failure
    }

    return Array.from(files.values());
  }

  async getBranchDiffStat(
    repoPath: string,
    branchName: string,
    baseCommit?: string,
  ): Promise<DiffFileSummary[]> {
    if (!fs.existsSync(repoPath)) return [];
    const base = baseCommit || 'HEAD';
    const files = new Map<string, DiffFileSummary>();
    try {
      const numstat = await this.git(repoPath, [
        'diff',
        '--numstat',
        `${base}...${branchName}`,
      ]);
      for (const line of numstat.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [addStr, delStr, ...rest] = line.split('\t');
        const filePath = rest.join('\t').trim();
        if (!filePath) continue;
        const additions = addStr === '-' ? 0 : Number.parseInt(addStr, 10) || 0;
        const deletions = delStr === '-' ? 0 : Number.parseInt(delStr, 10) || 0;
        files.set(filePath, { path: filePath, additions, deletions, status: 'modified' });
      }
    } catch {
      return [];
    }
    return Array.from(files.values());
  }

  async getFileDiff(worktreePath: string, filePath: string, baseCommit?: string): Promise<{
    path: string;
    diff: string;
    tooLarge: boolean;
  }> {
    if (!fs.existsSync(worktreePath)) {
      return { path: filePath, diff: '', tooLarge: false };
    }
    const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.split('/').includes('..')) {
      throw new Error('Đường dẫn file diff không hợp lệ.');
    }

    const abs = path.resolve(worktreePath, normalized);
    const relCheck = path.relative(path.resolve(worktreePath), abs);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Đường dẫn file diff nằm ngoài worktree.');
    }

    // Check if untracked
    const untrackedRaw = await this.git(worktreePath, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      normalized,
    ]).catch(() => '');

    if (untrackedRaw.trim()) {
      const stat = fs.statSync(abs);
      if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
        return {
          path: normalized,
          diff: `File mới "${normalized}" quá lớn (${Math.round(stat.size / 1024)} KB > 256 KB), không hiển thị nội dung.`,
          tooLarge: true,
        };
      }
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      const body = lines.map((l) => `+${l}`).join('\n');
      return {
        path: normalized,
        diff: `diff --git a/${normalized} b/${normalized}\nnew file mode 100644\n--- /dev/null\n+++ b/${normalized}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
        tooLarge: false,
      };
    }

    try {
      const tracked = await this.git(worktreePath, ['diff', baseCommit || 'HEAD', '--', normalized]);
      if (Buffer.byteLength(tracked, 'utf8') > MAX_TOTAL_DIFF_BYTES) {
        return {
          path: normalized,
          diff: `Diff của "${normalized}" quá lớn (> 2 MB).`,
          tooLarge: true,
        };
      }
      return { path: normalized, diff: tracked, tooLarge: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/maxBuffer/i.test(msg)) {
        return {
          path: normalized,
          diff: `Diff của "${normalized}" quá lớn vượt giới hạn bộ đệm.`,
          tooLarge: true,
        };
      }
      throw err;
    }
  }

  async getDiff(worktreePath: string, baseCommit?: string): Promise<string> {
    if (!fs.existsSync(worktreePath)) return '';
    try {
      const trackedDiff = await this.git(worktreePath, ['diff', baseCommit || 'HEAD']);
      const parts: string[] = [];
      let totalBytes = 0;

      if (trackedDiff) {
        const bytes = Buffer.byteLength(trackedDiff, 'utf8');
        if (bytes > MAX_TOTAL_DIFF_BYTES) {
          return `${trackedDiff.slice(0, MAX_TOTAL_DIFF_BYTES)}\n\n... [Diff quá lớn (> 2 MB), hãy mở từng file qua API /diff/files]`;
        }
        parts.push(trackedDiff);
        totalBytes += bytes;
      }

      const untrackedRaw = await this.git(worktreePath, [
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      const untrackedFiles = untrackedRaw
        .split(/\r?\n/)
        .map((f) => f.trim())
        .filter(Boolean);

      for (const rel of untrackedFiles) {
        const abs = path.join(worktreePath, rel);
        try {
          const stat = fs.statSync(abs);
          if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
            parts.push(
              `diff --git a/${rel} b/${rel}\nnew file (quá lớn: ${Math.round(stat.size / 1024)} KB > 256 KB)`,
            );
            continue;
          }
          const contents = fs.readFileSync(abs);
          if (contents.includes(0)) {
            parts.push(`diff --git a/${rel} b/${rel}\nnew file (binary or unreadable)`);
            continue;
          }
          const lines = contents.length === 0 ? [] : contents.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
          const chunk = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
          const chunkBytes = Buffer.byteLength(chunk, 'utf8');
          if (totalBytes + chunkBytes > MAX_TOTAL_DIFF_BYTES) {
            parts.push('... [Diff quá lớn (> 2 MB), các file còn lại đã bị bỏ qua]');
            break;
          }
          parts.push(chunk);
          totalBytes += chunkBytes;
        } catch {
          parts.push(`diff --git a/${rel} b/${rel}\nnew file (binary or unreadable)`);
        }
      }

      return parts.join('\n\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/maxBuffer/i.test(msg)) {
        return '[Diff quá lớn vượt giới hạn maxBuffer; hãy xem từng file qua /api/tasks/:id/diff/files]';
      }
      throw err;
    }
  }

  /**
   * Applies a task worktree branch to the target branch safely inside a temporary worktree.
   * Never auto-resolves conflicts; on conflict, aborts and returns exact conflicting file paths.
   */
  async applyWorktreeResult(params: {
    repoPath: string;
    taskId: string;
    branchName: string;
    baseCommit: string;
    mode: ApplyResultMode;
    targetBranch?: string;
  }): Promise<ApplyWorktreeOutcome> {
    const { repoPath, taskId, branchName, baseCommit, mode } = params;
    const targetBranch =
      params.targetBranch?.trim() ||
      (await this.git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'main'));

    if (mode === 'push-pr') {
      await this.git(repoPath, ['push', '-u', 'origin', branchName]);
      const prCommand = `gh pr create --base ${targetBranch} --head ${branchName} --fill`;
      return {
        ok: true,
        mode,
        targetBranch,
        prCommand,
        message: `Đã đẩy nhánh ${branchName} lên origin. Chạy lệnh sau để tạo PR:\n${prCommand}`,
      };
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-apply-'));
    const tempWt = path.join(tempDir, 'wt');
    const tempBranch = `agenthub-apply-${crypto.randomBytes(4).toString('hex')}`;

    try {
      await this.git(repoPath, ['worktree', 'add', '-b', tempBranch, tempWt, targetBranch]);

      try {
        if (mode === 'merge') {
          await this.git(tempWt, ['merge', '--no-ff', '-m', `Merge ${branchName} into ${targetBranch}`, branchName]);
        } else {
          const commits = await this.git(repoPath, ['rev-list', '--reverse', `${baseCommit}..${branchName}`]);
          const list = commits.split(/\r?\n/).filter(Boolean);
          if (list.length === 0) {
            return {
              ok: false,
              mode,
              targetBranch,
              message: `Nhánh ${branchName} chưa có commit nào mới so với ${baseCommit.slice(0, 7)}.`,
            };
          }
          await this.git(tempWt, ['cherry-pick', ...list]);
        }
      } catch {
        const conflictsRaw = await this.git(tempWt, ['diff', '--name-only', '--diff-filter=U']).catch(
          () => '',
        );
        const conflicts = conflictsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        await this.git(tempWt, [mode === 'merge' ? 'merge' : 'cherry-pick', '--abort']).catch(() => {});
        return {
          ok: false,
          mode,
          targetBranch,
          conflicts,
          message:
            conflicts.length > 0
              ? `Xung đột (conflict) khi ${mode} vào ${targetBranch} tại ${conflicts.length} file: ${conflicts.join(', ')}. Đã hủy merge tạm.`
              : `Không thể ${mode} nhánh ${branchName} vào ${targetBranch}; đã hủy thao tác tạm.`,
        };
      }

      const newHead = await this.git(tempWt, ['rev-parse', 'HEAD']);
      // Update targetBranch ref atomically if targetBranch is not currently checked out dirty
      const currentBranch = await this.git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '');
      if (currentBranch === targetBranch) {
        await this.git(repoPath, ['merge', '--ff-only', newHead]);
      } else {
        await this.git(repoPath, ['update-ref', `refs/heads/${targetBranch}`, newHead]);
      }

      const rec = this.loadRecord(taskId);
      if (rec) {
        this.saveRecord({ ...rec, status: 'applied', completedAt: new Date().toISOString() });
      }

      return {
        ok: true,
        mode,
        targetBranch,
        message: `Đã áp dụng thành công nhánh ${branchName} vào ${targetBranch} (${mode}, commit ${newHead.slice(0, 7)}).`,
      };
    } finally {
      await this.git(repoPath, ['worktree', 'remove', '--force', tempWt]).catch(() => {});
      await this.git(repoPath, ['branch', '-D', tempBranch]).catch(() => {});
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async cleanupWorktree(repoPath: string, taskId: string): Promise<void> {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const info = this.loadRecord(safeId);
    const worktreePath =
      info?.worktreePath ??
      path.join(resolveWorktreesBaseDir(), shortRepoHash(repoPath), shortTaskId(safeId));
    const legacyPath = path.join(repoPath, '.agenthub', 'worktrees', safeId);
    const branchName = info?.branchName ?? `agenthub/${shortTaskId(safeId)}`;

    for (const target of new Set([worktreePath, legacyPath])) {
      if (!fs.existsSync(target)) continue;
      try {
        await this.git(repoPath, ['worktree', 'remove', '--force', target]);
      } catch {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }

    await this.git(repoPath, ['worktree', 'prune']).catch(() => {});
    await this.git(repoPath, ['branch', '-D', branchName]).catch(() => {});
    this.removeRecord(safeId);
  }

  async pruneAndGarbageCollect(retentionDays = 7): Promise<{ prunedRepos: number; removedTasks: string[] }> {
    if (!this.db) return { prunedRepos: 0, removedTasks: [] };
    const records = this.db.listWorktrees();
    const seenRepos = new Set<string>();
    const removedTasks: string[] = [];
    const cutoffMs = Date.now() - Math.max(0, retentionDays) * 86_400_000;

    for (const rec of records) {
      seenRepos.add(rec.repoPath);
      const task = this.db.getTask(rec.taskId);
      const isFinished =
        rec.status === 'applied' ||
        rec.status === 'cleaned' ||
        !task ||
        ['killed', 'rejected', 'interrupted'].includes(task.status);
      const completedMs = Date.parse(rec.completedAt ?? task?.completedAt ?? rec.createdAt);
      const expired = !Number.isNaN(completedMs) && completedMs < cutoffMs;

      if ((isFinished && (rec.status === 'applied' || expired || retentionDays === 0)) || !fs.existsSync(rec.worktreePath)) {
        await this.cleanupWorktree(rec.repoPath, rec.taskId).catch(() => {});
        removedTasks.push(rec.taskId);
      }
    }

    for (const repo of seenRepos) {
      if (fs.existsSync(repo)) {
        this.ensureGitInfoExclude(repo);
        await this.git(repo, ['worktree', 'prune']).catch(() => {});
      }
    }

    return { prunedRepos: seenRepos.size, removedTasks };
  }

  listActiveWorktrees(): WorktreeInfo[] {
    const records = this.db
      ? this.db.listWorktrees('active')
      : Array.from(this.fallbackWorktrees.values()).filter((r) => r.status === 'active');
    return records.map((r) => ({
      taskId: r.taskId,
      repoPath: r.repoPath,
      worktreePath: r.worktreePath,
      branchName: r.branchName,
      baseCommit: r.baseCommit,
      baseStrategy: r.baseStrategy,
    }));
  }
}
