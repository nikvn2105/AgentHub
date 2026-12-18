import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ApplyResultMode,
  DiffFileSummary,
  TaskStatus,
  WorktreeBaseStrategy,
  WorktreeCleanupResult,
} from '@agenthub/shared';
import type { AgentHubDatabase, WorktreeRecord } from '../db/database.js';

const execFileAsync = promisify(execFile);

const MAX_UNTRACKED_FILE_BYTES = 256 * 1024; // 256 KB per untracked file
const MAX_TOTAL_DIFF_BYTES = 2 * 1024 * 1024; // 2 MB cap for combined diff
const TERMINAL_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'interrupted', 'killed', 'rejected']);
const EMPTY_BRANCH_STATUSES = new Set<TaskStatus>(['failed', 'killed', 'rejected']);
const BRANCH_REMOVED_MESSAGE = 'Worktree và nhánh Git của tác vụ đã được dọn. Không còn diff để hiển thị.';

type DiffBranch = { repoPath: string; branchName: string | null };

interface ApplyWorktreeOptions {
  repoPath: string;
  taskId: string;
  branchName: string;
  baseCommit: string;
  mode: ApplyResultMode;
  targetBranch?: string;
}

interface CleanupOptions {
  signal?: AbortSignal;
  isTaskBusy?: (taskId: string) => boolean;
  onLowDisk?: (result: WorktreeCleanupResult) => void;
  onError?: (taskId: string, error: unknown) => void;
}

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

async function worktreeFreeGb(): Promise<number> {
  let directory = path.resolve(resolveWorktreesBaseDir());
  while (!fs.existsSync(directory) && directory !== path.dirname(directory)) {
    directory = path.dirname(directory);
  }
  const { bavail, bsize } = await fs.promises.statfs(directory);
  return (bavail * bsize) / 1024 ** 3;
}

export class GitWorktreeManager {
  private fallbackWorktrees = new Map<string, WorktreeRecord>();
  private worktreesInUse = new Set<string>();
  private cleaningTaskId: string | null = null;
  private cleanupInFlight: Promise<WorktreeCleanupResult> | null = null;

  constructor(
    private readonly db?: AgentHubDatabase,
    private readonly freeGb: () => Promise<number> = worktreeFreeGb,
  ) {}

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

  isCleaningTask(taskId: string): boolean {
    return this.cleaningTaskId === taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  async withWorktreeUse<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (this.isCleaningTask(safeId) || this.worktreesInUse.has(safeId)) {
      throw new Error('Worktree đang được xử lý. Vui lòng thử lại sau.');
    }
    this.worktreesInUse.add(safeId);
    try {
      return await operation();
    } finally {
      this.worktreesInUse.delete(safeId);
    }
  }

