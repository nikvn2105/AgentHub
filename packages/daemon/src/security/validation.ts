import path from 'node:path';
import { z } from 'zod';
import {
  AgentProfile,
  AutonomyMode,
  CodexPoolConfig,
  HubSettings,
  PoolStrategy,
  ReasoningEffort,
} from '@agenthub/shared';

export const assistantAskSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  conversationId: z.string().trim().min(1).optional(),
  voice: z.boolean().default(true),
  waitMs: z.number().min(1000).max(300000).default(120000),
});

export const ALLOWED_CLI_BASENAMES = new Set([
  'codex',
  'codex.exe',
  'codex.cmd',
  'claude',
  'claude.exe',
  'claude.cmd',
  'agy',
  'agy.exe',
  'agy.cmd',
]);

const SHELL_META_REGEX = /[;&|`$<>()\r\n]/;

const ALLOWED_PROVIDERS = new Set(['codex', 'agy', 'claude', 'custom']);
const ALLOWED_AUTONOMY_MODES = new Set<AutonomyMode>(['advisory', 'supervised', 'autonomous']);
const ALLOWED_REASONING_EFFORTS = new Set<ReasoningEffort>([
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
const MODEL_SLUG_REGEX = /^[a-zA-Z0-9._:-]{1,80}$/;
const ALLOWED_POOL_STRATEGIES = new Set<PoolStrategy>([
  'highest_remaining',
  'soonest_reset',
  'round_robin',
]);

const ALLOWED_SETTINGS_KEYS = new Set([
  'leadAgentId',
  'criticAgentId',
  'criticSkipTrivial',
  'executorTarget',
  'leadModel',
  'leadReasoningEffort',
  'executorModel',
  'executorReasoningEffort',
  'autonomyMode',
  'maxHandoffLoops',
  'maxConcurrentTasks',
  'maxConcurrentPerAccount',
  'worktreeCleanupEnabled',
  'worktreeRetentionHours',
  'worktreeMinFreeGb',
  'requirePinForRemoteApproval',
  'allowCrossProviderFallback',
  'agentAdminMode',
  'alwaysOnSkills',
  'quotaCeilingPct',
  'quotaCacheTtlSec',
  'codexPool',
  'bindHost',
  'enableRemoteBind',
  'trustProxy',
  'trustedProxies',
  'allowedWorkspaceRoots',
  'remotePort',
  'remotePublicUrl',
  'repos',
  'activeRepoId',
]);

const ALLOWED_CODEX_POOL_KEYS = new Set([
  'strategy',
  'quotaThresholdPct',
  'autoCooldownOn429',
  'staleSnapshotMinutes',
  'reserveBackupAccount',
]);

const ALLOWED_REPO_KEYS = new Set(['id', 'name', 'path', 'defaultBranch']);

const ALLOWED_PROFILE_KEYS = new Set([
  'id',
  'name',
  'provider',
  'enabled',
  'poolGroup',
  'codexHome',
  'cliCommand',
  'cliArgs',
  'promptInput',
  'quotaProbeCommand',
  'env',
  'cooldownUntil',
  'cooldownReason',
  'lastError',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clampHandoffLoops(value: number): number {
  if (!Number.isFinite(value)) return 3;
  return Math.min(5, Math.max(1, Math.trunc(value)));
}

export function isAllowedCliCommand(rawCommand: string): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed || SHELL_META_REGEX.test(trimmed)) return false;

  const isAbsolute =
    path.posix.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed) ||
    /^[a-zA-Z]:[\\/]/.test(trimmed);

  // An absolute CLI path is passed as a single executable, including spaces.
  // Keep rejecting relative paths and anything that could add command arguments.
  if (/["\x00-\x1f]|[\\/]$/.test(trimmed)) return false;
  if (!isAbsolute && /[\s/\\]/.test(trimmed)) {
    return false;
  }

  const basename = (isAbsolute ? path.win32.basename(trimmed) : trimmed).toLowerCase();
  return ALLOWED_CLI_BASENAMES.has(basename);
}

export function validateSettingsPatch(
  rawBody: unknown,
): { ok: true; patch: Partial<HubSettings> } | { ok: false; error: string } {
  if (!isPlainObject(rawBody)) {
    return { ok: false, error: 'Payload settings phải là một JSON object.' };
  }

  for (const key of Object.keys(rawBody)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      return { ok: false, error: `Trường không hợp lệ trong settings: "${key}".` };
    }
  }

  const patch: Partial<HubSettings> = {};

  if ('leadAgentId' in rawBody) {
    if (typeof rawBody.leadAgentId !== 'string' || !rawBody.leadAgentId.trim()) {
      return { ok: false, error: 'leadAgentId phải là chuỗi không rỗng.' };
    }
    patch.leadAgentId = rawBody.leadAgentId.trim();
  }

  if ('criticAgentId' in rawBody) {
    if (typeof rawBody.criticAgentId !== 'string') {
      return { ok: false, error: 'criticAgentId phải là chuỗi.' };
    }
    patch.criticAgentId = rawBody.criticAgentId.trim();
  }

  if ('criticSkipTrivial' in rawBody) {
    if (typeof rawBody.criticSkipTrivial !== 'boolean') {
      return { ok: false, error: 'criticSkipTrivial phải là boolean.' };
    }
    patch.criticSkipTrivial = rawBody.criticSkipTrivial;
  }

  if ('executorTarget' in rawBody) {
    if (typeof rawBody.executorTarget !== 'string' || !rawBody.executorTarget.trim()) {
      return { ok: false, error: 'executorTarget phải là chuỗi không rỗng.' };
    }
    patch.executorTarget = rawBody.executorTarget.trim();
  }

  for (const key of ['leadModel', 'executorModel'] as const) {
    if (key in rawBody) {
      const val = typeof rawBody[key] === 'string' ? rawBody[key].trim() : '';
      if (val && !MODEL_SLUG_REGEX.test(val)) {
        return { ok: false, error: `${key} chứa ký tự không hợp lệ.` };
      }
      patch[key] = val || 'auto';
    }
  }

  for (const key of ['leadReasoningEffort', 'executorReasoningEffort'] as const) {
    if (key in rawBody) {
      if (
        typeof rawBody[key] !== 'string' ||
        !ALLOWED_REASONING_EFFORTS.has(rawBody[key] as ReasoningEffort)
      ) {
        return { ok: false, error: `${key} không hợp lệ (auto|low|medium|high|xhigh|max|ultra).` };
      }
      patch[key] = rawBody[key] as ReasoningEffort;
    }
  }

  if ('autonomyMode' in rawBody) {
    if (
      typeof rawBody.autonomyMode !== 'string' ||
      !ALLOWED_AUTONOMY_MODES.has(rawBody.autonomyMode as AutonomyMode)
    ) {
      return { ok: false, error: 'autonomyMode phải là advisory, supervised hoặc autonomous.' };
    }
    patch.autonomyMode = rawBody.autonomyMode as AutonomyMode;
  }

  if ('maxHandoffLoops' in rawBody) {
    const num = Number(rawBody.maxHandoffLoops);
    if (!Number.isFinite(num)) {
      return { ok: false, error: 'maxHandoffLoops phải là số hợp lệ.' };
    }
    patch.maxHandoffLoops = clampHandoffLoops(num);
  }

  if ('maxConcurrentTasks' in rawBody) {
    const num = Number(rawBody.maxConcurrentTasks);
    if (!Number.isFinite(num) || num < 1 || num > 10) {
      return { ok: false, error: 'maxConcurrentTasks phải trong khoảng 1..10.' };
    }
    patch.maxConcurrentTasks = Math.trunc(num);
  }

  if ('maxConcurrentPerAccount' in rawBody) {
    const num = Number(rawBody.maxConcurrentPerAccount);
    if (!Number.isFinite(num) || num < 1 || num > 5) {
      return { ok: false, error: 'maxConcurrentPerAccount phải trong khoảng 1..5.' };
    }
    patch.maxConcurrentPerAccount = Math.trunc(num);
  }

  if ('worktreeCleanupEnabled' in rawBody) {
    if (typeof rawBody.worktreeCleanupEnabled !== 'boolean') {
      return { ok: false, error: 'worktreeCleanupEnabled phải là boolean.' };
    }
    patch.worktreeCleanupEnabled = rawBody.worktreeCleanupEnabled;
  }

  for (const key of ['worktreeRetentionHours', 'worktreeMinFreeGb'] as const) {
    if (key in rawBody) {
      const value = rawBody[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return { ok: false, error: `${key} phải là số không âm.` };
      }
      patch[key] = value;
    }
  }

  if ('requirePinForRemoteApproval' in rawBody) {
    if (typeof rawBody.requirePinForRemoteApproval !== 'boolean') {
      return { ok: false, error: 'requirePinForRemoteApproval phải là boolean.' };
    }
    patch.requirePinForRemoteApproval = rawBody.requirePinForRemoteApproval;
  }
  if ('allowCrossProviderFallback' in rawBody) {
    if (typeof rawBody.allowCrossProviderFallback !== 'boolean') {
      return { ok: false, error: 'allowCrossProviderFallback phải là boolean.' };
    }
    patch.allowCrossProviderFallback = rawBody.allowCrossProviderFallback;
  }

  if ('agentAdminMode' in rawBody) {
    if (typeof rawBody.agentAdminMode !== 'boolean') {
      return { ok: false, error: 'agentAdminMode phải là boolean.' };
    }
    patch.agentAdminMode = rawBody.agentAdminMode;
  }

  if ('alwaysOnSkills' in rawBody) {
    if (
      !Array.isArray(rawBody.alwaysOnSkills) ||
      !rawBody.alwaysOnSkills.every((s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 80)
    ) {
      return { ok: false, error: 'alwaysOnSkills phải là mảng chuỗi hợp lệ.' };
    }
    patch.alwaysOnSkills = rawBody.alwaysOnSkills.map((s) => s.trim());
  }

  if ('quotaCeilingPct' in rawBody) {
    const num = Number(rawBody.quotaCeilingPct);
    if (!Number.isFinite(num) || num < 1 || num > 100) {
      return { ok: false, error: 'quotaCeilingPct phải nằm trong khoảng 1..100.' };
    }
    patch.quotaCeilingPct = num;
  }

  if ('quotaCacheTtlSec' in rawBody) {
    const num = Number(rawBody.quotaCacheTtlSec);
    if (!Number.isFinite(num) || num < 1 || num > 3600) {
      return { ok: false, error: 'quotaCacheTtlSec phải nằm trong khoảng 1..3600.' };
    }
    patch.quotaCacheTtlSec = Math.trunc(num);
  }

  if ('codexPool' in rawBody) {
    if (!isPlainObject(rawBody.codexPool)) {
      return { ok: false, error: 'codexPool phải là object.' };
    }
    for (const k of Object.keys(rawBody.codexPool)) {
      if (!ALLOWED_CODEX_POOL_KEYS.has(k)) {
        return { ok: false, error: `Trường không hợp lệ trong codexPool: "${k}".` };
      }
    }
    const poolPatch: Partial<CodexPoolConfig> = {};
    if ('strategy' in rawBody.codexPool) {
      const strat = rawBody.codexPool.strategy;
      if (typeof strat !== 'string' || !ALLOWED_POOL_STRATEGIES.has(strat as PoolStrategy)) {
        return { ok: false, error: 'codexPool.strategy không hợp lệ.' };
      }
      poolPatch.strategy = strat as PoolStrategy;
    }
    if ('quotaThresholdPct' in rawBody.codexPool) {
      const n = Number(rawBody.codexPool.quotaThresholdPct);
      if (!Number.isFinite(n) || n < 1 || n > 100) {
        return { ok: false, error: 'codexPool.quotaThresholdPct phải trong khoảng 1..100.' };
      }
      poolPatch.quotaThresholdPct = n;
    }
    if ('autoCooldownOn429' in rawBody.codexPool) {
      if (typeof rawBody.codexPool.autoCooldownOn429 !== 'boolean') {
        return { ok: false, error: 'codexPool.autoCooldownOn429 phải là boolean.' };
      }
      poolPatch.autoCooldownOn429 = rawBody.codexPool.autoCooldownOn429;
    }
    if ('staleSnapshotMinutes' in rawBody.codexPool) {
      const m = Number(rawBody.codexPool.staleSnapshotMinutes);
      if (!Number.isFinite(m) || m < 1 || m > 1440) {
        return { ok: false, error: 'codexPool.staleSnapshotMinutes phải trong khoảng 1..1440.' };
      }
      poolPatch.staleSnapshotMinutes = Math.trunc(m);
    }
    if ('reserveBackupAccount' in rawBody.codexPool) {
      if (typeof rawBody.codexPool.reserveBackupAccount !== 'boolean') {
        return { ok: false, error: 'codexPool.reserveBackupAccount phải là boolean.' };
      }
      poolPatch.reserveBackupAccount = rawBody.codexPool.reserveBackupAccount;
    }
    patch.codexPool = poolPatch as CodexPoolConfig;
  }

  if ('bindHost' in rawBody) {
    if (typeof rawBody.bindHost !== 'string' || !rawBody.bindHost.trim()) {
      return { ok: false, error: 'bindHost phải là chuỗi địa chỉ hợp lệ.' };
    }
    patch.bindHost = rawBody.bindHost.trim();
  }

  if ('enableRemoteBind' in rawBody) {
    if (typeof rawBody.enableRemoteBind !== 'boolean') {
      return { ok: false, error: 'enableRemoteBind phải là boolean.' };
    }
    patch.enableRemoteBind = rawBody.enableRemoteBind;
  }

  if ('trustProxy' in rawBody) {
    if (typeof rawBody.trustProxy !== 'boolean') {
      return { ok: false, error: 'trustProxy phải là boolean.' };
    }
    patch.trustProxy = rawBody.trustProxy;
  }

  if ('trustedProxies' in rawBody) {
    if (
      !Array.isArray(rawBody.trustedProxies) ||
      !rawBody.trustedProxies.every((v) => typeof v === 'string' && v.trim().length > 0)
    ) {
      return { ok: false, error: 'trustedProxies phải là mảng chuỗi IP.' };
    }
    patch.trustedProxies = rawBody.trustedProxies.map((v) => v.trim());
  }

  if ('allowedWorkspaceRoots' in rawBody) {
    if (
      !Array.isArray(rawBody.allowedWorkspaceRoots) ||
      !rawBody.allowedWorkspaceRoots.every((v) => typeof v === 'string' && v.trim().length > 0)
    ) {
      return { ok: false, error: 'allowedWorkspaceRoots phải là mảng đường dẫn chuỗi hợp lệ.' };
    }
    patch.allowedWorkspaceRoots = rawBody.allowedWorkspaceRoots.map((v) => v.trim());
  }

  if ('remotePort' in rawBody) {
    const port = Number(rawBody.remotePort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'remotePort phải là số nguyên 1..65535.' };
    }
    patch.remotePort = port;
  }

  if ('remotePublicUrl' in rawBody) {
    if (typeof rawBody.remotePublicUrl !== 'string') {
      return { ok: false, error: 'remotePublicUrl phải là chuỗi.' };
    }
    patch.remotePublicUrl = rawBody.remotePublicUrl.trim();
  }

  if ('repos' in rawBody) {
    if (!Array.isArray(rawBody.repos)) {
      return { ok: false, error: 'repos phải là mảng.' };
    }
    const repos: HubSettings['repos'] = [];
    for (const item of rawBody.repos) {
      if (!isPlainObject(item)) {
        return { ok: false, error: 'Mỗi phần tử trong repos phải là object.' };
      }
      for (const k of Object.keys(item)) {
        if (!ALLOWED_REPO_KEYS.has(k)) {
          return { ok: false, error: `Trường không hợp lệ trong repos: "${k}".` };
        }
      }
      if (
        typeof item.id !== 'string' ||
        typeof item.name !== 'string' ||
        typeof item.path !== 'string' ||
        typeof item.defaultBranch !== 'string'
      ) {
        return { ok: false, error: 'Mỗi repo phải có id, name, path, defaultBranch dạng chuỗi.' };
      }
      repos.push({
        id: item.id,
        name: item.name,
        path: item.path,
        defaultBranch: item.defaultBranch,
      });
    }
    patch.repos = repos;
  }

  if ('activeRepoId' in rawBody) {
    if (rawBody.activeRepoId !== null && typeof rawBody.activeRepoId !== 'string') {
      return { ok: false, error: 'activeRepoId phải là chuỗi hoặc null.' };
    }
    patch.activeRepoId = rawBody.activeRepoId;
  }

  return { ok: true, patch };
}

export function validateProfilePayload(
  rawBody: unknown,
  isCreate: boolean,
): { ok: true; data: Partial<AgentProfile> } | { ok: false; error: string } {
  if (!isPlainObject(rawBody)) {
    return { ok: false, error: 'Payload profile phải là một JSON object.' };
  }

  for (const key of Object.keys(rawBody)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      return { ok: false, error: `Trường không hợp lệ trong profile: "${key}".` };
    }
  }

  const data: Partial<AgentProfile> = {};

  if (isCreate) {
    if (
      typeof rawBody.id !== 'string' ||
      !rawBody.id.trim() ||
      typeof rawBody.name !== 'string' ||
      !rawBody.name.trim() ||
      typeof rawBody.cliCommand !== 'string' ||
      !rawBody.cliCommand.trim()
    ) {
      return { ok: false, error: 'Thiếu trường bắt buộc: id, name, cliCommand.' };
    }
  }

  if ('id' in rawBody) {
    if (typeof rawBody.id !== 'string' || !rawBody.id.trim()) {
      return { ok: false, error: 'id phải là chuỗi không rỗng.' };
    }
    data.id = rawBody.id.trim();
  }

  if ('name' in rawBody) {
    if (typeof rawBody.name !== 'string' || !rawBody.name.trim()) {
      return { ok: false, error: 'name phải là chuỗi không rỗng.' };
    }
    data.name = rawBody.name.trim();
  }

  if ('provider' in rawBody) {
    if (typeof rawBody.provider !== 'string' || !ALLOWED_PROVIDERS.has(rawBody.provider)) {
      return { ok: false, error: 'provider không hợp lệ.' };
    }
    data.provider = rawBody.provider as AgentProfile['provider'];
  }

  if ('enabled' in rawBody) {
    if (typeof rawBody.enabled !== 'boolean') {
      return { ok: false, error: 'enabled phải là boolean.' };
    }
    data.enabled = rawBody.enabled;
  }

  if ('poolGroup' in rawBody) {
    if (rawBody.poolGroup !== null && typeof rawBody.poolGroup !== 'string') {
      return { ok: false, error: 'poolGroup phải là chuỗi hoặc null.' };
    }
    data.poolGroup = rawBody.poolGroup;
  }

  if ('codexHome' in rawBody) {
    if (rawBody.codexHome !== undefined && typeof rawBody.codexHome !== 'string') {
      return { ok: false, error: 'codexHome phải là chuỗi.' };
    }
    data.codexHome = rawBody.codexHome;
  }

  if ('cliCommand' in rawBody) {
    if (typeof rawBody.cliCommand !== 'string' || !isAllowedCliCommand(rawBody.cliCommand)) {
      return {
        ok: false,
        error:
          'cliCommand không nằm trong danh sách cho phép (chỉ chấp nhận: codex, claude, agy hoặc đường dẫn tuyệt đối tương ứng).',
      };
    }
    data.cliCommand = rawBody.cliCommand.trim();
  }

  if ('cliArgs' in rawBody) {
    if (!Array.isArray(rawBody.cliArgs) || !rawBody.cliArgs.every((a) => typeof a === 'string')) {
      return { ok: false, error: 'cliArgs phải là mảng chuỗi.' };
    }
    data.cliArgs = rawBody.cliArgs;
  }

  if ('promptInput' in rawBody) {
    if (rawBody.promptInput !== 'stdin' && rawBody.promptInput !== 'file') {
      return { ok: false, error: 'promptInput phải là stdin hoặc file.' };
    }
    data.promptInput = rawBody.promptInput;
  }

  if ('quotaProbeCommand' in rawBody) {
    if (typeof rawBody.quotaProbeCommand !== 'string') {
      return { ok: false, error: 'quotaProbeCommand phải là chuỗi.' };
    }
    const trimmedProbe = rawBody.quotaProbeCommand.trim();
    if (trimmedProbe.length > 0) {
      const probeBin = trimmedProbe.split(/\s+/)[0] ?? '';
      if (SHELL_META_REGEX.test(trimmedProbe) || !isAllowedCliCommand(probeBin)) {
        return {
          ok: false,
          error: 'quotaProbeCommand phải bắt đầu bằng lệnh trong allowlist (codex, claude, agy).',
        };
      }
    }
    data.quotaProbeCommand = trimmedProbe;
  }

  if ('env' in rawBody) {
    if (rawBody.env !== undefined) {
      if (
        !isPlainObject(rawBody.env) ||
        !Object.values(rawBody.env).every((v) => typeof v === 'string')
      ) {
        return { ok: false, error: 'env phải là object map<string, string>.' };
      }
      data.env = rawBody.env as Record<string, string>;
    }
  }

  if ('cooldownUntil' in rawBody) {
    if (rawBody.cooldownUntil !== null && typeof rawBody.cooldownUntil !== 'string') {
      return { ok: false, error: 'cooldownUntil phải là chuỗi ISO hoặc null.' };
    }
    data.cooldownUntil = rawBody.cooldownUntil;
  }

  if ('cooldownReason' in rawBody) {
    if (rawBody.cooldownReason !== null && typeof rawBody.cooldownReason !== 'string') {
      return { ok: false, error: 'cooldownReason phải là chuỗi hoặc null.' };
    }
    data.cooldownReason = rawBody.cooldownReason;
  }

  if ('lastError' in rawBody) {
    if (rawBody.lastError !== null && typeof rawBody.lastError !== 'string') {
      return { ok: false, error: 'lastError phải là chuỗi hoặc null.' };
    }
    data.lastError = rawBody.lastError;
  }

  return { ok: true, data };
}
