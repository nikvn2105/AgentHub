import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentProfile,
  ApplyResultMode,
  ApprovalRequest,
  BatchApplyItemResult,
  BatchApplyPreview,
  BatchApplyTaskPreview,
  ChatAttachment,
  ChatMessage,
  ChatQuestion,
  CriticReview,
  DiffFileSummary,
  ProjectMemoryRecord,
  QuotaSnapshot,
  ReasoningEffort,
  TaskLogEntry,
  TaskRecord,
  TaskUrgency,
  WorktreeBaseStrategy,
  WsEvent,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import { TaskLogBuffer } from '../db/task-log-buffer.js';
import {
  buildModelAndEffortArgs,
  buildTaskInvocation,
  ensureProfileHome,
  resolveEffectiveModelAndEffort,
  stripExistingModelAndEffortArgs,
} from '../agents/adapters.js';
import {
  buildSkillsPromptSection,
  DEFAULT_ALWAYS_ON_SKILLS,
  extractExplicitSkills,
} from '../agents/skills-sync.js';
import { CodexPoolManager, computeEffectiveRemainingPct } from '../agents/codex-pool.js';
import { AgentProcessRunner, LocalProcessRunner } from '../agents/process-runner.js';
import { terminateProcessTree } from '../agents/process-tree.js';
import { GitWorktreeManager, resolveWorktreesBaseDir } from '../git/worktree-manager.js';
import { MediaStore } from '../server/media.js';
import { HybridQuotaEngine } from '../quota/quota-engine.js';
import {
  detectRateLimitOnExit,
  detectStructuredRateLimit,
  parseContextUsageLine,
  withoutExpiredQuotaWindows,
} from '../quota/parsers.js';
import { clampHandoffLoops } from '../security/validation.js';
import { validateWorkspaceRepoPath } from '../security/workspace-guard.js';
import { runCriticViaCli, runLeadChatViaCli, trivialDiffLineCount } from './lead-critic-cli.js';
import { handleSlashCommand, SlashChatAuthContext } from './slash-commands.js';
import { parseStructuredStreamCard } from './stream-cards.js';
import { TaskSemaphore } from './task-semaphore.js';

export type WsBroadcaster = (event: WsEvent) => void;

interface LeadChatOptions {
  mode?: 'queue' | 'steer';
  conversationId?: string;
  source?: 'voice';
  spoken?: boolean;
  onQuestion?: (message: ChatMessage) => void;
}

export interface DispatchTaskInput {
  title: string;
  prompt: string;
  repoPath?: string;
  executorTarget?: string;
  criticAgentId?: string | null;
  requestedByAgentId?: string;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  modelReason?: string | null;
  baseStrategy?: WorktreeBaseStrategy;
  allowNonGit?: boolean;
  urgency?: TaskUrgency;
  notifyLeadOnComplete?: boolean;
  conversationId?: string;
}

interface CompletedExecutorReport {
  conversationId: string;
  taskId: string;
  title: string;
  executorAgentId: string;
  status: TaskRecord['status'];
  branchName: string | null;
  criticVerdict: string | null;
  criticSummary: string | null;
  replyExcerpt: string;
}

type ExecutorSelection = Pick<DispatchTaskInput, 'executorTarget' | 'model' | 'reasoningEffort' | 'urgency'>;

export interface DispatchTaskResult {
  status: 'blocked' | 'pending_approval' | 'dispatched' | 'quota_exceeded' | 'error';
  message: string;
  dirtyRepoWarning?: string;
  task?: TaskRecord;
  approval?: ApprovalRequest;
}

export type CriticEvaluator = (
  criticProfile: AgentProfile,
  task: TaskRecord,
  diffText: string,
) => Promise<CriticReview>;

