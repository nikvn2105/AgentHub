export type AgentProvider = 'codex' | 'agy' | 'claude' | 'custom';
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface ProviderModelOption {
  id: string;
  label: string;
  priority?: boolean;
  efforts: Exclude<ReasoningEffort, 'auto'>[];
}

export type PoolStrategy = 'highest_remaining' | 'soonest_reset' | 'round_robin';

export type AutonomyMode = 'advisory' | 'supervised' | 'autonomous';

export type QuotaSource =
  | 'rollout_file'
  | 'live_stream'
  | 'probe'
  | 'none';

export type QuotaConfidence = 'high' | 'low' | 'none';

export type QuotaStatus = 'ok' | 'cooldown' | 'rate_limited' | 'error' | 'unknown';

export interface AgentProfile {
  id: string;
  name: string;
  provider: AgentProvider;
  enabled: boolean;
  poolGroup: string | null;
  codexHome?: string;
  cliCommand: string;
  cliArgs: string[];
  promptInput?: 'stdin' | 'file';
  quotaProbeCommand: string;
  env?: Record<string, string>;
  cooldownUntil?: string | null;
  cooldownReason?: string | null;
  lastUsedAt?: string | null;
  lastError?: string | null;
}

export type TaskUrgency = 'low' | 'normal' | 'high';
export type WorktreeBaseStrategy = 'head' | 'snapshot';
export type ApplyResultMode = 'merge' | 'cherry-pick' | 'push-pr';

export interface CodexPoolConfig {
  strategy: PoolStrategy;
  quotaThresholdPct: number;
  autoCooldownOn429: boolean;
  staleSnapshotMinutes?: number;
  reserveBackupAccount?: boolean;
}

export interface QuotaWindow {
  label: string;
  usedPct: number;
  remainingPct: number;
  windowMinutes: number | null;
  resetsAt: string | null;
}

export interface TokenUsage {
  inputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
}

export interface ContextUsage {
  usedTokens: number;
  contextWindow: number | null;
  usedPct: number | null;
  totalTokens?: number | null;
  model?: string | null;
  updatedAt: string;
}

export interface QuotaSnapshot {
  id?: string;
  agentId: string;
  source: QuotaSource;
  confidence: QuotaConfidence;
  observedAt: string;
  capturedAt: string;
  windows: QuotaWindow[];
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  primaryUsedPct: number | null;
  primaryRemainingPct: number | null;
  secondaryUsedPct: number | null;
  secondaryRemainingPct: number | null;
  resetsAt: string | null;
  tokenUsage: TokenUsage;
  contextUsage?: ContextUsage | null;
  rawOutput?: string;
  status: QuotaStatus;
}

export interface QuotaDelta {
  taskId: string;
  agentId: string;
  before: QuotaSnapshot;
  after: QuotaSnapshot;
  deltaUsedPct: number | null;
  deltaInputTokens: number;
  deltaCacheReadTokens: number;
  deltaOutputTokens: number;
  deltaCostUsd: number;
  computedAt: string;
}

export type TaskStatus =
  | 'pending_approval'
  | 'queued'
  | 'running'
  | 'reviewing'
  | 'review_needed'
  | 'fixing'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'killed'
  | 'rejected';

export interface WorktreeCleanupResult {
  removedWorktrees: number;
  deletedBranches: number;
  keptBranches: number;
  freeGbBefore: number;
  freeGbAfter: number;
}

export interface TaskLogEntry {
  seq?: number;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system' | 'stdin';
  text: string;
}

export interface PaginatedTaskLogs {
  taskId: string;
  logs: TaskLogEntry[];
  after: number;
  nextAfter: number;
  hasMore: boolean;
}

export interface CriticIssue {
  file?: string;
  line?: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  message: string;
}

export interface CriticReview {
  criticAgentId: string;
  verdict: 'approve' | 'request_changes' | 'comment';
  summary: string;
  issues: Array<string | CriticIssue>;
  loopNumber: number;
  reviewedAt: string;
}

export interface TaskProcessInfo {
  pid: number;
  startedAt: string;
  identity?: string;
  promptDirectory?: string;
}

export interface DiffFileSummary {
  path: string;
  additions: number;
  deletions: number;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  tooLarge?: boolean;
  sizeBytes?: number;
}