  private async branchTip(repoPath: string, branchName: string): Promise<string | null> {
    try {
      return await this.git(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branchName}^{commit}`]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return null;
      throw error;
    }
  }

  private async diffSource(worktreePath: string, baseCommit?: string, branch?: DiffBranch) {
    if (fs.existsSync(worktreePath)) return { cwd: worktreePath, revision: baseCommit || 'HEAD', cleaned: false };
    const record = branch ? undefined : Array.from(this.db?.listWorktrees() ?? this.fallbackWorktrees.values())
      .find((rec) => rec.worktreePath === worktreePath);
    const source = branch ?? record;
    if (!source) return { cleaned: false };
    if (!fs.existsSync(source.repoPath)) return { cleaned: true, message: 'Không tìm thấy kho Git để hiển thị diff.' };
    const tip = source.branchName && await this.branchTip(source.repoPath, source.branchName);
    if (!tip) return { cleaned: true, message: BRANCH_REMOVED_MESSAGE };
    return { cwd: source.repoPath, revision: `${baseCommit || record?.baseCommit || 'HEAD'}..${tip}`, cleaned: true };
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

  async getDiffStat(worktreePath: string, baseCommit?: string, branch?: DiffBranch): Promise<DiffFileSummary[]> {
    return (await this.getDiffFiles(worktreePath, baseCommit, branch)).files;
  }

  async getDiffFiles(worktreePath: string, baseCommit?: string, branch?: DiffBranch) {
    const { cwd, revision, cleaned, message } = await this.diffSource(worktreePath, baseCommit, branch);
    const files = cwd && revision ? await this.diffStat(cwd, revision, !cleaned) : [];
    return { files, worktreeCleaned: cleaned, message };
  }

  private async diffStat(cwd: string, revision: string, includeUntracked: boolean): Promise<DiffFileSummary[]> {
    const files = new Map<string, DiffFileSummary>();

    try {
      // Compare baseCommit directly to working tree (captures both commits on HEAD and uncommitted edits)
      const numstat = await this.git(cwd, [
        'diff',
        '--numstat',
        revision,
        '--',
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

      const nameStatus = await this.git(cwd, [
        'diff',
        '--name-status',
        revision,
        '--',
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

    if (!includeUntracked) return Array.from(files.values());

    try {
      const untrackedRaw = await this.git(cwd, [
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      for (const rel of untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        const abs = path.join(cwd, rel);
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

  async getFileDiff(worktreePath: string, filePath: string, baseCommit?: string, branch?: DiffBranch): Promise<{
    path: string;
    diff: string;
    tooLarge: boolean;
  }> {
    const { cwd, revision, cleaned, message } = await this.diffSource(worktreePath, baseCommit, branch);
    if (!cwd || !revision) return { path: filePath, diff: message ?? '', tooLarge: false };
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
    const untrackedRaw = cleaned ? '' : await this.git(cwd, [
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
      const tracked = await this.git(cwd, ['diff', revision, '--', normalized]);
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

  async getDiff(worktreePath: string, baseCommit?: string, branch?: DiffBranch): Promise<string> {
    const { cwd, revision, cleaned, message } = await this.diffSource(worktreePath, baseCommit, branch);
    if (!cwd || !revision) return message ?? '';
    try {
      const trackedDiff = await this.git(cwd, ['diff', revision, '--']);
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

      if (cleaned) return trackedDiff;

      const untrackedRaw = await this.git(cwd, [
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
  async applyWorktreeResult(params: ApplyWorktreeOptions): Promise<ApplyWorktreeOutcome> {
    return this.withWorktreeUse(params.taskId, () => this.applyBranch(params));
  }

  private async applyBranch(params: ApplyWorktreeOptions): Promise<ApplyWorktreeOutcome> {
    const { repoPath, taskId, branchName, baseCommit, mode } = params;
    if (!(await this.branchTip(repoPath, branchName))) {
      return { ok: false, mode, message: 'Nhánh Git của tác vụ đã được dọn. Không còn nhánh để áp dụng.' };
    }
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

      const rec = this.loadRecord(taskId.replace(/[^a-zA-Z0-9_-]/g, '_'));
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
      if (fs.existsSync(target)) await this.removeWorktreeDirectory(repoPath, target);
    }

    await this.git(repoPath, ['worktree', 'prune']).catch(() => {});
    await this.git(repoPath, ['branch', '-D', branchName]).catch(() => {});
    this.removeRecord(safeId);
  }

  private async removeWorktreeDirectory(repoPath: string, worktreePath: string): Promise<void> {
    try {
      await this.git(repoPath, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
      // Retry the registration removal now that the directory is gone.
      await this.git(repoPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => {});
    }
  }

  private async preserveWorktreeChanges(record: WorktreeRecord, tip: string | null): Promise<string> {
    const { worktreePath, branchName } = record;
    const ref = `refs/heads/${branchName}`;
    // Git reports long paths; stored paths may be 8.3 short names (ADMINI~1), so compare real paths.
    const real = (p: string) => {
      try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
    };
    const root = real(await this.git(worktreePath, ['rev-parse', '--show-toplevel']));
    const headRef = await this.git(worktreePath, ['symbolic-ref', 'HEAD']);
    if (!tip || !path.relative(real(record.repoPath), root) || path.relative(real(worktreePath), root) || headRef !== ref ||
      !fs.lstatSync(path.join(worktreePath, '.git')).isFile()) {
      throw new Error('Thư mục hoặc nhánh Git không khớp với worktree của tác vụ.');
    }
    const statusArgs = ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];
    if (!(await this.git(worktreePath, statusArgs))) return tip;

    // Save staged, unstaged and untracked changes in the task branch before removing its checkout.
    await this.git(worktreePath, ['add', '-A']);
    const tree = await this.git(worktreePath, ['write-tree']);
    const saved = await this.git(worktreePath, [
      '-c', 'user.name=AgentHub', '-c', 'user.email=agenthub@localhost', '-c', 'commit.gpgSign=false',
      'commit-tree', tree, '-p', tip, '-m', 'Lưu thay đổi trước khi dọn worktree',
    ]);
    // A previous apply only covers the original tip.
    if (record.status === 'applied') this.saveRecord({ ...record, status: 'active' });
    await this.git(worktreePath, ['update-ref', ref, saved, tip]);
    if (await this.git(worktreePath, statusArgs)) throw new Error('Worktree còn thay đổi chưa được lưu.');
    return saved;
  }

  cleanupFinishedWorktrees(options: CleanupOptions = {}): Promise<WorktreeCleanupResult> {
    this.cleanupInFlight ??= this.runCleanup(options).finally(() => { this.cleanupInFlight = null; });
    return this.cleanupInFlight;
  }

  private async runCleanup(options: CleanupOptions): Promise<WorktreeCleanupResult> {
    const db = this.db;
    const freeGbBefore = await this.freeGb();
    const result: WorktreeCleanupResult = {
      removedWorktrees: 0, deletedBranches: 0, keptBranches: 0, freeGbBefore, freeGbAfter: freeGbBefore,
    };
    if (!db) return result;

    const { worktreeRetentionHours, worktreeMinFreeGb } = db.getSettings();
    const cutoff = Date.now() - worktreeRetentionHours * 3_600_000;
    const needsSpace = () => result.freeGbAfter < worktreeMinFreeGb;
    const lowDisk = needsSpace();
    const mergedBranches = new Map<string, Set<string>>();
    const candidates = db.listWorktrees().flatMap((record) => {
      const task = db.getTask(record.taskId);
      if (!task || !TERMINAL_STATUSES.has(task.status)) return [];
      const updated = Date.parse(task.updatedAt);
      return Number.isFinite(updated) ? [{ record, updated }] : [];
    }).sort((a, b) => a.updated - b.updated);

    for (const { record, updated } of candidates) {
      if (options.signal?.aborted || (updated >= cutoff && !needsSpace())) break;
      const { taskId, repoPath, worktreePath, branchName, baseCommit } = record;
      const eligibleTask = () => {
        const task = db.getTask(taskId);
        const updatedAt = Date.parse(task?.updatedAt ?? '');
        if (!task || !TERMINAL_STATUSES.has(task.status) || !Number.isFinite(updatedAt) || (updatedAt >= cutoff && !needsSpace()) ||
          options.signal?.aborted || options.isTaskBusy?.(taskId) || this.worktreesInUse.has(taskId) ||
          db.listApprovals('pending').some((approval) => approval.taskId === taskId)) return null;
        return task;
      };
      if (!eligibleTask() || !branchName.startsWith('agenthub/')) continue;
      this.cleaningTaskId = taskId;
      try {
        // The result may have been applied while an earlier candidate was being cleaned.
        const current = db.getWorktree(taskId);
        if (!current || current.worktreePath !== worktreePath) continue;
        if (current.status === 'cleaned') {
          // Revisit retained branches if they are merged into the default target later.
          let merged = mergedBranches.get(repoPath);
          if (!merged) {
            const refs = await this.git(repoPath, ['for-each-ref', '--merged=HEAD', '--format=%(refname:short)', 'refs/heads/agenthub/']);
            merged = new Set(refs.split(/\r?\n/));
            mergedBranches.set(repoPath, merged);
          }
          if (!merged.has(branchName) || !eligibleTask()) continue;
        }
        const originalTip = await this.branchTip(repoPath, branchName);
        const exists = current.status !== 'cleaned' && fs.existsSync(worktreePath);
        let tip = originalTip;
        if (exists) {
          if (!eligibleTask()) continue;
          tip = await this.preserveWorktreeChanges(current, tip);
        }

        const applied = tip && tip === originalTip && current.status === 'applied';
        // The repository's checked-out branch is the default target used by apply.
        const merged = tip && !applied && await this.git(repoPath, ['merge-base', '--is-ancestor', tip, 'HEAD'])
          .then(() => true, () => false);
        const task = eligibleTask();
        if (!task) continue;
        const deleteBranch = tip && (applied || merged || (tip === baseCommit && EMPTY_BRANCH_STATUSES.has(task.status)));
        if (current.status === 'cleaned' && !deleteBranch) continue;

        if (exists) {
          await this.removeWorktreeDirectory(repoPath, worktreePath);
          result.removedWorktrees++;
        }
        if (current.status !== 'cleaned') await this.git(repoPath, ['worktree', 'prune']);

        if (deleteBranch && eligibleTask() && (await this.branchTip(repoPath, branchName)) === tip && eligibleTask()) {
          try {
            await this.git(repoPath, ['branch', '-D', '--', branchName]);
            result.deletedBranches++;
            tip = null;
          } catch (error) {
            options.onError?.(taskId, error);
          }
        }
        if (tip) result.keptBranches++;
        this.saveRecord({ ...current, status: 'cleaned' });
      } catch (error) {
        options.onError?.(taskId, error);
      } finally {
        this.cleaningTaskId = null;
      }
      if (needsSpace()) result.freeGbAfter = await this.freeGb();
    }

    result.freeGbAfter = await this.freeGb();
    if (lowDisk && !options.signal?.aborted) options.onLowDisk?.(result);
    return result;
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
