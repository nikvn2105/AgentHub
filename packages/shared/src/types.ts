export type AgentProvider = 'codex' | 'agy' | 'claude' | 'custom';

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

export interface CodexPoolConfig {
  strategy: PoolStrategy;
  quotaThresholdPct: number;
  autoCooldownOn429: boolean;
  staleSnapshotMinutes?: number;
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
  | 'fixing'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'killed'
  | 'rejected';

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

export interface TaskRecord {
  id: string;
  title: string;
  prompt: string;
  repoPath: string;
  worktreePath: string | null;
  branchName: string | null;
  leadAgentId: string;
  executorAgentId: string;
  criticAgentId: string | null;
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
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type ApprovalKind = 'dispatch_task' | 'send_followup' | 'ask_critic' | 'custom';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ApprovalRequest {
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

export interface ChatMessage {
  id: string;
  role: 'user' | 'lead' | 'system';
  agentId: string | null;
  content: string;
  taskId?: string | null;
  approvalId?: string | null;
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
  executorTarget: string; // 'codex-pool' or specific agent id
  autonomyMode: AutonomyMode;
  maxHandoffLoops: number;
  maxConcurrentTasks?: number;
  maxConcurrentPerAccount?: number;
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

export type WsEvent =
  | { type: 'quota_updated'; snapshot: QuotaSnapshot }
  | { type: 'quota_delta'; delta: QuotaDelta }
  | { type: 'task_updated'; task: TaskRecord }
  | { type: 'task_log'; taskId: string; entry: TaskLogEntry }
  | { type: 'approval_created'; approval: ApprovalRequest }
  | { type: 'approval_resolved'; approval: ApprovalRequest }
  | { type: 'chat_message'; message: ChatMessage }
  | { type: 'settings_updated'; settings: HubSettings }
  | { type: 'profiles_updated'; profiles: AgentProfile[] }
  | { type: 'kill_switch'; triggeredAt: string; killedTaskIds: string[]; killedPids?: number[] };