export interface StructuredStreamCard {
  kind: 'thinking' | 'shell' | 'file_edit' | 'usage' | 'error' | 'text';
  title: string;
  body: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  actor: string;
  scope: 'admin' | 'remote' | 'agent' | 'system';
  deviceId: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface BatchApplyTaskPreview {
  taskId: string;
  title: string;
  executorAgentId: string;
  branchName: string;
  files: DiffFileSummary[];
}

export interface BatchApplyPreview {
  tasks: BatchApplyTaskPreview[];
  overlaps: Array<{ path: string; taskIds: string[] }>;
}

export interface BatchApplyItemResult {
  taskId: string;
  branchName: string;
  ok: boolean;
  message: string;
  conflicts?: string[];
  skipped?: boolean;
}

export interface ProjectMemoryRecord {
  repoId: string;
  content: string;
  updatedAt: string;
}

export type ScheduleTriggerKind = 'once' | 'interval' | 'quota_reset';

export interface ScheduledJob {
  id: string;
  name: string;
  prompt: string;
  repoId: string | null;
  triggerKind: ScheduleTriggerKind;
  runAt: string | null; // ISO timestamp for 'once'
  everyMinutes: number | null; // interval minutes for 'interval'
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResult: string | null;
  createdAt: string;
}

export interface AnalyticsSummary {
  days: number;
  todayCompleted: number;
  todayFailed: number;
  periodTotal: number;
  periodCompleted: number;
  periodFailed: number;
  periodKilled: number;
  criticFirstPassRatePct: number | null;
  criticTotalReviewed: number;
  byAgent: Array<{
    agentId: string;
    total: number;
    completed: number;
    failed: number;
    avgDurationSec: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
  }>;
  byDay: Array<{
    date: string;
    completed: number;
    failed: number;
    other: number;
  }>;
}

export interface TaskRecord {
  conversationId?: string;
  id: string;
  title: string;
  prompt: string;
  repoPath: string;
  worktreePath: string | null;
  branchName: string | null;
  baseCommit?: string | null;
  baseStrategy?: WorktreeBaseStrategy;
  dirtyRepoWarning?: string | null;
  nonGitIsolated?: boolean;
  urgency?: TaskUrgency;
  leadAgentId: string;
  executorAgentId: string;
  criticAgentId: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  modelReason?: string | null;
  status: TaskStatus;
  process?: TaskProcessInfo;
  autonomyMode: AutonomyMode;
  handoffLoop: number;
  maxHandoffLoops: number;
  logs?: TaskLogEntry[];
  diffText: string;
  criticReviews: CriticReview[];
  quotaBefore: QuotaSnapshot | null;
  quotaLive: QuotaSnapshot | null;
  quotaAfter: QuotaSnapshot | null;
  quotaDelta: QuotaDelta | null;
  contextUsage?: ContextUsage | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type ApprovalKind =
  | 'dispatch_task'
  | 'apply_result'
  | 'non_git_workspace'
  | 'send_followup'
  | 'ask_critic'
  | 'custom';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ApprovalRequest {
  conversationId?: string;
  id: string;
  taskId: string | null;
  kind: ApprovalKind;
  requestedByAgentId: string;
  targetAgentId: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolvedScope?: 'admin' | 'remote' | null;
  resolvedDeviceId?: string | null;
}

export type ChatAttachmentKind = 'image' | 'audio' | 'video' | 'file';

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: ChatAttachmentKind;
  url: string;
}

export const DEFAULT_CONVERSATION_ID = 'default';

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

export interface ChatMessage {
  conversationId?: string;
  id: string;
  role: 'user' | 'lead' | 'system';
  agentId: string | null;
  content: string;
  source?: 'voice';
  attachments?: ChatAttachment[];
  questions?: ChatQuestion[];
  answers?: Record<number, string[]>;
  answerNote?: string;
  answeredAt?: string;
  taskId?: string | null;
  approvalId?: string | null;
  createdAt: string;
}

export interface AssistantAskResult {
  reply: string;
  spokenReply: string;
  messageId: string | null;
  pending: boolean;
}

export interface ChatSearchMatch {
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  role: ChatMessage['role'];
  snippet: string;
  createdAt: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
}

export interface RepoEntry {
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
}

export interface HubSettings {
  leadAgentId: string;
  criticAgentId: string;
  criticSkipTrivial: boolean;
  executorTarget: string; // 'codex-pool' or specific agent id
  allowCrossProviderFallback: boolean;
  leadModel?: string; // 'auto' or explicit model slug
  leadReasoningEffort?: ReasoningEffort;
  executorModel?: string; // 'auto' (Lead proposes) or explicit model slug
  executorReasoningEffort?: ReasoningEffort;
  autonomyMode: AutonomyMode;
  maxHandoffLoops: number;
  maxConcurrentTasks?: number;
  maxConcurrentPerAccount?: number;
  worktreeCleanupEnabled: boolean;
  worktreeRetentionHours: number;
  worktreeMinFreeGb: number;
  requirePinForRemoteApproval?: boolean;
  agentAdminMode?: boolean;
  alwaysOnSkills?: string[];
  quotaCeilingPct: number;
  quotaCacheTtlSec: number;
  codexPool: CodexPoolConfig;
  bindHost: string;
  enableRemoteBind: boolean;
  trustProxy: boolean;
  trustedProxies: string[];
  allowedWorkspaceRoots: string[];
  remotePort: number;
  remotePublicUrl: string;
  repos: RepoEntry[];
  activeRepoId: string | null;
}

export interface PairingSessionInfo {
  code: string;
  expiresAt: string;
  pairingUrl: string;
  qrPayload: string;
}

export type WsEvent = (
  | { type: 'quota_updated'; snapshot: QuotaSnapshot }
  | { type: 'quota_delta'; delta: QuotaDelta }
  | { type: 'task_updated'; task: TaskRecord }
  | { type: 'task_log'; taskId: string; entry: TaskLogEntry }
  | { type: 'approval_created'; approval: ApprovalRequest }
  | { type: 'approval_resolved'; approval: ApprovalRequest }
  | { type: 'chat_message'; conversationId: string; message: ChatMessage; conversation?: Conversation }
  | { type: 'chat_cleared'; conversationId: string }
  | { type: 'conversation_updated'; conversation: Conversation }
  | { type: 'conversation_deleted'; conversationId: string }
  | { type: 'settings_updated'; settings: HubSettings }
  | { type: 'profiles_updated'; profiles: AgentProfile[] }
  | { type: 'kill_switch'; triggeredAt: string; killedTaskIds: string[]; killedPids?: number[] }
  | { type: 'resync_required'; reason: string }
) & { seq?: number };
