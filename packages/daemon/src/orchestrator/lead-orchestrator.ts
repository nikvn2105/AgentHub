import crypto from 'node:crypto';
import {
  AgentProfile,
  ApprovalRequest,
  ChatMessage,
  CriticReview,
  QuotaSnapshot,
  TaskLogEntry,
  TaskRecord,
  WsEvent,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import { TaskLogBuffer } from '../db/task-log-buffer.js';
import { buildTaskInvocation, ensureProfileHome } from '../agents/adapters.js';
import { CodexPoolManager } from '../agents/codex-pool.js';
import { AgentProcessRunner, LocalProcessRunner } from '../agents/process-runner.js';
import { GitWorktreeManager } from '../git/worktree-manager.js';
import { HybridQuotaEngine } from '../quota/quota-engine.js';
import { detectRateLimitOnExit, detectStructuredRateLimit } from '../quota/parsers.js';
import { clampHandoffLoops } from '../security/validation.js';
import { validateWorkspaceRepoPath } from '../security/workspace-guard.js';

export type WsBroadcaster = (event: WsEvent) => void;

export interface DispatchTaskInput {
  title: string;
  prompt: string;
  repoPath?: string;
  executorTarget?: string;
  criticAgentId?: string | null;
  requestedByAgentId?: string;
}

export interface DispatchTaskResult {
  status: 'blocked' | 'pending_approval' | 'dispatched' | 'quota_exceeded' | 'error';
  message: string;
  task?: TaskRecord;
  approval?: ApprovalRequest;
}

export type CriticEvaluator = (
  criticProfile: AgentProfile,
  task: TaskRecord,
  diffText: string,
) => Promise<CriticReview>;

async function defaultCriticEvaluator(
  criticProfile: AgentProfile,
  task: TaskRecord,
  diffText: string,
): Promise<CriticReview> {
  const hasDiff = diffText.trim().length > 0;
  const hasErrors = (task.logs ?? []).some(
    (l) => l.stream === 'stderr' && /error|failed|exception/i.test(l.text),
  );
  const verdict: CriticReview['verdict'] = hasErrors
    ? 'request_changes'
    : hasDiff
      ? 'approve'
      : 'comment';
  return {
    criticAgentId: criticProfile.id,
    verdict,
    summary: hasErrors
      ? `Phát hiện lỗi trong output của task "${task.title}", cần Executor sửa lại.`
      : hasDiff
        ? `Diff hợp lệ (${diffText.split('\n').length} dòng). Sẵn sàng hoàn tất.`
        : `Task "${task.title}" đã chạy xong nhưng chưa có thay đổi git diff.`,
    issues: hasErrors ? ['Stderr chứa thông báo lỗi chưa được xử lý'] : [],
    loopNumber: task.handoffLoop,
    reviewedAt: new Date().toISOString(),
  };
}

export class LeadOrchestrator {
  private activeTasks = new Map<string, Promise<void>>();
  private killedTaskIds = new Set<string>();
  private readonly logBuffer: TaskLogBuffer;

  constructor(
    private readonly db: AgentHubDatabase,
    private readonly pool: CodexPoolManager,
    private readonly quota: HybridQuotaEngine,
    private readonly worktrees: GitWorktreeManager,
    private readonly runner: AgentProcessRunner = new LocalProcessRunner(),
    private readonly broadcast: WsBroadcaster = () => {},
    private readonly criticEvaluator: CriticEvaluator = defaultCriticEvaluator,
    private readonly agentToken?: string,
  ) {
    this.logBuffer = new TaskLogBuffer(db);
  }

  flushLogs(): void {
    this.logBuffer.flush();
  }

  async listAgentsAndQuota(forceRefresh = false): Promise<{
    profiles: AgentProfile[];
    snapshots: Record<string, QuotaSnapshot>;
    poolStrategy: string;
    autonomyMode: string;
  }> {
    const settings = this.db.getSettings();
    const map = await this.quota.preCheckAll(forceRefresh);
    const snapshots: Record<string, QuotaSnapshot> = {};
    for (const [id, snap] of map.entries()) {
      snapshots[id] = snap;
    }
    return {
      profiles: this.db.listProfiles(),
      snapshots,
      poolStrategy: settings.codexPool.strategy,
      autonomyMode: settings.autonomyMode,
    };
  }

  private resolveRepoPath(inputPath?: string): string {
    const settings = this.db.getSettings();
    let candidate: string;
    if (inputPath && inputPath.trim()) {
      candidate = inputPath.trim();
    } else if (settings.activeRepoId) {
      const repo = settings.repos.find((r) => r.id === settings.activeRepoId);
      candidate = repo ? repo.path : settings.repos[0]?.path ?? process.cwd();
    } else if (settings.repos.length > 0) {
      candidate = settings.repos[0].path;
    } else {
      candidate = process.cwd();
    }
    return validateWorkspaceRepoPath(candidate, settings.allowedWorkspaceRoots);
  }

  private async resolveExecutor(target: string): Promise<{
    profile: AgentProfile | null;
    snapshot: QuotaSnapshot | null;
    error?: string;
  }> {
    const settings = this.db.getSettings();
    if (target === 'codex-pool') {
      const snaps = await this.quota.preCheckAll(false);
      const outcome = this.pool.selectAccountOrExplain(snaps, settings.codexPool);
      if (!outcome.selected) {
        return {
          profile: null,
          snapshot: null,
          error: outcome.error,
        };
      }
      this.pool.markUsed(outcome.selected.profile.id);
      return { profile: outcome.selected.profile, snapshot: outcome.selected.snapshot };
    }

    const profile = this.db.getProfile(target);
    if (!profile || !profile.enabled) {
      return {
        profile: null,
        snapshot: null,
        error: `Executor "${target}" không tồn tại hoặc đang bị tắt.`,
      };
    }
    const snapshot = await this.quota.preCheck(profile.id, { forceRefresh: false });
    return { profile, snapshot };
  }

  async dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult> {
    const settings = this.db.getSettings();
    const mode = settings.autonomyMode;
    const leadAgentId = input.requestedByAgentId || settings.leadAgentId;
    const executorTarget = input.executorTarget || settings.executorTarget;
    const criticAgentId = input.criticAgentId !== undefined ? input.criticAgentId : settings.criticAgentId;

    // 1. Advisory mode strictly blocks dispatch_task
    if (mode === 'advisory') {
      return {
        status: 'blocked',
        message:
          'Chế độ Chỉ Tư vấn (advisory) đang bật: dispatch_task bị chặn hoàn toàn (read-only). Hãy chuyển sang "Hỏi trước khi giao" hoặc "Tự lái có rào chắn" để thực thi.',
      };
    }

    const repoPath = this.resolveRepoPath(input.repoPath);

    const nowIso = new Date().toISOString();
    const taskId = `task_${crypto.randomBytes(6).toString('hex')}`;

    // 2. Supervised mode creates ApprovalRequest and waits for user approval
    if (mode === 'supervised') {
      const task: TaskRecord = {
        id: taskId,
        title: input.title,
        prompt: input.prompt,
        repoPath,
        worktreePath: null,
        branchName: null,
        leadAgentId,
        executorAgentId: executorTarget,
        criticAgentId,
        status: 'pending_approval',
        autonomyMode: mode,
        handoffLoop: 0,
        maxHandoffLoops: clampHandoffLoops(settings.maxHandoffLoops),
        logs: [
          {
            timestamp: nowIso,
            stream: 'system',
            text: `Đang chờ người dùng duyệt giao việc cho ${executorTarget}...`,
          },
        ],
        diffText: '',
        criticReviews: [],
        quotaBefore: null,
        quotaLive: null,
        quotaAfter: null,
        quotaDelta: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      this.db.upsertTask(task);
      this.broadcast({ type: 'task_updated', task });

      const approval: ApprovalRequest = {
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        taskId,
        kind: 'dispatch_task',
        requestedByAgentId: leadAgentId,
        targetAgentId: executorTarget,
        title: `Duyệt giao task: ${input.title}`,
        summary: `Lead (${leadAgentId}) muốn giao cho ${executorTarget} thực hiện trong ${repoPath}.`,
        payload: {
          taskId,
          title: input.title,
          prompt: input.prompt,
          repoPath,
          executorTarget,
          criticAgentId,
        },
        status: 'pending',
        createdAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
        resolvedScope: null,
        resolvedDeviceId: null,
      };
      this.db.upsertApproval(approval);
      this.broadcast({ type: 'approval_created', approval });

      return {
        status: 'pending_approval',
        message: 'Đã tạo thẻ yêu cầu phê duyệt (ApprovalRequest). Đang chờ người dùng bấm Duyệt.',
        task,
        approval,
      };
    }

    // 3. Autonomous mode: check quota ceiling & dispatch immediately
    return this.executeApprovedOrAutonomousTask({
      taskId,
      title: input.title,
      prompt: input.prompt,
      repoPath,
      leadAgentId,
      executorTarget,
      criticAgentId,
      autonomyMode: mode,
    });
  }

  private async executeApprovedOrAutonomousTask(params: {
    taskId: string;
    title: string;
    prompt: string;
    repoPath: string;
    leadAgentId: string;
    executorTarget: string;
    criticAgentId: string | null;
    autonomyMode: 'supervised' | 'autonomous';
  }): Promise<DispatchTaskResult> {
    const settings = this.db.getSettings();
    const resolved = await this.resolveExecutor(params.executorTarget);
    if (!resolved.profile) {
      return {
        status: 'error',
        message: resolved.error || 'Không chọn được Executor khả dụng.',
      };
    }

    const beforeSnapshot =
      resolved.snapshot ?? (await this.quota.preCheck(resolved.profile.id, { forceRefresh: false }));

    // Quota ceiling guardrail: never block when quota is unknown (Claude/agy/unobserved Codex)
    const primaryHit =
      beforeSnapshot.primaryUsedPct !== null &&
      beforeSnapshot.primaryUsedPct >= settings.quotaCeilingPct;
    const secondaryHit =
      beforeSnapshot.secondaryUsedPct !== null &&
      beforeSnapshot.secondaryUsedPct >= settings.quotaCeilingPct;
    if (primaryHit || secondaryHit) {
      const pct = secondaryHit ? beforeSnapshot.secondaryUsedPct : beforeSnapshot.primaryUsedPct;
      const winLabel = secondaryHit ? 'tuần' : '5h';
      return {
        status: 'quota_exceeded',
        message: `Đã chạm trần quota ${winLabel} (${pct}% >= ${settings.quotaCeilingPct}%) trên ${resolved.profile.id}. Dừng giao việc để bảo vệ tài khoản.`,
      };
    }

    let worktreePath: string | null = null;
    let branchName: string | null = null;
    let baseCommit: string | undefined;

    if (await this.worktrees.isGitRepo(params.repoPath)) {
      const wt = await this.worktrees.createWorktree(params.repoPath, params.taskId);
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      baseCommit = wt.baseCommit;
    }

    const nowIso = new Date().toISOString();
    const existing = this.db.getTask(params.taskId);
    const task: TaskRecord = {
      id: params.taskId,
      title: params.title,
      prompt: params.prompt,
      repoPath: params.repoPath,
      worktreePath,
      branchName,
      leadAgentId: params.leadAgentId,
      executorAgentId: resolved.profile.id,
      criticAgentId: params.criticAgentId,
      status: 'running',
      autonomyMode: params.autonomyMode,
      handoffLoop: 1,
      maxHandoffLoops: clampHandoffLoops(settings.maxHandoffLoops),
      logs: [
        ...(existing?.logs ?? []),
        {
          timestamp: nowIso,
          stream: 'system',
          text: `Khởi chạy Executor ${resolved.profile.name} (${resolved.profile.id})${worktreePath ? ` tại worktree ${branchName}` : ''}.`,
        },
      ],
      diffText: '',
      criticReviews: [],
      quotaBefore: beforeSnapshot,
      quotaLive: beforeSnapshot,
      quotaAfter: null,
      quotaDelta: null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    this.db.upsertTask(task);
    this.broadcast({ type: 'task_updated', task });

    // Launch execution loop asynchronously
    const execution = this.runExecutorAndCriticLoop(task, resolved.profile, baseCommit);
    this.activeTasks.set(task.id, execution);
    const removeTask = () => this.activeTasks.delete(task.id);
    void execution.then(removeTask, removeTask);

    return {
      status: 'dispatched',
      message: `Đã giao task "${task.title}" cho ${resolved.profile.id}.`,
      task,
    };
  }

  private appendLog(task: TaskRecord, stream: TaskLogEntry['stream'], text: string): void {
    const entry = this.logBuffer.enqueue(task.id, stream, text);
    task.updatedAt = entry.timestamp;
    this.broadcast({ type: 'task_log', taskId: task.id, entry });
  }

  private runSingleExecution(
    task: TaskRecord,
    profile: AgentProfile,
    prompt: string,
  ): Promise<{ exitCode: number | null; hit429: boolean; rateLimitReset: string | null }> {
    ensureProfileHome(profile);
    const cwd = task.worktreePath ?? task.repoPath;
    const invocation = buildTaskInvocation(profile, prompt, cwd);
    if (this.agentToken) {
      invocation.env.AGENTHUB_AGENT_TOKEN = this.agentToken;
    }

    return new Promise((resolve) => {
      let hit429 = false;
      let rateLimitReset: string | null = null;
      let processError = false;
      const tailStderr: string[] = [];
      this.runner.spawnTask(task.id, invocation, {
        onSpawn: (info) => {
          task.process = info;
          this.db.upsertTask(task);
        },
        onStdout: (line) => {
          this.appendLog(task, 'stdout', line);
          const live = this.quota.ingestLiveLine(profile.id, line);
          if (live) {
            task.quotaLive = live;
            this.db.upsertTask(task);
            this.broadcast({ type: 'task_updated', task });
            if (live.status === 'rate_limited') {
              hit429 = true;
              if (live.resetsAt) rateLimitReset = live.resetsAt;
            }
          }
          const structuredRl = detectStructuredRateLimit(profile.provider, line);
          if (structuredRl.rateLimited) {
            hit429 = true;
            if (structuredRl.resetsAt) rateLimitReset = structuredRl.resetsAt;
          }
        },
        onStderr: (line) => {
          this.appendLog(task, 'stderr', line);
          tailStderr.push(line);
          if (tailStderr.length > 10) tailStderr.shift();
          const structuredRl = detectStructuredRateLimit(profile.provider, line);
          if (structuredRl.rateLimited) {
            hit429 = true;
            if (structuredRl.resetsAt) rateLimitReset = structuredRl.resetsAt;
          }
        },
        onError: (err) => {
          this.appendLog(task, 'stderr', `Process error: ${err.message}`);
          processError = true;
        },
        onExit: (code) => {
          if (task.process) delete task.process.promptDirectory;
          const exitCode = processError ? 1 : code;
          if (!hit429) {
            const exitRl = detectRateLimitOnExit(
              profile.provider,
              exitCode,
              tailStderr,
              task.quotaLive,
            );
            if (exitRl.rateLimited) {
              hit429 = true;
              if (exitRl.resetsAt) rateLimitReset = exitRl.resetsAt;
            }
          }
          resolve({ exitCode, hit429, rateLimitReset });
        },
      });
    });
  }

  private async runExecutorAndCriticLoop(
    task: TaskRecord,
    executorProfile: AgentProfile,
    baseCommit?: string,
  ): Promise<void> {
    let currentPrompt = task.prompt;
    let currentProfile = executorProfile;
    let finalStatus: TaskRecord['status'] = 'completed';

    try {
      for (let loop = 1; loop <= task.maxHandoffLoops; loop++) {
        if (this.killedTaskIds.has(task.id)) {
          finalStatus = 'killed';
          break;
        }

        task.handoffLoop = loop;
        delete task.process;
        task.status = loop === 1 ? 'running' : 'fixing';
        task.updatedAt = new Date().toISOString();
        this.db.upsertTask(task);
        this.broadcast({ type: 'task_updated', task });

        const { exitCode, hit429, rateLimitReset } = await this.runSingleExecution(
          task,
          currentProfile,
          currentPrompt,
        );

        if (this.killedTaskIds.has(task.id)) {
          finalStatus = 'killed';
          break;
        }

        if (hit429 && currentProfile.poolGroup === 'codex-pool') {
          this.pool.handleRateLimit429(currentProfile.id, rateLimitReset);
          this.appendLog(
            task,
            'system',
            `Tài khoản ${currentProfile.id} gặp 429 — tự động chuyển sang Cooldown và tìm tài khoản dự phòng.`,
          );
          const next = this.pool.selectAccount(new Map());
          if (next) {
            currentProfile = next.profile;
            task.executorAgentId = currentProfile.id;
            continue;
          }
          finalStatus = 'failed';
          break;
        }

        if (task.worktreePath) {
          task.diffText = await this.worktrees.getDiff(task.worktreePath, baseCommit);
        }

        if (exitCode !== 0 && task.autonomyMode !== 'autonomous') {
          finalStatus = 'failed';
          break;
        }

        // Autonomous mode runs Critic -> Fix loop up to maxHandoffLoops
        if (task.autonomyMode === 'autonomous' && task.criticAgentId) {
          const critic = this.db.getProfile(task.criticAgentId);
          if (critic) {
            task.status = 'reviewing';
            task.updatedAt = new Date().toISOString();
            this.db.upsertTask(task);
            this.broadcast({ type: 'task_updated', task });

            this.logBuffer.flush();
            const taskForCritic: TaskRecord = {
              ...task,
              logs: this.db.getRecentTaskLogs(task.id, 200),
            };
            const review = await this.criticEvaluator(critic, taskForCritic, task.diffText);
            task.criticReviews.push(review);
            this.appendLog(
              task,
              'system',
              `Critic (${critic.id}) vòng ${loop}/${task.maxHandoffLoops}: [${review.verdict}] ${review.summary}`,
            );

            if (review.verdict === 'approve') {
              finalStatus = 'completed';
              break;
            }

            if (loop < task.maxHandoffLoops) {
              currentPrompt = `Sửa các vấn đề từ Critic (${critic.id}): ${review.summary}\n${review.issues.join('\n')}`;
              continue;
            } else {
              this.appendLog(
                task,
                'system',
                `Đã đạt giới hạn vòng lặp tối đa (${task.maxHandoffLoops}). Dừng tự động để người dùng kiểm tra.`,
              );
              finalStatus = exitCode === 0 ? 'completed' : 'failed';
              break;
            }
          }
        }

        finalStatus = exitCode === 0 ? 'completed' : 'failed';
        break;
      }
    } catch (error) {
      finalStatus = 'failed';
      this.appendLog(task, 'stderr', error instanceof Error ? error.message : String(error));
    } finally {
      // Layer 3: Post-check & Delta
      if (task.quotaBefore) {
        try {
          const { after, delta } = await this.quota.postCheckAndComputeDelta(
            task.id,
            task.executorAgentId,
            task.quotaBefore,
          );
          task.quotaAfter = after;
          task.quotaDelta = delta;
          this.broadcast({ type: 'quota_delta', delta });
        } catch {
          // Do not fail finalization if probe fails
        }
      }

      if (this.killedTaskIds.has(task.id)) {
        finalStatus = 'killed';
        this.appendLog(task, 'system', 'Kill Switch: Đã dừng task.');
      }
      this.logBuffer.flush();
      task.status = finalStatus;
      task.completedAt = new Date().toISOString();
      task.updatedAt = task.completedAt;
      this.db.upsertTask(task);
      this.broadcast({ type: 'task_updated', task });
      this.killedTaskIds.delete(task.id);
    }
  }

  async resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
    audit:
      | string
      | {
          resolvedBy?: string;
          resolvedScope?: 'admin' | 'remote';
          resolvedDeviceId?: string | null;
        } = {},
  ): Promise<{ approval: ApprovalRequest; task?: TaskRecord }> {
    const approval = this.db.getApproval(approvalId);
    if (!approval) {
      throw new Error(`Approval not found: ${approvalId}`);
    }
    if (approval.status !== 'pending') {
      throw new Error(`Approval ${approvalId} is already ${approval.status}`);
    }

    const resolvedBy =
      typeof audit === 'string' ? audit : (audit.resolvedBy?.trim() || 'local-admin');
    const resolvedScope: 'admin' | 'remote' =
      typeof audit === 'string' ? 'admin' : (audit.resolvedScope ?? 'admin');
    const resolvedDeviceId =
      typeof audit === 'string' ? null : (audit.resolvedDeviceId ?? null);
    const resolvedAt = new Date().toISOString();

    const updated: ApprovalRequest = {
      ...approval,
      status: decision,
      resolvedAt,
      resolvedBy,
      resolvedScope,
      resolvedDeviceId,
    };
    this.db.upsertApproval(updated);
    this.db.recordApprovalAudit({
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      approvalId: updated.id,
      decision,
      resolvedBy,
      resolvedScope,
      resolvedDeviceId,
      resolvedAt,
    });
    this.broadcast({ type: 'approval_resolved', approval: updated });

    if (approval.kind === 'dispatch_task' && approval.taskId) {
      const task = this.db.getTask(approval.taskId);
      if (task) {
        if (decision === 'rejected') {
          task.status = 'rejected';
          task.completedAt = new Date().toISOString();
          task.updatedAt = task.completedAt;
          this.appendLog(task, 'system', 'Người dùng đã từ chối yêu cầu giao việc.');
          this.db.upsertTask(task);
          this.broadcast({ type: 'task_updated', task });
          return { approval: updated, task };
        }

        const result = await this.executeApprovedOrAutonomousTask({
          taskId: task.id,
          title: task.title,
          prompt: task.prompt,
          repoPath: task.repoPath,
          leadAgentId: task.leadAgentId,
          executorTarget: task.executorAgentId,
          criticAgentId: task.criticAgentId,
          autonomyMode: 'supervised',
        });
        return { approval: updated, task: result.task ?? task };
      }
    }

    return { approval: updated };
  }

  getTaskStatus(taskId: string): TaskRecord | null {
    return this.db.getTask(taskId);
  }

  async readTaskDiff(taskId: string): Promise<string> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.worktreePath) {
      const diff = await this.worktrees.getDiff(task.worktreePath);
      task.diffText = diff;
      task.updatedAt = new Date().toISOString();
      this.db.upsertTask(task);
      return diff;
    }
    return task.diffText;
  }

  sendFollowup(taskId: string, input: string): { sent: boolean; message: string } {
    const task = this.db.getTask(taskId);
    if (!task) return { sent: false, message: `Không tìm thấy task ${taskId}.` };
    const payload = input.endsWith('\n') ? input : `${input}\n`;
    const sent = this.runner.sendInput(taskId, payload);
    if (sent) {
      this.appendLog(task, 'stdin', input);
      return { sent: true, message: `Đã gửi lệnh vào tiến trình ${taskId}.` };
    }
    return { sent: false, message: `Task ${taskId} hiện không nhận dữ liệu qua stdin.` };
  }

  async askCritic(taskId: string, criticAgentId?: string): Promise<CriticReview> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const settings = this.db.getSettings();
    const targetCriticId = criticAgentId || task.criticAgentId || settings.criticAgentId;
    const critic = this.db.getProfile(targetCriticId);
    if (!critic) throw new Error(`Critic agent not found: ${targetCriticId}`);

    const diff = await this.readTaskDiff(taskId);
    this.logBuffer.flush();
    const taskForCritic: TaskRecord = {
      ...task,
      logs: this.db.getRecentTaskLogs(task.id, 200),
    };
    const review = await this.criticEvaluator(critic, taskForCritic, diff);
    task.criticReviews.push(review);
    this.appendLog(task, 'system', `Critic (${critic.id}): [${review.verdict}] ${review.summary}`);
    this.db.upsertTask(task);
    this.broadcast({ type: 'task_updated', task });
    return review;
  }

  requestApproval(params: {
    title: string;
    summary: string;
    requestedByAgentId?: string;
    targetAgentId?: string;
    taskId?: string | null;
    payload?: Record<string, unknown>;
  }): ApprovalRequest {
    const settings = this.db.getSettings();
    const approval: ApprovalRequest = {
      id: `apr_${crypto.randomBytes(6).toString('hex')}`,
      taskId: params.taskId ?? null,
      kind: 'custom',
      requestedByAgentId: params.requestedByAgentId ?? settings.leadAgentId,
      targetAgentId: params.targetAgentId ?? settings.executorTarget,
      title: params.title,
      summary: params.summary,
      payload: params.payload ?? {},
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
      resolvedScope: null,
      resolvedDeviceId: null,
    };
    this.db.upsertApproval(approval);
    this.broadcast({ type: 'approval_created', approval });
    return approval;
  }

  async killTask(taskId: string): Promise<{ killed: boolean; pid: number | null }> {
    const execution = this.activeTasks.get(taskId);
    if (!execution) {
      this.logBuffer.flush();
      return { killed: false, pid: null };
    }
    this.killedTaskIds.add(taskId);
    const pid = await this.runner.killTask(taskId);
    await execution;
    this.logBuffer.flush();
    return { killed: true, pid };
  }

  async triggerKillSwitch(): Promise<{
    killedTaskIds: string[];
    killedPids: number[];
    failedTaskIds: string[];
  }> {
    const taskIds = [...this.activeTasks.keys()];
    const results = await Promise.allSettled(taskIds.map((id) => this.killTask(id)));
    this.logBuffer.flush();
    const killedTaskIds: string[] = [];
    const killedPids: number[] = [];
    const failedTaskIds: string[] = [];
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        failedTaskIds.push(taskIds[index]);
      } else if (result.value.killed) {
        killedTaskIds.push(taskIds[index]);
        if (result.value.pid !== null) killedPids.push(result.value.pid);
      }
    });
    this.broadcast({
      type: 'kill_switch',
      triggeredAt: new Date().toISOString(),
      killedTaskIds,
      killedPids,
    });
    return { killedTaskIds, killedPids, failedTaskIds };
  }

  async handleLeadChat(userMessage: string): Promise<{
    userMsg: ChatMessage;
    leadMsg: ChatMessage;
    dispatchResult?: DispatchTaskResult;
  }> {
    const settings = this.db.getSettings();
    const leadProfile = this.db.getProfile(settings.leadAgentId);
    const userMsg: ChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      role: 'user',
      agentId: null,
      content: userMessage,
      createdAt: new Date().toISOString(),
    };
    this.db.addChatMessage(userMsg);
    this.broadcast({ type: 'chat_message', message: userMsg });

    // Detect explicit dispatch command (/dispatch <prompt>) or advisory discussion
    const dispatchMatch = userMessage.match(/^\/(?:dispatch|run|giao)\s+([\s\S]+)$/i);
    let dispatchResult: DispatchTaskResult | undefined;
    let replyContent: string;

    if (dispatchMatch) {
      const prompt = dispatchMatch[1].trim();
      dispatchResult = await this.dispatchTask({
        title: prompt.slice(0, 64),
        prompt,
        requestedByAgentId: settings.leadAgentId,
      });
      replyContent = dispatchResult.message;
    } else {
      const snaps = this.quota.getLatestSnapshots();
      const poolProfiles = this.pool.getPoolProfiles();
      const activeCount = poolProfiles.filter((p) => !this.pool.isInCooldown(p)).length;
      const modeLabel =
        settings.autonomyMode === 'advisory'
          ? 'Chỉ Tư vấn (read-only)'
          : settings.autonomyMode === 'supervised'
            ? 'Hỏi trước khi giao'
            : `Tự lái có rào chắn (tối đa ${settings.maxHandoffLoops} vòng)`;

      replyContent = [
        `[${leadProfile?.name ?? settings.leadAgentId} • Chế độ: ${modeLabel}]`,
        `Đã ghi nhận yêu cầu: "${userMessage}".`,
        `Trạng thái hiện tại: Codex Pool còn ${activeCount}/${poolProfiles.length} tài khoản sẵn sàng (${Object.keys(snaps).length} snapshot quota đã cập nhật).`,
        settings.autonomyMode === 'advisory'
          ? 'Tôi đang ở chế độ Chỉ Tư vấn nên sẽ không tự động giao việc. Nếu bạn muốn triển khai, hãy chuyển chế độ và gõ `/dispatch <yêu cầu>` hoặc dùng công cụ MCP `dispatch_task`.'
          : 'Bạn có thể gõ `/dispatch <mô tả task>` hoặc gọi MCP tool `dispatch_task` để tôi tạo worktree riêng và điều phối Executor + Critic.',
      ].join('\n');
    }

    const leadMsg: ChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      role: 'lead',
      agentId: settings.leadAgentId,
      content: replyContent,
      taskId: dispatchResult?.task?.id ?? null,
      approvalId: dispatchResult?.approval?.id ?? null,
      createdAt: new Date().toISOString(),
    };
    this.db.addChatMessage(leadMsg);
    this.broadcast({ type: 'chat_message', message: leadMsg });

    return { userMsg, leadMsg, dispatchResult };
  }
}