function formatIssueLine(issue: CriticReview['issues'][number]): string {
  if (typeof issue === 'string') return issue;
  const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}: ` : '';
  return `[${issue.severity}] ${loc}${issue.message}`;
}

function issueSignature(issues: CriticReview['issues']): string {
  return issues
    .map((i) => (typeof i === 'string' ? i.trim().toLowerCase() : `${i.file ?? ''}:${i.line ?? ''}:${i.message.trim().toLowerCase()}`))
    .sort()
    .join('|');
}

function getDeferrableReset(resetAt?: string | null): number | null {
  const resetMs = Date.parse(resetAt ?? '');
  const delay = resetMs - Date.now();
  return delay > 0 && delay <= 24 * 60 * 60_000 ? resetMs : null;
}

export class LeadOrchestrator {
  private activeTasks = new Map<string, Promise<void>>();
  private activeTaskRecords = new Map<string, TaskRecord>();
  private deferredQuotaCancels = new Map<string, () => void>();
  private killedTaskIds = new Set<string>();
  private steeredLeadTaskIds = new Set<string>();
  private leadTrackedTasks = new Map<string, string>();
  private pendingLeadReports: CompletedExecutorReport[] = [];
  private leadWakeTimer: NodeJS.Timeout | null = null;
  private consecutiveAutoWakeups = new Map<string, number>();
  private chatTurns = new Map<string, Promise<unknown>>();
  private leadQuestionListeners = new Map<string, (message: ChatMessage) => void>();
  private chatQueue = new AbortController();
  private readonly maxConsecutiveAutoWakeups = 4;
  private readonly logBuffer: TaskLogBuffer;
  private readonly semaphore = new TaskSemaphore();
  private readonly criticEvaluator: CriticEvaluator;

  constructor(
    private readonly db: AgentHubDatabase,
    private readonly pool: CodexPoolManager,
    private readonly quota: HybridQuotaEngine,
    private readonly worktrees: GitWorktreeManager,
    private readonly runner: AgentProcessRunner = new LocalProcessRunner(),
    private readonly broadcast: WsBroadcaster = () => {},
    criticEvaluator?: CriticEvaluator,
    private readonly agentToken?: string,
    private readonly getMcpUrl: () => string = () =>
      `http://127.0.0.1:${this.db.getSettings().remotePort}/mcp`,
    private readonly mediaStore: MediaStore = new MediaStore(
      path.join(os.tmpdir(), 'agenthub-media-default'),
    ),
  ) {
    this.logBuffer = new TaskLogBuffer(db);
    this.quota.onQuotaUpdate((snapshot) => {
      if (!snapshot.contextUsage) return;
      for (const activeTask of this.activeTaskRecords.values()) {
        if (activeTask.executorAgentId !== snapshot.agentId) continue;
        const prevUpdated = activeTask.contextUsage?.updatedAt ?? '';
        if (snapshot.contextUsage.updatedAt >= prevUpdated) {
          activeTask.contextUsage = snapshot.contextUsage;
          activeTask.updatedAt = new Date().toISOString();
          this.db.upsertTask(activeTask);
          this.broadcast({ type: 'task_updated', task: activeTask });
        }
      }
    });
    this.criticEvaluator =
      criticEvaluator ??
      ((criticProfile, task, diffText) =>
        runCriticViaCli({
          criticProfile,
          task,
          diffText,
          recentLogs: task.logs ?? this.db.getRecentTaskLogs(task.id, 200),
          runner: this.runner,
          cwd: task.worktreePath ?? task.repoPath,
          agentToken: this.agentToken,
          alwaysOnSkills: this.db.getSettings().alwaysOnSkills ?? DEFAULT_ALWAYS_ON_SKILLS,
        }));
  }

  postChatMessage(message: ChatMessage): ChatMessage {
    const conversationId = message.conversationId ?? this.db.defaultConversationId();
    const saved = this.db.addChatMessage({ ...message, conversationId });
    const conversation = this.db.getConversation(conversationId);
    if (conversation) this.broadcast({ type: 'chat_message', conversationId, message: saved, conversation });
    return saved;
  }

  askUser(questions: ChatQuestion[], conversationId = this.db.defaultConversationId(), leadTaskId?: string): ChatMessage {
    if (!this.db.getConversation(conversationId)) throw new Error('Không tìm thấy cuộc trò chuyện.');
    const message = this.postChatMessage({
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      conversationId,
      role: 'lead',
      agentId: this.db.getSettings().leadAgentId,
      content: questions.map(({ question }) => question).join('\n'),
      questions,
      createdAt: new Date().toISOString(),
    });
    if (leadTaskId && this.activeTaskRecords.get(leadTaskId)?.conversationId === conversationId) {
      this.leadQuestionListeners.get(leadTaskId)?.(message);
    }
    return message;
  }

  private streamChatMessage(conversationId: string, message: ChatMessage): void {
    if (!this.db.getConversation(conversationId)) return;
    this.broadcast({ type: 'chat_message', conversationId, message: { ...message, conversationId } });
  }

  private emitApprovalWithChat(approval: ApprovalRequest): void {
    if (approval.taskId && this.worktrees.isCleaningTask(approval.taskId)) {
      throw new Error('Worktree đang được dọn. Vui lòng thử lại sau.');
    }
    this.db.upsertApproval(approval);
    this.broadcast({ type: 'approval_created', approval });

    const payload = approval.payload ?? {};
    const lines: string[] = [
      `[Xin phép phê duyệt] **${approval.title}**`,
      approval.summary,
    ];
    if (typeof payload.repoPath === 'string' && payload.repoPath.trim()) {
      lines.push(`Phạm vi / đường dẫn: \`${payload.repoPath}\``);
    }
    if (typeof payload.command === 'string' && payload.command.trim()) {
      lines.push(`Lệnh đề xuất: \`${payload.command}\``);
    }
    if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
      lines.push(`Chi tiết yêu cầu:\n${payload.prompt}`);
    }
    lines.push('Vui lòng bấm **Duyệt & Chạy** hoặc **Từ chối** trên thẻ phê duyệt.');

    this.postChatMessage({
      id: `chat_${crypto.randomBytes(6).toString('hex')}`,
      role: 'lead',
      agentId: approval.requestedByAgentId,
      content: lines.join('\n\n'),
      taskId: approval.taskId,
      approvalId: approval.id,
      createdAt: approval.createdAt,
      conversationId: approval.conversationId,
    });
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
    if (settings.agentAdminMode) {
      return candidate;
    }
    return validateWorkspaceRepoPath(candidate, settings.allowedWorkspaceRoots);
  }

  private async resolveExecutor(
    target: string,
    request: ExecutorSelection,
    excludeAccountIds?: ReadonlySet<string>,
  ): Promise<{
    profile: AgentProfile | null;
    snapshot: QuotaSnapshot | null;
    earliestResetAt?: string | null;
    error?: string;
    reason?: string;
  }> {
    if (target === 'codex-pool') {
      const settings = this.db.getSettings();
      const estimateFor = (provider: AgentProfile['provider']) => {
        const { model, effort } = resolveEffectiveModelAndEffort(
          provider,
          request.model ?? settings.executorModel,
          request.reasoningEffort ?? settings.executorReasoningEffort,
        );
        return this.quota.getEstimatedTaskCost(model, effort);
      };
      const snaps = await this.quota.preCheckAll(false);
      const now = new Date();
      const outcome = this.pool.selectAccountOrExplain(snaps, settings.codexPool, now, {
        urgency: request.urgency ?? 'normal',
        activeTasksByAccount: this.semaphore.getActiveByAccount(),
        excludeAccountIds,
        estimatedCostPct: estimateFor('codex'),
      });
      if (!outcome.selected) {
        if (request.executorTarget === 'codex-pool' && settings.allowCrossProviderFallback) {
          for (const profile of this.db.listProfiles()) {
            if (!profile.enabled || profile.poolGroup === 'codex-pool' ||
                (profile.provider !== 'claude' && profile.provider !== 'agy') ||
                excludeAccountIds?.has(profile.id) || this.pool.isInCooldown(profile, now)) continue;

            const observed = snaps.get(profile.id);
            const snapshot = observed && withoutExpiredQuotaWindows(observed, now);
            if (snapshot?.status !== 'ok') continue;
            const remaining = computeEffectiveRemainingPct(snapshot);
            const estimate = estimateFor(profile.provider);
            if (remaining === null || remaining <= estimate || remaining <= 100 - settings.quotaCeilingPct) continue;

            const provider = profile.provider === 'claude' ? 'Claude' : 'AGY';
            return {
              profile,
              snapshot,
              reason: `Codex Pool đã cạn quota hoặc không khả dụng. Chuyển Executor sang ${provider} (${profile.id}), còn ${remaining}% quota, ước tính ~${Number(estimate.toFixed(1))}%/task.`,
            };
          }
        }
        return {
          profile: null,
          snapshot: null,
          earliestResetAt: outcome.earliestResetAt,
          error: outcome.error,
        };
      }
      this.pool.markUsed(outcome.selected.profile.id);
      return {
        profile: outcome.selected.profile,
        snapshot: outcome.selected.snapshot,
        reason: outcome.selected.reason,
      };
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
    const conversationId = input.conversationId ?? this.db.defaultConversationId();
    const settings = this.db.getSettings();
    const mode = settings.autonomyMode;
    const leadAgentId = input.requestedByAgentId || settings.leadAgentId;
    const executorTarget = input.executorTarget || settings.executorTarget;
    const criticAgentId = input.criticAgentId !== undefined ? input.criticAgentId : settings.criticAgentId;

    const repoPath = this.resolveRepoPath(input.repoPath);
    const isGit = await this.worktrees.isGitRepo(repoPath);
    const baseStrategy: WorktreeBaseStrategy = input.baseStrategy ?? 'head';
    const urgency: TaskUrgency = input.urgency ?? 'normal';
    let dirtyRepoWarning: string | undefined;

    if (isGit) {
      const dirtyCheck = await this.worktrees.isRepoDirty(repoPath);
      if (dirtyCheck.dirty) {
        dirtyRepoWarning = `Repo chính đang có ${dirtyCheck.changedCount} thay đổi chưa commit. Chiến lược hiện tại: ${baseStrategy} (có thể chọn "head" hoặc "snapshot").`;
      }
    }

    const nowIso = new Date().toISOString();
    const taskId = `task_${crypto.randomBytes(6).toString('hex')}`;
    if (input.notifyLeadOnComplete || this.hasActiveLeadTask(conversationId)) {
      this.leadTrackedTasks.set(taskId, conversationId);
    }
    const requestedModel =
      settings.executorModel && settings.executorModel !== 'auto'
        ? settings.executorModel
        : input.model?.trim() || 'auto';
    const requestedEffort: ReasoningEffort =
      settings.executorReasoningEffort && settings.executorReasoningEffort !== 'auto'
        ? settings.executorReasoningEffort
        : input.reasoningEffort ?? 'auto';
    const modelReason = input.modelReason?.trim() || null;

    // Non-git directory is blocked by default; requires explicit approval stating "không cô lập"
    if (!isGit && !input.allowNonGit) {
      const task: TaskRecord = {
        id: taskId,
        conversationId,
        title: input.title,
        prompt: input.prompt,
        repoPath,
        worktreePath: null,
        branchName: null,
        nonGitIsolated: false,
        urgency,
        leadAgentId,
        executorAgentId: executorTarget,
        criticAgentId,
        model: requestedModel,
        reasoningEffort: requestedEffort,
        modelReason,
        status: 'pending_approval',
        autonomyMode: mode,
        handoffLoop: 0,
        maxHandoffLoops: clampHandoffLoops(settings.maxHandoffLoops),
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
        conversationId,
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        taskId,
        kind: 'non_git_workspace',
        requestedByAgentId: leadAgentId,
        targetAgentId: executorTarget,
        title: `Cảnh báo không cô lập (non-git): ${input.title}`,
        summary: `Thư mục "${repoPath}" KHÔNG phải git repository (không cô lập bằng worktree). Chỉ duyệt nếu bạn chấp nhận cho agent sửa trực tiếp.`,
        payload: {
          taskId,
          title: input.title,
          prompt: input.prompt,
          repoPath,
          executorTarget,
          criticAgentId,
          model: requestedModel,
          reasoningEffort: requestedEffort,
          modelReason,
          autonomyMode: mode,
          allowNonGit: true,
          urgency,
        },
        status: 'pending',
        createdAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
        resolvedScope: null,
        resolvedDeviceId: null,
      };
      this.emitApprovalWithChat(approval);

      return {
        status: 'pending_approval',
        message: 'Thư mục không phải git repo (không cô lập). Đã tạo yêu cầu phê duyệt riêng.',
        task,
        approval,
      };
    }

    // 1 & 2. Advisory & Supervised modes require user approval before executing
    if (mode === 'advisory' || mode === 'supervised') {
      const task: TaskRecord = {
        id: taskId,
        conversationId,
        title: input.title,
        prompt: input.prompt,
        repoPath,
        worktreePath: null,
        branchName: null,
        baseStrategy,
        dirtyRepoWarning: dirtyRepoWarning ?? null,
        nonGitIsolated: !isGit,
        urgency,
        leadAgentId,
        executorAgentId: executorTarget,
        criticAgentId,
        model: requestedModel,
        reasoningEffort: requestedEffort,
        modelReason,
        status: 'pending_approval',
        autonomyMode: mode,
        handoffLoop: 0,
        maxHandoffLoops: clampHandoffLoops(settings.maxHandoffLoops),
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
      this.db.appendTaskLog(
        taskId,
        'system',
        mode === 'advisory'
          ? `Chế độ advisory: cần người dùng duyệt trước khi chạy cho ${executorTarget}.`
          : `Đang chờ người dùng duyệt giao việc cho ${executorTarget}...`,
        nowIso,
      );
      this.broadcast({ type: 'task_updated', task });

      const approval: ApprovalRequest = {
        conversationId,
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        taskId,
        kind: 'dispatch_task',
        requestedByAgentId: leadAgentId,
        targetAgentId: executorTarget,
        title: `Duyệt giao task: ${input.title}`,
        summary:
          mode === 'advisory'
            ? `[Advisory] Cần duyệt trước khi thực thi: Lead (${leadAgentId}) đề xuất giao cho ${executorTarget} trong ${repoPath}.`
            : `Lead (${leadAgentId}) muốn giao cho ${executorTarget} thực hiện trong ${repoPath}.`,
        payload: {
          taskId,
          title: input.title,
          prompt: input.prompt,
          repoPath,
          executorTarget,
          criticAgentId,
          model: requestedModel,
          reasoningEffort: requestedEffort,
          modelReason,
          autonomyMode: mode,
          baseStrategy,
          dirtyRepoWarning: dirtyRepoWarning ?? null,
          allowNonGit: Boolean(input.allowNonGit),
          urgency,
        },
        status: 'pending',
        createdAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
        resolvedScope: null,
        resolvedDeviceId: null,
      };
      this.emitApprovalWithChat(approval);

      return {
        status: 'pending_approval',
        message:
          mode === 'advisory'
            ? 'Chế độ Chỉ Tư vấn (advisory): đã tạo yêu cầu phê duyệt (cần duyệt), không tự động thực thi.'
            : 'Đã tạo thẻ yêu cầu phê duyệt (ApprovalRequest). Đang chờ người dùng bấm Duyệt.',
        dirtyRepoWarning,
        task,
        approval,
      };
    }

    // 3. Autonomous mode: check quota ceiling & dispatch immediately
    const res = await this.executeApprovedOrAutonomousTask({
      taskId,
      conversationId,
      title: input.title,
      prompt: input.prompt,
      repoPath,
      leadAgentId,
      executorTarget,
      criticAgentId,
      model: requestedModel,
      reasoningEffort: requestedEffort,
      modelReason,
      autonomyMode: mode,
      baseStrategy,
      dirtyRepoWarning,
      allowNonGit: Boolean(input.allowNonGit),
      urgency,
    });
    if (res.status !== 'dispatched') {
      this.leadTrackedTasks.delete(taskId);
      this.maybeScheduleLeadFollowup();
    }
    return { ...res, ...(dirtyRepoWarning ? { dirtyRepoWarning } : {}) };
  }

  private async executeApprovedOrAutonomousTask(params: {
    taskId: string;
    conversationId?: string;
    title: string;
    prompt: string;
    repoPath: string;
    leadAgentId: string;
    executorTarget: string;
    criticAgentId: string | null;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    modelReason?: string | null;
    autonomyMode: 'advisory' | 'supervised' | 'autonomous';
    baseStrategy?: WorktreeBaseStrategy;
    dirtyRepoWarning?: string;
    allowNonGit?: boolean;
    urgency?: TaskUrgency;
  }, afterQuotaWait = false): Promise<DispatchTaskResult> {
    const settings = this.db.getSettings();
    const request = {
      ...params,
      model: params.model ?? settings.executorModel ?? 'auto',
      reasoningEffort: params.reasoningEffort ?? settings.executorReasoningEffort ?? 'auto',
    };
    const resolved = await this.resolveExecutor(params.executorTarget, request);
    const { profile } = resolved;
    const resetMs = !profile && !afterQuotaWait ? getDeferrableReset(resolved.earliestResetAt) : null;
    if (!profile && resetMs === null) {
      return {
        status: 'error',
        message: resolved.error || 'Không chọn được Executor khả dụng.',
      };
    }

    const beforeSnapshot = profile
      ? resolved.snapshot ?? (await this.quota.preCheck(profile.id, { forceRefresh: false }))
      : null;

    // Quota ceiling guardrail: never block when quota is unknown (Claude/agy/unobserved Codex)
    const primaryHit = (beforeSnapshot?.primaryUsedPct ?? -1) >= settings.quotaCeilingPct;
    const secondaryHit = (beforeSnapshot?.secondaryUsedPct ?? -1) >= settings.quotaCeilingPct;
    if (profile && beforeSnapshot && (primaryHit || secondaryHit)) {
      const pct = secondaryHit ? beforeSnapshot.secondaryUsedPct : beforeSnapshot.primaryUsedPct;
      const winLabel = secondaryHit ? 'tuần' : '5h';
      return {
        status: 'quota_exceeded',
        message: `Đã chạm trần quota ${winLabel} (${pct}% >= ${settings.quotaCeilingPct}%) trên ${profile.id}. Dừng giao việc để bảo vệ tài khoản.`,
      };
    }

    let worktreePath: string | null = null;
    let branchName: string | null = null;
    let baseCommit: string | undefined;

    const isGit = await this.worktrees.isGitRepo(params.repoPath);
    if (afterQuotaWait && this.killedTaskIds.has(params.taskId)) {
      return { status: 'blocked', message: 'Đã hủy tác vụ.' };
    }
    if (isGit && profile) {
      const wt = await this.worktrees.createWorktree(
        params.repoPath,
        params.taskId,
        params.baseStrategy ?? 'head',
      );
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      baseCommit = wt.baseCommit;
    } else if (!isGit && !params.allowNonGit) {
      return {
        status: 'blocked',
        message: 'Thư mục không phải git repo (không cô lập) và chưa được phê duyệt rõ ràng.',
      };
    }
    if (afterQuotaWait && this.killedTaskIds.has(params.taskId)) {
      return { status: 'blocked', message: 'Đã hủy tác vụ.' };
    }

    const nowIso = new Date().toISOString();
    const existing = this.db.getTask(params.taskId);
    const resolvedME = resolveEffectiveModelAndEffort(
      profile?.provider ?? 'codex',
      request.model,
      request.reasoningEffort,
    );
    const task: TaskRecord = {
      id: params.taskId,
      conversationId: params.conversationId ?? existing?.conversationId ?? this.db.defaultConversationId(),
      title: params.title,
      prompt: params.prompt,
      repoPath: params.repoPath,
      worktreePath,
      branchName,
      baseCommit: baseCommit ?? null,
      baseStrategy: params.baseStrategy ?? 'head',
      dirtyRepoWarning: params.dirtyRepoWarning ?? null,
      nonGitIsolated: !isGit,
      urgency: params.urgency ?? 'normal',
      leadAgentId: params.leadAgentId,
      executorAgentId: profile?.id ?? params.executorTarget,
      criticAgentId: params.criticAgentId,
      model: resolvedME.model,
      reasoningEffort: resolvedME.effort ?? 'auto',
      modelReason: params.modelReason ?? existing?.modelReason ?? null,
      status: profile ? 'running' : 'queued',
      autonomyMode: params.autonomyMode,
      handoffLoop: 1,
      maxHandoffLoops: clampHandoffLoops(settings.maxHandoffLoops),
      logs: [
        ...(existing?.logs ?? []),
        ...(profile ? [{
          timestamp: nowIso,
          stream: 'system' as const,
          text: `Khởi chạy Executor ${profile.name} (${profile.id})${worktreePath ? ` tại worktree ${branchName}` : ''}.`,
        }] : []),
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

    if (!profile) {
      const { waiting, reason } = this.waitForQuotaReset(task, resetMs!);
      const execution = waiting.then(async (ready) => {
        let message = 'Đã hủy tác vụ.';
        if (ready && !this.killedTaskIds.has(task.id)) {
          try {
            const result = await this.executeApprovedOrAutonomousTask(request, true);
            if (result.status === 'dispatched') return;
            message = result.message;
          } catch (err) {
            message = err instanceof Error ? err.message : String(err);
          }
        }
        const killed = this.killedTaskIds.has(task.id);
        if (killed) message = 'Đã hủy tác vụ.';
        task.status = killed ? 'killed' : 'failed';
        task.completedAt = new Date().toISOString();
        this.appendLog(task, 'system', message);
        this.logBuffer.flush();
        this.db.upsertTask(task);
        this.broadcast({ type: 'task_updated', task });
        this.postQuotaWaitMessage(task, `[${killed ? 'Đã dừng' : 'Thất bại khởi chạy'}] **${task.title}**\n\n${message}`);
        this.finishLeadTracking(task, message);
      });
      this.trackTaskExecution(task.id, execution);
      return { status: 'dispatched', message: reason, task };
    }

    this.db.upsertTask(task);
    if (resolved.reason) this.appendLog(task, 'system', resolved.reason);
    this.broadcast({ type: 'task_updated', task });
    this.trackTaskExecution(task.id, this.runExecutorAndCriticLoop(task, profile, request, baseCommit));

    return {
      status: 'dispatched',
      message: `Đã giao task "${task.title}" cho ${profile.id}.`,
      task,
    };
  }

  private trackTaskExecution(taskId: string, execution: Promise<void>): void {
    this.activeTasks.set(taskId, execution);
    const removeTask = () => {
      if (this.activeTasks.get(taskId) !== execution) return;
      this.activeTasks.delete(taskId);
      this.killedTaskIds.delete(taskId);
    };
    void execution.then(removeTask, removeTask);
  }

  private postQuotaWaitMessage(task: TaskRecord, content: string): void {
    this.postChatMessage({
      id: `chat_task_${task.id}`,
      conversationId: task.conversationId,
      role: 'lead',
      agentId: task.executorAgentId,
      content,
      taskId: task.id,
      createdAt: new Date().toISOString(),
    });
  }

  private waitForQuotaReset(task: TaskRecord, resetMs: number): { waiting: Promise<boolean>; reason: string } {
    const resetTime = new Date(resetMs).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const reason = `Chờ quota reset lúc ${resetTime}`;
    const waiting = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.deferredQuotaCancels.delete(task.id);
        resolve(true);
      }, resetMs + 60_000 - Date.now());
      timer.unref?.();
      this.deferredQuotaCancels.set(task.id, () => {
        clearTimeout(timer);
        this.deferredQuotaCancels.delete(task.id);
        resolve(false);
      });
    });
    delete task.process;
    task.status = 'queued';
    task.updatedAt = new Date().toISOString();
    this.db.upsertTask(task);
    this.appendLog(task, 'system', reason);
    this.logBuffer.flush();
    this.broadcast({ type: 'task_updated', task });
    this.postQuotaWaitMessage(task, `[Đang chờ] **${task.title}**\n\n${reason}`);
    return { waiting, reason };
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
    onStdoutLine?: (line: string) => void,
  ): Promise<{ exitCode: number | null; hit429: boolean; rateLimitReset: string | null }> {
    ensureProfileHome(profile);
    const cwd = task.worktreePath ?? task.repoPath;
    const settings = this.db.getSettings();
    const isAdminMode = Boolean(settings.agentAdminMode);
    const alwaysOnSkills = settings.alwaysOnSkills ?? DEFAULT_ALWAYS_ON_SKILLS;
    const explicitSkills = extractExplicitSkills(prompt);
    const skillsBlock = buildSkillsPromptSection(alwaysOnSkills, explicitSkills, true);
    const activeMemory = this.getProjectMemoryForPath(task.repoPath);
    const memoryBlock = activeMemory?.content.trim()
      ? `[GHI NHỚ DÀI HẠN DỰ ÁN]\n${activeMemory.content.trim().slice(0, 4000)}`
      : '';
    const scopedPrompt = isAdminMode
      ? [
          '[CHẾ ĐỘ ADMIN TOÀN QUYỀN MÁY TÍNH — AGENTHUB]',
          `- Chủ máy đã chủ động bật Chế độ Admin toàn quyền máy tính. Bạn được phép đọc, ghi, sửa, xóa, cài đặt và chạy lệnh PowerShell/CMD/agent-desktop trên toàn bộ máy tính để hoàn thành yêu cầu.`,
          `- Thư mục làm việc mặc định hiện tại: ${cwd}`,
          `- Trả về đầy đủ toàn bộ kết quả thực hiện, thay đổi và lỗi (nếu có).`,
          memoryBlock,
          skillsBlock,
          '',
          prompt,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          '[QUY TẮC PHẠM VI AGENTHUB]',
          `- Bạn ĐƯỢC PHÉP đọc mọi thông tin, tệp, log, cấu hình trên máy để điều tra và kiểm tra.`,
          `- Bạn CHỈ ĐƯỢC thao tác (tạo/sửa/xóa tệp, chạy lệnh thay đổi trạng thái) trong thư mục dự án/worktree hiện tại: ${cwd}`,
          `- Nếu cần thao tác NGOÀI phạm vi thư mục dự án này, KHÔNG tự thực hiện; hãy nêu rõ lời xin phép (đường dẫn, thao tác/lệnh cụ thể, lý do) trong báo cáo kết quả để người dùng phê duyệt.`,
          `- Trả về đầy đủ toàn bộ kết quả kiểm tra, thay đổi và đề xuất xin phép (nếu có).`,
          memoryBlock,
          skillsBlock,
          '',
          prompt,
        ]
          .filter(Boolean)
          .join('\n');

    const resolvedRunME = resolveEffectiveModelAndEffort(
      profile.provider,
      task.model ?? settings.executorModel ?? 'auto',
      task.reasoningEffort ?? settings.executorReasoningEffort ?? 'auto',
    );
    const modelEffortArgs = buildModelAndEffortArgs(
      profile.provider,
      resolvedRunME.model,
      resolvedRunME.effort,
    );
    const cleanedProfileArgs = stripExistingModelAndEffortArgs(profile.cliArgs);

    const profileForRun: AgentProfile =
      profile.provider === 'claude'
        ? {
            ...profile,
            cliArgs: isAdminMode
              ? [...cleanedProfileArgs, '--dangerously-skip-permissions', ...modelEffortArgs]
              : [
                  ...cleanedProfileArgs,
                  '--allowedTools',
                  'Read',
                  'Glob',
                  'Grep',
                  'LS',
                  'Edit',
                  'Write',
                  'Bash',
                  '--permission-mode',
                  'acceptEdits',
                  ...modelEffortArgs,
                ],
          }
        : {
            ...profile,
            cliArgs: [...cleanedProfileArgs, ...modelEffortArgs],
          };

    const invocation = buildTaskInvocation(profileForRun, scopedPrompt, cwd);
    if (profile.provider === 'codex') {
      if (isAdminMode) {
        const cleaned: string[] = [];
        for (let i = 0; i < invocation.args.length; i++) {
          const arg = invocation.args[i];
          if (arg === '-s' || arg === '--sandbox') {
            i += 1;
            continue;
          }
          if (arg.startsWith('--sandbox=')) continue;
          cleaned.push(arg);
        }
        const execIdx = cleaned.indexOf('exec');
        cleaned.splice(execIdx !== -1 ? execIdx + 1 : 0, 0, '--dangerously-bypass-approvals-and-sandbox');
        invocation.args = cleaned;
      } else if (process.platform === 'win32') {
        const sbIdx = invocation.args.indexOf('--sandbox');
        if (sbIdx !== -1 && invocation.args[sbIdx + 1] === 'workspace-write') {
          invocation.args[sbIdx + 1] = 'danger-full-access';
        }
      }
    }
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
          onStdoutLine?.(line);
          const ctx = parseContextUsageLine(line, task.contextUsage ?? null);
          if (ctx) {
            task.contextUsage = ctx;
            task.updatedAt = new Date().toISOString();
            this.db.upsertTask(task);
            this.broadcast({ type: 'task_updated', task });
          }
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

  private async selectCritic(task: TaskRecord, executor: AgentProfile, configuredId: string): Promise<AgentProfile | null> {
    const eligible = this.db.listProfiles().filter((profile) => profile.enabled && profile.id !== executor.id);
    const configured = eligible.find((profile) => profile.id === configuredId);
    // Only the built-in providers have a guaranteed Critic CLI output format.
    const alternatives = eligible.filter((profile) => profile.id !== configuredId && profile.provider !== 'custom');
    const otherProvider = alternatives.filter((profile) => profile.provider !== executor.provider);
    const sameProvider = alternatives.filter((profile) => profile.provider === executor.provider);
    const preferred = configured ? [configured] : [];
    const candidates = configured?.provider === executor.provider
      ? [...otherProvider, ...preferred, ...sameProvider]
      : [...preferred, ...otherProvider, ...sameProvider];

    for (const candidate of candidates) {
      if (this.pool.isInCooldown(candidate)) continue;
      const observed = await this.quota.preCheck(candidate.id).catch(() => null);
      if (this.killedTaskIds.has(task.id)) return null;
      const snapshot = observed && withoutExpiredQuotaWindows(observed, new Date());
      if (snapshot?.status === 'cooldown' || detectRateLimitOnExit(candidate.provider, null, [], snapshot).rateLimited) {
        continue;
      }
      // The configured Critic can run even when its provider cannot report quota.
      if (candidate.id === configuredId || snapshot?.status === 'ok') return candidate;
    }
    return null;
  }

  private async runExecutorAndCriticLoop(
    task: TaskRecord,
    executorProfile: AgentProfile,
    request: ExecutorSelection,
    baseCommit?: string,
  ): Promise<void> {
    let currentPrompt = task.prompt;
    let currentProfile = executorProfile;
    let finalStatus: TaskRecord['status'] = 'completed';
    let lastIssueSig = '';
    const maxLoops = clampHandoffLoops(task.maxHandoffLoops);
    const rateLimitedAccounts = new Set<string>();
    this.activeTaskRecords.set(task.id, task);

    // Live chat message updated in-place as Executor streams text/actions, finalized in finally()
    const conversationId = task.conversationId ?? this.db.defaultConversationId();
    const liveChatMsgId = `chat_task_${task.id}`;
    const liveChatCreatedAt = new Date().toISOString();
    const liveReplyBlocks: string[] = [];
    let liveCmdCount = 0;
    let liveFileCount = 0;
    let lastActivityNote = 'Đang khởi động & phân tích...';
    let lastLiveBroadcastAt = 0;

    const broadcastLiveExecutorChat = (force = false) => {
      const now = Date.now();
      if (!force && now - lastLiveBroadcastAt < 650) return;
      lastLiveBroadcastAt = now;
      const stats: string[] = [];
      if (liveCmdCount > 0) stats.push(`${liveCmdCount} lệnh`);
      if (liveFileCount > 0) stats.push(`${liveFileCount} file đã sửa`);
      const statusSuffix = stats.length > 0 ? ` • ${stats.join(' • ')}` : '';
      const header = `[Đang chạy] **${task.title}** (${currentProfile.id}${statusSuffix})`;
      const bodyParts = [header];
      if (liveReplyBlocks.length > 0) {
        const joined = liveReplyBlocks.join('\n\n');
        bodyParts.push(joined.length > 16000 ? `${joined.slice(0, 16000)}\n…[đang tiếp tục]` : joined);
      }
      if (lastActivityNote) {
        bodyParts.push(`_${lastActivityNote}_`);
      }
      this.streamChatMessage(conversationId, {
        id: liveChatMsgId,
        role: 'lead',
        agentId: currentProfile.id,
        content: bodyParts.join('\n\n'),
        taskId: task.id,
        createdAt: liveChatCreatedAt,
      });
    };

    try {
      for (let loop = 1; loop <= maxLoops;) {
        if (this.killedTaskIds.has(task.id)) {
          finalStatus = 'killed';
          break;
        }

        // Re-check quota BEFORE every loop
        const settings = this.db.getSettings();
        const observed = await this.quota.preCheck(currentProfile.id, { forceRefresh: false });
        const loopSnap = currentProfile.poolGroup === 'codex-pool' || request.executorTarget === 'codex-pool'
          ? withoutExpiredQuotaWindows(observed, new Date()) : observed;
        const hitCeiling =
          (loopSnap.primaryUsedPct !== null && loopSnap.primaryUsedPct >= settings.quotaCeilingPct) ||
          (loopSnap.secondaryUsedPct !== null && loopSnap.secondaryUsedPct >= settings.quotaCeilingPct);
        if (hitCeiling) {
          this.appendLog(
            task,
            'system',
            `Tài khoản ${currentProfile.id} đã chạm trần quota trước vòng ${loop}; dừng vòng tự động.`,
          );
          finalStatus = loop === 1 ? 'failed' : 'completed';
          break;
        }

        const releaseSlot = await this.semaphore.acquire(currentProfile.id, {
          maxGlobal: settings.maxConcurrentTasks ?? 3,
          maxPerAccount: settings.maxConcurrentPerAccount ?? 1,
        });

        let exitCode: number | null;
        let hit429: boolean;
        let rateLimitReset: string | null;
        try {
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

          broadcastLiveExecutorChat(true);

          const execRes = await this.runSingleExecution(task, currentProfile, currentPrompt, (line) => {
            const card = parseStructuredStreamCard(line, new Date().toISOString());
            if (!card) return;
            if ((card.kind === 'text' || card.kind === 'error') && card.body.trim()) {
              const body = card.body.trim();
              if (liveReplyBlocks[liveReplyBlocks.length - 1] !== body) {
                liveReplyBlocks.push(body);
                lastActivityNote = card.kind === 'error' ? 'Gặp lỗi khi thực thi' : 'Đang tiếp tục...';
                broadcastLiveExecutorChat(true);
              }
            } else if (card.kind === 'thinking') {
              lastActivityNote = 'Đang suy nghĩ...';
              broadcastLiveExecutorChat(false);
            } else if (card.kind === 'shell') {
              liveCmdCount += 1;
              lastActivityNote = `Đang chạy: ${card.title.replace(/^Lệnh:\s*/i, '').slice(0, 72)}`;
              broadcastLiveExecutorChat(false);
            } else if (card.kind === 'file_edit') {
              liveFileCount += 1;
              lastActivityNote = `Đã sửa file (${liveFileCount} lượt thay đổi)`;
              broadcastLiveExecutorChat(false);
            }
          });
          exitCode = execRes.exitCode;
          hit429 = execRes.hit429;
          rateLimitReset = execRes.rateLimitReset;
        } finally {
          releaseSlot();
        }

        if (this.killedTaskIds.has(task.id)) {
          finalStatus = 'killed';
          break;
        }

        if (hit429 && (currentProfile.poolGroup === 'codex-pool' || request.executorTarget === 'codex-pool')) {
          if (currentProfile.poolGroup === 'codex-pool') {
            this.pool.handleRateLimit429(currentProfile.id, rateLimitReset);
          } else {
            this.pool.markCooldown(currentProfile.id, rateLimitReset, 'HTTP 429 Rate Limit');
          }
          this.appendLog(task, 'system', `Tài khoản ${currentProfile.id} gặp 429.`);
          if (rateLimitedAccounts.has(currentProfile.id)) {
            finalStatus = 'failed';
            break;
          }
          rateLimitedAccounts.add(currentProfile.id);
          let next = await this.resolveExecutor('codex-pool', request, rateLimitedAccounts);
          if (this.killedTaskIds.has(task.id)) {
            finalStatus = 'killed';
            break;
          }
          const resetMs = getDeferrableReset(next.earliestResetAt);
          if (!next.profile && resetMs !== null) {
            const { waiting } = this.waitForQuotaReset(task, resetMs);
            if (!(await waiting) || this.killedTaskIds.has(task.id)) {
              finalStatus = 'killed';
              break;
            }
            // A reset can make an account that already returned 429 available again.
            next = await this.resolveExecutor('codex-pool', request);
            if (this.killedTaskIds.has(task.id)) {
              finalStatus = 'killed';
              break;
            }
          }
          if (!next.profile) {
            if (next.error) this.appendLog(task, 'system', next.error);
            finalStatus = 'failed';
            break;
          }
          currentProfile = next.profile;
          task.executorAgentId = currentProfile.id;
          const nextME = resolveEffectiveModelAndEffort(
            currentProfile.provider,
            request.model ?? settings.executorModel,
            request.reasoningEffort ?? settings.executorReasoningEffort,
          );
          task.model = nextME.model;
          task.reasoningEffort = nextME.effort ?? 'auto';
          task.quotaBefore = next.snapshot;
          task.quotaLive = next.snapshot;
          task.contextUsage = next.snapshot?.contextUsage ?? null;
          this.appendLog(task, 'system', `Thử lại với ${currentProfile.id} ở vòng ${loop}.`);
          if (next.reason) this.appendLog(task, 'system', next.reason);
          continue;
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
          const trivialLines = settings.criticSkipTrivial && exitCode === 0 && task.worktreePath
            ? trivialDiffLineCount(task.diffText)
            : null;
          const critic = trivialLines === null
            ? await this.selectCritic(task, currentProfile, task.criticAgentId)
            : null;
          if (this.killedTaskIds.has(task.id)) {
            finalStatus = 'killed';
            break;
          }

          let review: CriticReview;
          if (critic) {
            if (critic.id !== task.criticAgentId) {
              this.appendLog(task, 'system', `Chọn Critic ${critic.id} (${critic.provider}) thay cho ${task.criticAgentId} để duyệt diff của ${currentProfile.id}.`);
            }
            task.status = 'reviewing';
            task.updatedAt = new Date().toISOString();
            this.db.upsertTask(task);
            this.broadcast({ type: 'task_updated', task });

            this.logBuffer.flush();
            const taskForCritic: TaskRecord = {
              ...task,
              logs: this.db.getRecentTaskLogs(task.id, 200),
            };
            review = await this.criticEvaluator(critic, taskForCritic, task.diffText);
          } else {
            review = {
              criticAgentId: 'agenthub',
              verdict: trivialLines === null ? 'comment' : 'approve',
              summary: trivialLines === null
                ? 'Bỏ qua Critic: hết quota'
                : `Bỏ qua Critic: thay đổi nhỏ/chỉ tài liệu (${trivialLines} dòng)`,
              issues: [],
              loopNumber: loop,
              reviewedAt: new Date().toISOString(),
            };
          }
          task.criticReviews.push(review);
          this.appendLog(
            task,
            'system',
            `Critic (${review.criticAgentId}) vòng ${loop}/${maxLoops}: [${review.verdict}] ${review.summary}`,
          );

          if (!critic && trivialLines === null) {
            finalStatus = exitCode === 0 ? 'review_needed' : 'failed';
            break;
          }

          if (review.verdict === 'approve' || review.verdict === 'comment') {
            finalStatus = exitCode === 0 ? 'completed' : 'failed';
            break;
          }

          const sig = issueSignature(review.issues);
          if (sig && sig === lastIssueSig) {
            this.appendLog(
              task,
              'system',
              'Critic báo cùng một lỗi 2 vòng liên tiếp — dừng vòng sửa tự động để tránh đốt quota.',
            );
            finalStatus = exitCode === 0 ? 'completed' : 'failed';
            break;
          }
          lastIssueSig = sig;

          if (loop < maxLoops) {
            const cappedDiff =
              task.diffText.length > 16_000
                ? `${task.diffText.slice(0, 16_000)}\n... [diff đã cắt bớt]`
                : task.diffText;
            const formattedIssues = review.issues.map(formatIssueLine).join('\n- ');
            currentPrompt = [
              '## Mục tiêu gốc của task',
              task.prompt,
              '',
              `## Phản hồi Critic (${review.criticAgentId}) vòng ${loop}`,
              review.summary,
              formattedIssues ? `- ${formattedIssues}` : '',
              '',
              '## Git Diff hiện tại',
              cappedDiff || '(Chưa có diff)',
              '',
              'Hãy sửa triệt để các lỗi trên trong khi vẫn giữ đúng mục tiêu gốc.',
            ]
              .filter((s) => s !== '')
              .join('\n');
            loop += 1;
            continue;
          }
          this.appendLog(
            task,
            'system',
            `Đã đạt giới hạn vòng lặp tối đa (${maxLoops}). Dừng tự động để người dùng kiểm tra.`,
          );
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
            task.quotaLive,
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
      // Pull final rollout token_count (last_token_usage / model_context_window) right before finalizing
      try {
        await this.quota.watcher.scanOnce();
        const latestSnap = this.quota.getLatestSnapshots()[task.executorAgentId];
        if (latestSnap?.contextUsage) {
          task.contextUsage = latestSnap.contextUsage;
        }
      } catch {
        // Non-fatal
      }
      task.status = finalStatus;
      task.completedAt = new Date().toISOString();
      task.updatedAt = task.completedAt;
      this.db.upsertTask(task);
      this.broadcast({ type: 'task_updated', task });

      // Post full Executor output + Critic verdict back into the Chat stream
      let finalReplyForLead = '';
      let latestCriticForLead: CriticReview | undefined;
      try {
        const recent = this.db.getRecentTaskLogs(task.id, 300);
        const replyBlocks: string[] = [];
        for (const entry of recent) {
          if (entry.stream === 'stdout') {
            const card = parseStructuredStreamCard(entry.text, entry.timestamp);
            if (card && (card.kind === 'text' || card.kind === 'error') && card.body.trim()) {
              const body = card.body.trim();
              if (replyBlocks[replyBlocks.length - 1] !== body) {
                replyBlocks.push(body);
              }
            }
          }
        }
        let finalReply = replyBlocks.join('\n\n');
        if (!finalReply) {
          finalReply = recent
            .filter((e) => e.stream === 'stdout' && !e.text.trim().startsWith('{'))
            .slice(-30)
            .map((e) => e.text)
            .join('\n')
            .trim();
        }
        if (!finalReply) {
          finalReply = recent
            .filter((e) => e.stream === 'stderr' || e.stream === 'system')
            .slice(-10)
            .map((e) => `[${e.stream}] ${e.text}`)
            .join('\n')
            .trim();
        }
        finalReplyForLead = finalReply;
        const statusLabel: Record<string, string> = {
          completed: 'Hoàn tất',
          review_needed: 'Cần xem lại',
          failed: 'Thất bại',
          killed: 'Đã dừng',
        };
        const latestCritic = task.criticReviews[task.criticReviews.length - 1];
        latestCriticForLead = latestCritic;
        const parts = [`[${statusLabel[finalStatus] ?? finalStatus}] **${task.title}** (${task.executorAgentId})`];
        if (finalReply) {
          parts.push(finalReply.length > 16000 ? `${finalReply.slice(0, 16000)}\n…[đã cắt bớt do vượt 16.000 ký tự]` : finalReply);
        }
        if (latestCritic) {
          const issuesText =
            latestCritic.issues.length > 0
              ? `\nChi tiết Critic:\n${latestCritic.issues
                  .map((it) => (typeof it === 'string' ? `- ${it}` : `- [${it.severity}] ${it.file ? `${it.file}: ` : ''}${it.message}`))
                  .join('\n')}`
              : '';
          parts.push(`Critic (${latestCritic.verdict}): ${latestCritic.summary}${issuesText}`);
        }
        this.postChatMessage({
          id: liveChatMsgId,
          conversationId,
          role: 'lead',
          agentId: task.executorAgentId,
          content: parts.join('\n\n'),
          taskId: task.id,
          createdAt: liveChatCreatedAt,
        });
      } catch {
        // Non-fatal if chat summary fails
      }

      this.activeTaskRecords.delete(task.id);
      this.killedTaskIds.delete(task.id);

      this.finishLeadTracking(task, finalReplyForLead, latestCriticForLead);
    }
  }

  private finishLeadTracking(task: TaskRecord, reply: string, review?: CriticReview): void {
    const conversationId = this.leadTrackedTasks.get(task.id);
    this.leadTrackedTasks.delete(task.id);
    if (conversationId && task.status !== 'killed' && this.db.getConversation(conversationId)) {
      this.pendingLeadReports.push({
        conversationId,
        taskId: task.id,
        title: task.title,
        executorAgentId: task.executorAgentId,
        status: task.status,
        branchName: task.branchName ?? null,
        criticVerdict: review?.verdict ?? null,
        criticSummary: review?.summary ?? null,
        replyExcerpt: reply.slice(0, 1400),
      });
    }
    this.maybeScheduleLeadFollowup();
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
    this.postChatMessage({
      id: `chat_${crypto.randomBytes(6).toString('hex')}`,
      role: 'system',
      agentId: null,
      content: `${decision === 'approved' ? 'Đã phê duyệt' : 'Đã từ chối'} yêu cầu: "${updated.title}" (bởi ${resolvedBy}).`,
      taskId: updated.taskId,
      approvalId: updated.id,
      createdAt: resolvedAt,
      conversationId: updated.conversationId,
    });

    if ((approval.kind === 'dispatch_task' || approval.kind === 'non_git_workspace') && approval.taskId) {
      const task = this.db.getTask(approval.taskId);
      if (task) {
        if (decision === 'rejected') {
          this.leadTrackedTasks.delete(task.id);
          this.maybeScheduleLeadFollowup();
          task.status = 'rejected';
          task.completedAt = new Date().toISOString();
          task.updatedAt = task.completedAt;
          this.appendLog(task, 'system', 'Người dùng đã từ chối yêu cầu giao việc.');
          this.db.upsertTask(task);
          this.broadcast({ type: 'task_updated', task });
          return { approval: updated, task };
        }

        let result: DispatchTaskResult;
        try {
          result = await this.executeApprovedOrAutonomousTask({
            taskId: task.id,
            title: task.title,
            prompt: task.prompt,
            repoPath: task.repoPath,
            leadAgentId: task.leadAgentId,
            executorTarget: task.executorAgentId,
            criticAgentId: task.criticAgentId,
            model: task.model ?? undefined,
            reasoningEffort: task.reasoningEffort ?? undefined,
            modelReason: task.modelReason ?? undefined,
            autonomyMode: approval.kind === 'non_git_workspace' ? task.autonomyMode : 'supervised',
            baseStrategy: task.baseStrategy ?? 'head',
            dirtyRepoWarning: task.dirtyRepoWarning ?? undefined,
            allowNonGit:
              approval.kind === 'non_git_workspace' || Boolean(approval.payload.allowNonGit),
            urgency: task.urgency ?? 'normal',
          });
        } catch (err) {
          result = {
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        }

        if (result.status !== 'dispatched') {
          this.leadTrackedTasks.delete(task.id);
          this.maybeScheduleLeadFollowup();
          const failedAt = new Date().toISOString();
          task.status = 'failed';
          task.completedAt = failedAt;
          task.updatedAt = failedAt;
          this.appendLog(task, 'stderr', `Không thể khởi chạy sau khi phê duyệt: ${result.message}`);
          this.logBuffer.flush();
          this.db.upsertTask(task);
          this.broadcast({ type: 'task_updated', task });
          this.postChatMessage({
            id: `chat_${crypto.randomBytes(6).toString('hex')}`,
            role: 'lead',
            agentId: task.executorAgentId,
            content: `[Thất bại khởi chạy] **${task.title}** (${task.executorAgentId})\n\n${result.message}`,
            taskId: task.id,
            createdAt: failedAt,
            conversationId: task.conversationId,
          });
          return { approval: updated, task };
        }
        return { approval: updated, task: result.task ?? task };
      }
    }

    if (approval.kind === 'apply_result' && decision === 'approved' && approval.taskId) {
      const mode = (approval.payload.mode as ApplyResultMode | undefined) ?? 'merge';
      const targetBranch =
        typeof approval.payload.targetBranch === 'string'
          ? approval.payload.targetBranch
          : undefined;
      await this.applyTaskResult(approval.taskId, mode, targetBranch);
      return { approval: updated, task: this.db.getTask(approval.taskId) ?? undefined };
    }

    return { approval: updated };
  }

  getTaskStatus(taskId: string): TaskRecord | null {
    return this.db.getTask(taskId);
  }

  isTaskExecuting(taskId: string): boolean {
    return this.activeTasks.has(taskId);
  }

  async readTaskDiff(taskId: string): Promise<string> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.worktreePath) {
      const diff = await this.worktrees.getDiff(task.worktreePath, task.baseCommit ?? undefined, task);
      const latest = this.db.getTask(taskId);
      if (latest && latest.updatedAt === task.updatedAt && latest.diffText !== diff && fs.existsSync(task.worktreePath)) {
        this.db.upsertTask({ ...latest, diffText: diff });
      }
      return diff;
    }
    return task.diffText;
  }

  async readTaskDiffStat(taskId: string): Promise<DiffFileSummary[]> {
    return (await this.readTaskDiffFiles(taskId)).files;
  }

  async readTaskDiffFiles(taskId: string) {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.worktreePath) return { files: [], worktreeCleaned: false, message: undefined };
    return this.worktrees.getDiffFiles(task.worktreePath, task.baseCommit ?? undefined, task);
  }

  async readTaskFileDiff(taskId: string, filePath: string): Promise<{
    path: string;
    diff: string;
    tooLarge: boolean;
  }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.worktreePath) return { path: filePath, diff: '', tooLarge: false };
    return this.worktrees.getFileDiff(task.worktreePath, filePath, task.baseCommit ?? undefined, task);
  }

  async requestApplyResult(
    taskId: string,
    mode: ApplyResultMode = 'merge',
    targetBranch?: string,
    conversationId?: string,
  ): Promise<ApprovalRequest> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.branchName || !task.worktreePath) {
      throw new Error(`Task ${taskId} không có git worktree/branch để áp dụng.`);
    }
    return this.worktrees.withWorktreeUse(taskId, async () => {
      const { files, message } = await this.readTaskDiffFiles(taskId);
      if (message) throw new Error(message);
      return this.requestApproval({
        title: `Áp dụng kết quả (${mode}): ${task.title}`,
        summary: `Áp dụng nhánh ${task.branchName} (${files.length} file thay đổi) vào ${targetBranch || 'nhánh mặc định'} bằng ${mode}.`,
        taskId,
        conversationId,
        targetAgentId: task.executorAgentId,
        kind: 'apply_result',
        payload: {
          kind: 'apply_result',
          taskId,
          mode,
          targetBranch: targetBranch || undefined,
          branchName: task.branchName,
          repoPath: task.repoPath,
          diffStat: files,
        },
      });
    });
  }

  async applyTaskResult(
    taskId: string,
    mode: ApplyResultMode = 'merge',
    targetBranch?: string,
  ) {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.branchName) throw new Error(`Task ${taskId} không có nhánh git.`);
    const res = await this.worktrees.applyWorktreeResult({
      repoPath: task.repoPath,
      taskId: task.id,
      branchName: task.branchName,
      baseCommit: task.baseCommit ?? 'HEAD',
      mode,
      targetBranch,
    });
    this.appendLog(task, 'system', res.message);
    this.logBuffer.flush();
    return res;
  }

  async previewBatchApply(taskIds: string[]): Promise<BatchApplyPreview> {
    const tasksPreview: BatchApplyTaskPreview[] = [];
    const fileToTasks = new Map<string, Set<string>>();

    for (const id of taskIds) {
      const task = this.db.getTask(id);
      if (!task || !task.branchName) continue;
      let files: DiffFileSummary[] = [];
      try {
        if (task.worktreePath) {
          files = await this.worktrees.getDiffStat(task.worktreePath, task.baseCommit ?? undefined, task);
        }
        if (files.length === 0) {
          files = await this.worktrees.getBranchDiffStat(
            task.repoPath,
            task.branchName,
            task.baseCommit ?? undefined,
          );
        }
      } catch {
        files = [];
      }
      tasksPreview.push({
        taskId: task.id,
        title: task.title,
        executorAgentId: task.executorAgentId,
        branchName: task.branchName,
        files,
      });
      for (const f of files) {
        const set = fileToTasks.get(f.path) ?? new Set<string>();
        set.add(task.id);
        fileToTasks.set(f.path, set);
      }
    }

    const overlaps: Array<{ path: string; taskIds: string[] }> = [];
    for (const [filePath, ids] of fileToTasks.entries()) {
      if (ids.size >= 2) {
        overlaps.push({ path: filePath, taskIds: [...ids] });
      }
    }
    return { tasks: tasksPreview, overlaps };
  }

  async executeBatchApply(
    taskIds: string[],
    mode: 'merge' | 'cherry-pick' = 'merge',
    targetBranch?: string,
  ): Promise<{ ok: boolean; results: BatchApplyItemResult[] }> {
    const results: BatchApplyItemResult[] = [];
    let halted = false;

    for (const id of taskIds) {
      const task = this.db.getTask(id);
      if (!task || !task.branchName) {
        results.push({
          taskId: id,
          branchName: task?.branchName ?? '',
          ok: false,
          message: 'Task không tồn tại hoặc không có nhánh git.',
          skipped: true,
        });
        continue;
      }
      if (halted) {
        results.push({
          taskId: task.id,
          branchName: task.branchName,
          ok: false,
          message: 'Tạm dừng vì nhánh trước bị xung đột (conflict).',
          skipped: true,
        });
        continue;
      }
      try {
        const res = await this.applyTaskResult(task.id, mode, targetBranch);
        results.push({
          taskId: task.id,
          branchName: task.branchName,
          ok: res.ok,
          message: res.message,
          conflicts: res.conflicts,
        });
        if (!res.ok) halted = true;
      } catch (err: unknown) {
        halted = true;
        results.push({
          taskId: task.id,
          branchName: task.branchName,
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const summaryLines = results.map(
      (r) =>
        `- \`${r.branchName || r.taskId}\`: ${r.ok ? '✅ Thành công' : r.skipped ? '⏭️ Bỏ qua' : '⚠️ Conflict/Lỗi'} — ${r.message}${r.conflicts?.length ? ` (file xung đột: ${r.conflicts.join(', ')})` : ''}`,
    );
    this.postChatMessage({
      id: `chat_${crypto.randomBytes(6).toString('hex')}`,
      role: 'lead',
      agentId: 'agenthub',
      content: `**[Gộp nhiều nhánh (${mode})]**\n${summaryLines.join('\n')}`,
      createdAt: new Date().toISOString(),
    });

    return { ok: results.every((r) => r.ok), results };
  }

  private resolveMemoryRepoKey(repoId?: string | null): string {
    const settings = this.db.getSettings();
    const id = repoId?.trim() || settings.activeRepoId || settings.repos[0]?.id || 'default';
    return `project_memory:${id}`;
  }

  getProjectMemory(repoId?: string | null): ProjectMemoryRecord {
    const settings = this.db.getSettings();
    const effectiveRepoId = repoId?.trim() || settings.activeRepoId || settings.repos[0]?.id || 'default';
    const stored = this.db.getKv<ProjectMemoryRecord>(`project_memory:${effectiveRepoId}`);
    if (stored) return stored;
    return { repoId: effectiveRepoId, content: '', updatedAt: new Date().toISOString() };
  }

  private getProjectMemoryForPath(repoPath: string): ProjectMemoryRecord | null {
    const settings = this.db.getSettings();
    const normalized = repoPath.replace(/\\/g, '/').toLowerCase();
    const matched = settings.repos.find(
      (r) => r.path.replace(/\\/g, '/').toLowerCase() === normalized,
    );
    const rec = this.getProjectMemory(matched?.id ?? settings.activeRepoId);
    return rec.content.trim() ? rec : null;
  }

  saveProjectMemory(content: string, repoId?: string | null): ProjectMemoryRecord {
    const settings = this.db.getSettings();
    const effectiveRepoId = repoId?.trim() || settings.activeRepoId || settings.repos[0]?.id || 'default';
    const record: ProjectMemoryRecord = {
      repoId: effectiveRepoId,
      content: content.trim().slice(0, 12_000),
      updatedAt: new Date().toISOString(),
    };
    this.db.setKv(this.resolveMemoryRepoKey(effectiveRepoId), record);
    return record;
  }

  private async enqueueChatTurn<T>(conversationId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chatTurns.get(conversationId);
    const { signal } = this.chatQueue;
    const current = (previous ?? Promise.resolve()).catch(() => {}).then(() => {
      if (signal.aborted) throw new Error('Đã hủy lượt chat đang chờ.');
      if (!this.db.getConversation(conversationId)) throw new Error('Không tìm thấy cuộc trò chuyện.');
      return run();
    });
    this.chatTurns.set(conversationId, current);
    try {
      return await current;
    } finally {
      if (this.chatTurns.get(conversationId) === current) this.chatTurns.delete(conversationId);
      this.maybeScheduleLeadFollowup();
    }
  }

  compactLeadSession(conversationId = this.db.defaultConversationId()): Promise<{ summary: string; message: ChatMessage }> {
    return this.enqueueChatTurn(conversationId, () => this.compactConversation(conversationId));
  }

  private conversationMcpUrl(conversationId: string, leadTaskId?: string): string {
    const url = new URL(this.getMcpUrl());
    url.searchParams.set('conversationId', conversationId);
    if (leadTaskId) url.searchParams.set('leadTaskId', leadTaskId);
    return url.href;
  }

  private recentChatContext(conversationId: string, charsPerMessage: number, excludeMessageId?: string): string {
    return this.db.listChatMessages(20, undefined, conversationId)
      .filter((message) => message.id !== excludeMessageId)
      .slice(-10)
      .map((m) => `- [${m.role === 'user' ? 'Người dùng' : m.agentId ?? 'Lead'}] ${m.content.replace(/\s+/g, ' ').slice(0, charsPerMessage)}`)
      .join('\n');
  }

  private async compactConversation(conversationId: string): Promise<{ summary: string; message: ChatMessage }> {
    const settings = this.db.getSettings();
    const leadProfile = this.db.getProfile(settings.leadAgentId);
    const repoKey = settings.activeRepoId || settings.repos[0]?.id || 'default';
    const existingSessionId = this.db.getLeadSession(settings.leadAgentId, conversationId);
    const cwd =
      settings.repos.find((r) => r.id === settings.activeRepoId)?.path ??
      settings.repos[0]?.path ??
      settings.allowedWorkspaceRoots[0] ??
      process.cwd();

    let summary = '';
    if (leadProfile && leadProfile.enabled && existingSessionId) {
      const compactPrompt =
        'Hãy tóm tắt NGẮN GỌN toàn bộ tiến độ phiên hội thoại này bằng tiếng Việt thành 4 mục gạch đầu dòng để nạp sang phiên mới sạch ngữ cảnh: (1) Mục tiêu chính, (2) Việc đã hoàn tất & nhánh/file đã sửa, (3) Quyết định kỹ thuật đã chốt, (4) Việc còn dở/bước kế tiếp. Không gọi tool hay sửa file.';
      try {
        const res = await runLeadChatViaCli({
          leadProfile,
          userMessage: compactPrompt,
          sessionId: existingSessionId,
          mcpUrl: this.conversationMcpUrl(conversationId),
          agentToken: this.agentToken,
          cwd,
          runner: this.runner,
          adminMode: false,
          alwaysOnSkills: [],
          model: settings.leadModel ?? 'auto',
          reasoningEffort: 'low',
        });
        if (!res.rateLimit) summary = res.reply.trim();
      } catch {
        summary = '';
      }
    }

    if (!summary) {
      summary = this.recentChatContext(conversationId, 180);
    }

    if (this.db.getConversation(conversationId)) {
      this.db.transaction(() => {
        this.db.setKv(`lead_compacted_summary:${repoKey}:${conversationId}`, summary.slice(0, 6000));
        this.db.resetLeadSessions(settings.leadAgentId, conversationId);
      });
    }

    const msg = this.postChatMessage({
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      conversationId,
      role: 'lead',
      agentId: 'agenthub',
      content: `**Đã nén ngữ cảnh (\`/compact\`) cho Lead \`${settings.leadAgentId}\`!**\nPhiên cũ đã được làm mới về ngữ cảnh sạch và tự động nạp bản tóm tắt sau cho lượt tiếp theo:\n\n${summary || '(Không có nội dung trước đó)'}`,
      createdAt: new Date().toISOString(),
    });
    return { summary, message: msg };
  }

  sendFollowup(
    taskId: string,
    input: string,
  ): { sent: boolean; message: string; approval?: ApprovalRequest } {
    const settings = this.db.getSettings();
    const task = this.db.getTask(taskId);
    if (!task) return { sent: false, message: `Không tìm thấy task ${taskId}.` };

    if (settings.autonomyMode === 'advisory') {
      const approval = this.requestApproval({
        title: `Duyệt gửi lệnh bổ sung cho ${task.title}`,
        summary: `[Advisory] Cần duyệt trước khi gửi chỉ thị vào tiến trình ${taskId}: "${input.slice(0, 120)}"`,
        taskId,
        targetAgentId: task.executorAgentId,
        payload: { kind: 'send_followup', taskId, input },
      });
      return {
        sent: false,
        approval,
        message: 'Chế độ Chỉ Tư vấn (advisory): đã tạo yêu cầu phê duyệt (cần duyệt), không gửi trực tiếp.',
      };
    }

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
    if (targetCriticId === task.executorAgentId) {
      throw new Error('Tài khoản Executor không thể tự làm Critic cho task này.');
    }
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
    kind?: ApprovalRequest['kind'];
    payload?: Record<string, unknown>;
    conversationId?: string;
  }): ApprovalRequest {
    const settings = this.db.getSettings();
    const approval: ApprovalRequest = {
      conversationId: params.conversationId ??
        (params.taskId ? this.db.getTask(params.taskId)?.conversationId : undefined) ??
        this.db.defaultConversationId(),
      id: `apr_${crypto.randomBytes(6).toString('hex')}`,
      taskId: params.taskId ?? null,
      kind: params.kind ?? 'custom',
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
    this.emitApprovalWithChat(approval);
    return approval;
  }

  async killTask(taskId: string): Promise<{ killed: boolean; pid: number | null }> {
    this.killedTaskIds.add(taskId);
    this.leadTrackedTasks.delete(taskId);
    this.deferredQuotaCancels.get(taskId)?.();
    const execution = this.activeTasks.get(taskId);
    const task = this.db.getTask(taskId);

    if (!execution) {
      if (
        task &&
        (task.status === 'pending_approval' ||
          task.status === 'queued' ||
          task.status === 'running' ||
          task.status === 'fixing' ||
          task.status === 'reviewing')
      ) {
        let killedPid: number | null = null;
        if (task.process?.pid) {
          try {
            await terminateProcessTree(task.process.pid);
            killedPid = task.process.pid;
          } catch {
            // Process may already be gone
          }
        }
        // Reject any pending approval tied to this task
        const now = new Date().toISOString();
        for (const apr of this.db.listApprovals('pending')) {
          if (apr.taskId === taskId) {
            const rejected: ApprovalRequest = {
              ...apr,
              status: 'rejected',
              resolvedAt: now,
              resolvedBy: 'stop-task',
              resolvedScope: 'admin',
            };
            this.db.upsertApproval(rejected);
            this.broadcast({ type: 'approval_resolved', approval: rejected });
          }
        }
        task.status = 'killed';
        task.completedAt = now;
        task.updatedAt = now;
        this.appendLog(task, 'system', 'Đã dừng/hủy tác vụ theo yêu cầu người dùng.');
        this.logBuffer.flush();
        this.db.upsertTask(task);
        this.broadcast({ type: 'task_updated', task });
        this.killedTaskIds.delete(taskId);
        return { killed: true, pid: killedPid };
      }
      this.logBuffer.flush();
      this.killedTaskIds.delete(taskId);
      return { killed: false, pid: null };
    }

    const pid = await this.runner.killTask(taskId);
    // Do not hang indefinitely if the task is still waiting on a semaphore slot
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        execution,
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, 6000);
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }

    // Ensure DB + UI immediately reflect 'killed' even if task was queued on semaphore
    const afterTask = this.db.getTask(taskId);
    if (afterTask && afterTask.status !== 'killed' && afterTask.status !== 'completed') {
      const now = new Date().toISOString();
      afterTask.status = 'killed';
      afterTask.completedAt = now;
      afterTask.updatedAt = now;
      this.appendLog(afterTask, 'system', 'Đã dừng tác vụ theo yêu cầu người dùng.');
      this.db.upsertTask(afterTask);
      this.broadcast({ type: 'task_updated', task: afterTask });
    }
    this.logBuffer.flush();
    return { killed: true, pid };
  }

  async triggerKillSwitch(): Promise<{
    killedTaskIds: string[];
    killedPids: number[];
    failedTaskIds: string[];
  }> {
    this.cancelScheduledLeadFollowup();
    this.pendingLeadReports = [];
    this.leadTrackedTasks.clear();
    this.consecutiveAutoWakeups.clear();
    this.chatQueue.abort();
    this.chatQueue = new AbortController();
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

  publishAgentFileToChat(params: {
    filePath: string;
    caption?: string;
    agentId?: string;
    taskId?: string | null;
    fileName?: string;
    conversationId?: string;
  }): { message: ChatMessage; attachment: ChatAttachment } {
    const settings = this.db.getSettings();
    const resolved = path.resolve(params.filePath);
    const baseLower = path.basename(resolved).toLowerCase();
    if (baseLower === 'local.token' || baseLower === 'agenthub.sqlite' || baseLower.endsWith('.sqlite-wal')) {
      throw new Error('Không được phép chia sẻ tệp nhạy cảm nội bộ của AgentHub.');
    }
    if (!settings.agentAdminMode) {
      const allowedRoots = [
        ...settings.allowedWorkspaceRoots,
        resolveWorktreesBaseDir(),
        this.mediaStore.getMediaDir(),
      ].filter(Boolean);
      validateWorkspaceRepoPath(path.dirname(resolved), allowedRoots);
    }

    const { attachment } = this.mediaStore.importFromLocalFile(resolved, params.fileName);
    const content = params.caption?.trim() || `Đã gửi tệp đính kèm: **${attachment.name}**`;
    const msg = this.postChatMessage({
      id: `chat_${crypto.randomBytes(6).toString('hex')}`,
      role: 'lead',
      agentId: params.agentId?.trim() || settings.leadAgentId,
      content,
      attachments: [attachment],
      taskId: params.taskId ?? null,
      conversationId: params.conversationId ??
        (params.taskId ? this.db.getTask(params.taskId)?.conversationId : undefined),
      createdAt: new Date().toISOString(),
    });
    return { message: msg, attachment };
  }

  private hasActiveExecutorTask(conversationId: string): boolean {
    for (const [id, task] of this.activeTaskRecords) {
      if (!id.startsWith('lead_chat_') && task.conversationId === conversationId) return true;
    }
    // Also wait for any Lead-tracked task still setting up its worktree before entering activeTaskRecords
    for (const [id, trackedConversationId] of this.leadTrackedTasks) {
      if (trackedConversationId !== conversationId) continue;
      const t = this.db.getTask(id);
      if (!t || t.status === 'running' || t.status === 'queued' || t.status === 'fixing' || t.status === 'reviewing') {
        return true;
      }
    }
    return false;
  }

  private hasActiveLeadTask(conversationId: string): boolean {
    for (const [id, task] of this.activeTaskRecords) {
      if (id.startsWith('lead_chat_') && task.conversationId === conversationId) return true;
    }
    return false;
  }

  private cancelScheduledLeadFollowup(): void {
    if (this.leadWakeTimer) {
      clearTimeout(this.leadWakeTimer);
      this.leadWakeTimer = null;
    }
  }

  private formatCompletedBatchPrompt(batch: CompletedExecutorReport[]): string {
    const items = batch.map((r, idx) => {
      const lines = [
        `${idx + 1}. [${r.status}] **${r.title}** (taskId: \`${r.taskId}\`, Executor: \`${r.executorAgentId}\`${r.branchName ? `, nhánh: \`${r.branchName}\`` : ''})`,
      ];
      if (r.criticVerdict) {
        lines.push(`   - Critic (${r.criticVerdict}): ${r.criticSummary ?? ''}`);
      }
      if (r.replyExcerpt.trim()) {
        lines.push(`   - Tóm tắt Executor:\n${r.replyExcerpt.trim()}`);
      }
      return lines.join('\n');
    });
    return [
      `[Tự động từ AgentHub] Toàn bộ ${batch.length} tác vụ Executor đã chạy xong:`,
      '',
      ...items,
      '',
      'Hãy tự kiểm tra kết quả ngay bây giờ:',
      '1. Nếu cần xác minh thay đổi/diff hoặc lỗi, dùng `read_task_diff` / `get_task_status` hoặc kiểm tra nhánh/worktree liên quan.',
      '2. Nếu theo lộ trình/yêu cầu gốc còn bước hoàn tất (gộp nhánh qua `apply_task_result`, chạy đợt `dispatch_task` tiếp theo, hoặc giao sửa lại task lỗi), hãy chủ động thực hiện luôn.',
      '3. Nếu mọi hạng mục đã hoàn tất trọn vẹn, viết báo cáo tổng kết ngắn gọn, rõ ràng bằng tiếng Việt cho người dùng (kết quả đạt được, kiểm chứng, trạng thái nhánh/repo và bước cần duyệt nếu có) rồi kết thúc lượt.',
    ].join('\n');
  }

  private maybeScheduleLeadFollowup(): void {
    const isIdle = (id: string) => !this.chatTurns.has(id) && !this.hasActiveExecutorTask(id);
    if (this.leadWakeTimer || !this.pendingLeadReports.some((report) => isIdle(report.conversationId))) return;
    const delayMs = process.env.VITEST ? 40 : 1200;
    this.leadWakeTimer = setTimeout(() => {
      this.leadWakeTimer = null;
      const batches = new Map<string, CompletedExecutorReport[]>();
      this.pendingLeadReports = this.pendingLeadReports.filter((report) => {
        if (!isIdle(report.conversationId)) return true;
        const batch = batches.get(report.conversationId);
        if (batch) batch.push(report);
        else batches.set(report.conversationId, [report]);
        return false;
      });
      for (const [conversationId, batch] of batches) {
        const count = this.consecutiveAutoWakeups.get(conversationId) ?? 0;
        if (count >= this.maxConsecutiveAutoWakeups || !this.db.getConversation(conversationId)) continue;
        this.consecutiveAutoWakeups.set(conversationId, count + 1);
        void this.enqueueChatTurn(conversationId, () => this.runLeadAutoFollowup(conversationId, batch)).catch(() => {
          // Non-fatal; errors are logged inside runLeadTurn
        });
      }
    }, delayMs);
    this.leadWakeTimer.unref?.();
  }

  private async runLeadAutoFollowup(conversationId: string, batch: CompletedExecutorReport[]): Promise<void> {
    const settings = this.db.getSettings();
    const leadProfile = this.db.getProfile(settings.leadAgentId);
    if (!leadProfile || !leadProfile.enabled) return;

    const prompt = this.formatCompletedBatchPrompt(batch);
    const titleSuffix =
      batch.length === 1
        ? `Kiểm tra & báo cáo: ${batch[0].title}`.slice(0, 60)
        : `Kiểm tra & tổng kết ${batch.length} tác vụ đã xong`;
    const { leadMsgId, leadMsgCreatedAt, leadTaskId, leadAgentId, replyContent } = await this.runLeadTurn({
      conversationId,
      leadProfile,
      prompt,
      taskTitle: `Lead: ${titleSuffix}`,
      imagePaths: [],
    });

    this.postChatMessage({
      conversationId,
      id: leadMsgId,
      role: 'lead',
      agentId: leadAgentId,
      content: replyContent,
      taskId: leadTaskId,
      approvalId: null,
      createdAt: leadMsgCreatedAt,
    });
  }

  private async runLeadTurn(params: {
    conversationId: string;
    leadProfile: AgentProfile;
    prompt: string;
    taskTitle: string;
    imagePaths: string[];
    userMsgId?: string;
    onQuestion?: (message: ChatMessage) => void;
  }): Promise<{
    leadMsgId: string;
    leadMsgCreatedAt: string;
    leadTaskId: string;
    leadAgentId: string;
    replyContent: string;
  }> {
    const { conversationId, leadProfile: preferredProfile, prompt, taskTitle, imagePaths } = params;
    const settings = this.db.getSettings();
    const repoKey = settings.activeRepoId || settings.repos[0]?.id || 'default';
    const activeProjectMemory = this.getProjectMemory(repoKey).content;
    const compactedKey = `lead_compacted_summary:${repoKey}:${conversationId}`;
    const compactedSummary = this.db.getKv<string>(compactedKey);
    const cwd =
      settings.repos.find((r) => r.id === settings.activeRepoId)?.path ??
      settings.repos[0]?.path ??
      settings.allowedWorkspaceRoots[0] ??
      process.cwd();

    const nowIso = new Date().toISOString();
    const leadMsgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    let leadMsgCreatedAt = nowIso;
    let leadProfile = preferredProfile;
    const leadME = resolveEffectiveModelAndEffort(
      leadProfile.provider,
      settings.leadModel ?? 'auto',
      settings.leadReasoningEffort ?? 'auto',
    );
    const leadTask: TaskRecord = {
      conversationId,
      id: `lead_chat_${crypto.randomBytes(6).toString('hex')}`,
      title: taskTitle,
      prompt,
      repoPath: cwd,
      worktreePath: null,
      branchName: null,
      leadAgentId: leadProfile.id,
      executorAgentId: leadProfile.id,
      criticAgentId: null,
      model: leadME.model,
      reasoningEffort: leadME.effort ?? 'auto',
      status: 'running',
      autonomyMode: settings.autonomyMode,
      handoffLoop: 0,
      maxHandoffLoops: 0,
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
    this.activeTaskRecords.set(leadTask.id, leadTask);
    if (params.onQuestion) this.leadQuestionListeners.set(leadTask.id, params.onQuestion);
    this.db.upsertTask(leadTask);
    this.broadcast({ type: 'task_updated', task: leadTask });

    let leadReply = '';
    let leadSessionId: string | null = null;
    let usedCompactedSummary = false;
    let failed = false;
    let latestStreamText = '';
    let lastStreamAt = Number.NEGATIVE_INFINITY;
    let streamTimer: ReturnType<typeof setTimeout> | undefined;
    const broadcastLeadStream = () => {
      streamTimer = undefined;
      lastStreamAt = Date.now();
      this.streamChatMessage(conversationId, {
        id: leadMsgId,
        role: 'lead',
        agentId: leadProfile.id,
        content: latestStreamText,
        taskId: leadTask.id,
        createdAt: leadMsgCreatedAt,
      });
    };

    const execution = (async () => {
      try {
        const alternatives = this.db.listProfiles()
          .filter((p) => p.enabled && p.id !== preferredProfile.id && p.provider !== 'custom')
          .sort((a, b) => Number(a.provider === preferredProfile.provider) - Number(b.provider === preferredProfile.provider));
        let quotaReason: string | null = null;
        for (const candidate of [preferredProfile, ...alternatives]) {
          if (this.killedTaskIds.has(leadTask.id)) break;
          const observed = await this.quota.preCheck(candidate.id).catch(() => null);
          if (this.killedTaskIds.has(leadTask.id)) break;
          const now = new Date();
          const snapshot = observed && withoutExpiredQuotaWindows(observed, now);
          if (this.pool.isInCooldown(candidate, now) || snapshot?.status === 'cooldown' ||
              detectRateLimitOnExit(candidate.provider, null, [], snapshot).rateLimited) {
            quotaReason ??= `${candidate.id} đã cạn quota hoặc đang giới hạn lượt gọi`;
            continue;
          }

          const isFallback = candidate.id !== preferredProfile.id;
          if (isFallback && (!snapshot || snapshot.status === 'error')) continue;
          const existingSessionId = isFallback ? null : this.db.getLeadSession(candidate.id, conversationId);
          const pendingCompactedSummary = existingSessionId ? null : compactedSummary;
          let turnPrompt = prompt;
          if (isFallback) {
            const recent = this.recentChatContext(conversationId, 550, params.userMsgId);
            turnPrompt = [
              'Bạn đang tiếp tục cuộc trò chuyện của Lead sau khi đổi tài khoản.',
              recent && `[Tin nhắn gần đây]\n${recent}`,
              `[Yêu cầu cho lượt này]\n${prompt}`,
            ].filter(Boolean).join('\n\n');
            const switchMessage = `Lead tạm chuyển sang ${candidate.id} vì ${quotaReason}`;
            this.postChatMessage({
              id: `msg_${crypto.randomBytes(6).toString('hex')}`,
              conversationId,
              role: 'system',
              agentId: 'agenthub',
              content: switchMessage,
              createdAt: now.toISOString(),
            });
            leadMsgCreatedAt = new Date(now.getTime() + 1).toISOString();
            delete leadTask.process;
            leadTask.contextUsage = null;
            leadTask.leadAgentId = candidate.id;
            leadTask.executorAgentId = candidate.id;
            const fallbackME = resolveEffectiveModelAndEffort(candidate.provider, settings.leadModel, settings.leadReasoningEffort);
            leadTask.model = fallbackME.model;
            leadTask.reasoningEffort = fallbackME.effort ?? 'auto';
            leadTask.updatedAt = now.toISOString();
            this.appendLog(leadTask, 'system', switchMessage);
            this.db.upsertTask(leadTask);
            this.broadcast({ type: 'task_updated', task: leadTask });
          }
          leadProfile = candidate;
          const res = await runLeadChatViaCli({
            leadProfile,
            userMessage: turnPrompt,
            sessionId: existingSessionId,
            mcpUrl: this.conversationMcpUrl(conversationId, params.onQuestion ? leadTask.id : undefined),
            agentToken: this.agentToken,
            cwd,
            runner: this.runner,
            adminMode: Boolean(settings.agentAdminMode),
            alwaysOnSkills: settings.alwaysOnSkills ?? DEFAULT_ALWAYS_ON_SKILLS,
            projectMemory: activeProjectMemory || null,
            compactedSummary: pendingCompactedSummary || null,
            model: settings.leadModel ?? 'auto',
            reasoningEffort: settings.leadReasoningEffort ?? 'auto',
            imagePaths,
            runId: leadTask.id,
            onSpawn: (info) => {
              leadTask.process = info;
              leadTask.updatedAt = new Date().toISOString();
              this.db.upsertTask(leadTask);
              this.broadcast({ type: 'task_updated', task: leadTask });
            },
            onStdoutLine: (line) => {
              this.appendLog(leadTask, 'stdout', line);
              const ctx = parseContextUsageLine(line, leadTask.contextUsage ?? null);
              if (ctx) {
                leadTask.contextUsage = ctx;
                leadTask.updatedAt = new Date().toISOString();
                this.db.upsertTask(leadTask);
                this.broadcast({ type: 'task_updated', task: leadTask });
              }
            },
            onStderrLine: (line) => {
              this.appendLog(leadTask, 'stderr', line);
            },
            onQuotaLine: (line) => this.quota.ingestLiveLine(candidate.id, line),
            onStreamChunk: (accumulatedText) => {
              latestStreamText = accumulatedText;
              if (streamTimer !== undefined) return;
              const delay = 100 - (Date.now() - lastStreamAt);
              if (delay > 0) streamTimer = setTimeout(broadcastLeadStream, delay);
              else broadcastLeadStream();
            },
          });
          leadReply = res.reply;
          if (res.rateLimit) {
            if (this.killedTaskIds.has(leadTask.id)) break;
            clearTimeout(streamTimer);
            streamTimer = undefined;
            latestStreamText = '';
            lastStreamAt = Number.NEGATIVE_INFINITY;
            quotaReason = `${candidate.id} gặp giới hạn lượt gọi (429)`;
            if (candidate.poolGroup === 'codex-pool') {
              this.pool.handleRateLimit429(candidate.id, res.rateLimit.resetsAt);
            } else {
              this.pool.markCooldown(candidate.id, res.rateLimit.resetsAt, quotaReason);
            }
            continue;
          }
          leadSessionId = res.sessionId;
          usedCompactedSummary = Boolean(pendingCompactedSummary);
          quotaReason = null;
          break;
        }
        failed = quotaReason !== null;
        if (quotaReason && !this.killedTaskIds.has(leadTask.id)) {
          leadReply = `${quotaReason}. Hiện không có Lead thay thế khả dụng.`;
        }
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        // The caller broadcasts the persisted final reply with the same message ID.
        clearTimeout(streamTimer);
        const wasKilled = this.killedTaskIds.has(leadTask.id);
        const wasSteered = this.steeredLeadTaskIds.delete(leadTask.id);
        if (wasKilled) {
          this.appendLog(
            leadTask,
            'system',
            wasSteered
              ? 'Đã chuyển hướng phiên Lead sang yêu cầu mới của người dùng.'
              : 'Đã dừng phiên Lead Agent theo yêu cầu.',
          );
          this.killedTaskIds.delete(leadTask.id);
        }
        this.logBuffer.flush();
        try {
          await this.quota.watcher.scanOnce();
          const latestSnap = this.quota.getLatestSnapshots()[leadProfile.id];
          if (latestSnap?.contextUsage) {
            leadTask.contextUsage = latestSnap.contextUsage;
          }
        } catch {
          // Non-fatal
        }
        leadTask.status = wasKilled ? 'killed' : failed ? 'failed' : 'completed';
        leadTask.completedAt = new Date().toISOString();
        leadTask.updatedAt = leadTask.completedAt;
        this.db.upsertTask(leadTask);
        this.broadcast({ type: 'task_updated', task: leadTask });
        this.activeTaskRecords.delete(leadTask.id);
        this.activeTasks.delete(leadTask.id);
        if (wasSteered) {
          leadReply = leadReply.trim()
            ? `${leadReply.trim()}\n\n_(Đã chuyển hướng sang tin nhắn mới)_`
            : '_(Đã dừng lượt cũ để chuyển hướng theo tin nhắn mới)_';
        }
        if (!wasKilled) {
          this.maybeScheduleLeadFollowup();
        }
      }
    })();
    this.activeTasks.set(leadTask.id, execution);
    try {
      await execution;
    } finally {
      this.leadQuestionListeners.delete(leadTask.id);
    }

    if (leadSessionId && this.db.getConversation(conversationId)) {
      this.db.setLeadSession(leadProfile.id, conversationId, leadSessionId);
      if (usedCompactedSummary) {
        this.db.deleteKv(compactedKey);
      }
    }

    return {
      leadMsgId,
      leadMsgCreatedAt,
      leadTaskId: leadTask.id,
      leadAgentId: leadProfile.id,
      replyContent: leadReply,
    };
  }

  private async steerActiveLeadTurns(conversationId: string): Promise<boolean> {
    const activeLeadIds = [...this.activeTaskRecords.values()]
      .filter((task) => task.id.startsWith('lead_chat_') && task.conversationId === conversationId)
      .map((task) => task.id);
    if (activeLeadIds.length === 0) return false;
    const activePromises = activeLeadIds
      .map((id) => this.activeTasks.get(id))
      .filter((p): p is Promise<void> => Boolean(p));
    for (const id of activeLeadIds) {
      this.steeredLeadTaskIds.add(id);
    }
    await Promise.allSettled(activeLeadIds.map((id) => this.killTask(id)));
    if (activePromises.length > 0) {
      await Promise.race([
        Promise.allSettled(activePromises),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    return true;
  }

  async handleLeadChat(
    userMessage: string,
    authContext?: SlashChatAuthContext,
    attachments: ChatAttachment[] = [],
    options?: LeadChatOptions,
  ): Promise<{
    userMsg: ChatMessage;
    leadMsg: ChatMessage;
    dispatchResult?: DispatchTaskResult;
    steered?: boolean;
  }> {
    const conversationId = options?.conversationId ?? this.db.defaultConversationId();
    const isReadOnlySlash = /^\/(?:help|quota|status|pc|diff|skills)\b/i.test(userMessage.trim());
    const steeredActiveTurn = options?.mode === 'steer' && !isReadOnlySlash
      ? await this.steerActiveLeadTurns(conversationId)
      : false;
    const run = () => this.processLeadChat(conversationId, userMessage, authContext, attachments, steeredActiveTurn, options);
    if (isReadOnlySlash || /^\/stop\b/i.test(userMessage.trim())) return run();
    return this.enqueueChatTurn(conversationId, run);
  }

  private async processLeadChat(
    conversationId: string,
    userMessage: string,
    authContext: SlashChatAuthContext | undefined,
    attachments: ChatAttachment[],
    steeredActiveTurn: boolean,
    options: LeadChatOptions = {},
  ) {
    if (!this.db.getConversation(conversationId)) throw new Error('Không tìm thấy cuộc trò chuyện.');
    this.consecutiveAutoWakeups.delete(conversationId);
    const settings = this.db.getSettings();
    const leadProfile = this.db.getProfile(settings.leadAgentId);
    const displayUserContent =
      userMessage.trim() ||
      (attachments.length > 0
        ? `[Đính kèm ${attachments.length} tệp: ${attachments.map((a) => a.name).join(', ')}]`
        : '');
    const userMsg = this.postChatMessage({
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      conversationId,
      role: 'user',
      agentId: null,
      content: displayUserContent,
      ...(options.source ? { source: options.source } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: new Date().toISOString(),
    });

    // Resolve local paths & images for attached files so Lead CLI can read/view them directly
    const attachmentNotes: string[] = [];
    const imagePaths: string[] = [];
    for (const att of attachments) {
      const found = this.mediaStore.getMedia(att.id);
      if (!found) continue;
      const sizeKb = Math.max(1, Math.round(found.attachment.size / 1024));
      attachmentNotes.push(
        `- ${found.attachment.name} (${found.attachment.mimeType}, ${sizeKb} KB): ${found.localPath}`,
      );
      if (found.attachment.kind === 'image') {
        imagePaths.push(found.localPath);
      }
    }
    const promptWithAttachments =
      attachmentNotes.length > 0
        ? `${displayUserContent}\n\n[Tệp đính kèm từ người dùng — bạn có thể đọc/xem trực tiếp tại đường dẫn dưới đây]\n${attachmentNotes.join('\n')}`
        : userMessage;

    // Built-in /compact: summarize & reset Lead session context cleanly without losing project progress
    if (/^\/compact\b/i.test(userMessage.trim())) {
      const compacted = await this.compactConversation(conversationId);
      return { userMsg, leadMsg: compacted.message };
    }

    // 1. Built-in instant slash commands (/help, /quota, /status, /pc, /mode, /admin, /new, /clear, /skills, /stop, /diff, /apply, /plan)
    if (/^\/(?:clear|reset)(?:\s|$)/i.test(userMessage.trim())) {
      this.pendingLeadReports = this.pendingLeadReports.filter((report) => report.conversationId !== conversationId);
    }
    const slashResult = await handleSlashCommand(
      userMessage,
      {
        db: this.db,
        conversationId,
        broadcast: this.broadcast,
        getQuotaSnapshots: () => this.quota.getLatestSnapshots(),
        killTask: (id) => this.killTask(id),
        readTaskDiffStat: (id) => this.readTaskDiffStat(id),
        requestApplyResult: (id, mode, branch) => this.requestApplyResult(id, mode, branch, conversationId),
      },
      authContext,
    );

    if (slashResult.handled) {
      const leadMsg = this.postChatMessage({
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        conversationId,
        role: 'lead',
        agentId: 'agenthub',
        content: slashResult.reply,
        taskId: slashResult.taskId ?? null,
        approvalId: slashResult.approvalId ?? null,
        createdAt: new Date().toISOString(),
      });
      return { userMsg, leadMsg };
    }

    const bufferedReports = this.pendingLeadReports.filter((report) => report.conversationId === conversationId);
    this.pendingLeadReports = this.pendingLeadReports.filter((report) => report.conversationId !== conversationId);
    const basePrompt = slashResult.rewrittenPrompt ?? promptWithAttachments;
    const steerPrefix = steeredActiveTurn
      ? '[Người dùng vừa CHUYỂN HƯỚNG hội thoại giữa lượt — hãy dừng hướng xử lý cũ ngay lập tức và ưu tiên thực hiện yêu cầu mới dưới đây]\n\n'
      : '';
    const effectiveUserMessage =
      bufferedReports.length > 0
        ? `${this.formatCompletedBatchPrompt(bufferedReports)}\n\n${steerPrefix}[Tin nhắn mới từ người dùng]\n${basePrompt}`
        : `${steerPrefix}${basePrompt}`;

    // Detect explicit dispatch command (/dispatch <prompt>) or advisory discussion
    const dispatchMatch = basePrompt.match(/^\/(?:dispatch|run|giao)\s+([\s\S]+)$/i);
    let dispatchResult: DispatchTaskResult | undefined;
    let leadTaskId: string | null = null;
    let leadMsgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    let leadMsgCreatedAt = new Date().toISOString();
    let leadAgentId = settings.leadAgentId;
    let replyContent: string;

    if (dispatchMatch) {
      const prompt = dispatchMatch[1].trim();
      dispatchResult = await this.dispatchTask({
        title: prompt.slice(0, 64),
        prompt,
        requestedByAgentId: settings.leadAgentId,
        notifyLeadOnComplete: true,
        conversationId,
      });
      replyContent = dispatchResult.message;
    } else if (leadProfile && leadProfile.enabled) {
      const turn = await this.runLeadTurn({
        conversationId,
        leadProfile,
        prompt: options.spoken
          ? `[Chế độ trả lời bằng giọng nói: Bạn là ZiK. Trả lời bằng tối đa 3 câu tiếng Việt ngắn. Chỉ dùng Markdown, danh sách hoặc mã khi người dùng yêu cầu. Hãy thực hiện thao tác được phép ngay khi đủ điều kiện thay vì chỉ mô tả.]\n\n${effectiveUserMessage}`
          : effectiveUserMessage,
        taskTitle: `Lead: ${userMessage.replace(/\s+/g, ' ').trim().slice(0, 60)}`,
        imagePaths,
        userMsgId: userMsg.id,
        onQuestion: options.onQuestion,
      });
      leadMsgId = turn.leadMsgId;
      leadMsgCreatedAt = turn.leadMsgCreatedAt;
      leadTaskId = turn.leadTaskId;
      leadAgentId = turn.leadAgentId;
      replyContent = turn.replyContent;
    } else {
      replyContent = `Không tìm thấy Lead profile "${settings.leadAgentId}" đang hoạt động. Hãy kiểm tra Cài đặt.`;
    }

    const leadMsg = this.postChatMessage({
      id: leadMsgId,
      conversationId,
      role: 'lead',
      agentId: leadAgentId,
      content: replyContent,
      taskId: dispatchResult?.task?.id ?? leadTaskId,
      approvalId: dispatchResult?.approval?.id ?? null,
      createdAt: leadMsgCreatedAt,
    });

    return { userMsg, leadMsg, dispatchResult, ...(steeredActiveTurn ? { steered: true } : {}) };
  }
}
