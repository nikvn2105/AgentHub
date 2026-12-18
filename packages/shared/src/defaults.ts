import os from 'node:os';
import path from 'node:path';
import {
  AgentProfile,
  AgentProvider,
  HubSettings,
  ProviderModelOption,
  ReasoningEffort,
} from './types.js';

export const PROVIDER_PRIORITY_MODEL: Record<AgentProvider, string> = {
  codex: 'gpt-6.2-sol',
  claude: 'claude-opus-5-5',
  agy: 'gemini-4-neon-high',
  custom: '',
};

export const PROVIDER_MODEL_CATALOG: Record<AgentProvider, ProviderModelOption[]> = {
  codex: [
    {
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2-Sol ★ Ưu tiên',
      priority: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6.2-astra',
      label: 'GPT-6.2-Astra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6.1-sol',
      label: 'GPT-6.1-Sol',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6.1-terra',
      label: 'GPT-6.1-Terra',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6-sol',
      label: 'GPT-6-Sol',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      id: 'gpt-6-luna',
      label: 'GPT-6-Luna',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-reserve',
      label: 'GPT-Reserve',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  ],
  claude: [
    {
      id: 'claude-opus-5-5',
      label: 'Claude Opus 5.5 ★ Ưu tiên',
      priority: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'opus',
      label: 'Opus (alias mới nhất)',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'sonnet',
      label: 'Sonnet (alias mới nhất)',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'haiku',
      label: 'Haiku (nhanh)',
      efforts: ['low', 'medium', 'high'],
    },
  ],
  agy: [
    {
      id: 'gemini-4-neon-high',
      label: 'Gemini 4 Neon ★ Ưu tiên',
      priority: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      priority: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-carbon-high',
      label: 'Gemini 4 Carbon',
      efforts: ['low', 'medium', 'high'],
    },
    {
      id: 'gemini-4-hydrogen-high',
      label: 'Gemini 4 Hydrogen',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'claude-opus-5-5-high',
      label: 'Claude Opus 5.5 (AGY)',
      efforts: ['low', 'medium', 'high'],
    },
    {
      id: 'claude-sonnet-5-5-high',
      label: 'Claude Sonnet 5.5 (AGY)',
      efforts: ['low', 'medium', 'high'],
    },
  ],
  custom: [],
};

export const REASONING_EFFORT_OPTIONS: Array<{ id: ReasoningEffort; label: string }> = [
  { id: 'auto', label: 'Tự động (Lead đề xuất)' },
  { id: 'low', label: 'Low — Nhanh, nhẹ' },
  { id: 'medium', label: 'Medium — Cân bằng' },
  { id: 'high', label: 'High — Sâu, phức tạp' },
  { id: 'xhigh', label: 'XHigh — Rất sâu' },
  { id: 'max', label: 'Max — Tối đa' },
  { id: 'ultra', label: 'Ultra — Tối đa (Codex)' },
];

export function resolveCodexHomePath(
  accountId: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const home = () => {
    const directory = (platform === 'win32' ? env.USERPROFILE : env.HOME)?.trim() || os.homedir();
    if (!directory || !paths.isAbsolute(directory)) {
      throw new Error('Không tìm thấy thư mục người dùng tuyệt đối để đặt CODEX_HOME.');
    }
    return directory;
  };

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || paths.join(home(), 'AppData', 'Local');
    if (!paths.isAbsolute(localAppData)) {
      throw new Error('LOCALAPPDATA phải là đường dẫn tuyệt đối để đặt CODEX_HOME.');
    }
    return paths.join(localAppData, 'AgentHub', 'profiles', accountId);
  }
  return paths.join(home(), '.local', 'share', 'agenthub', 'profiles', accountId);
}

export function createDefaultProfiles(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): AgentProfile[] {
  const codexAccounts: AgentProfile[] = [1, 2, 3, 4, 5].map((idx) => {
    const id = `codex-${idx}`;
    return {
      id,
      name: `Codex #${idx}`,
      provider: 'codex',
      enabled: true,
      poolGroup: 'codex-pool',
      codexHome: resolveCodexHomePath(id, platform, env),
      cliCommand: 'codex',
      cliArgs: ['exec', '--json', '--sandbox', 'workspace-write'],
      // Codex CLI không có lệnh probe quota (codex usage không tồn tại); nguồn chính là rollout JSONL.
      quotaProbeCommand: '',
      cooldownUntil: null,
      cooldownReason: null,
      lastUsedAt: null,
      lastError: null,
    };
  });

  const agy: AgentProfile = {
    id: 'agy',
    name: 'AGY Agent',
    provider: 'agy',
    enabled: true,
    poolGroup: null,
    cliCommand: 'agy',
    cliArgs: ['--output-format', 'stream-json'],
    promptInput: 'stdin',
    quotaProbeCommand: '',
    cooldownUntil: null,
    cooldownReason: null,
    lastUsedAt: null,
    lastError: null,
  };

  const claude: AgentProfile = {
    id: 'claude',
    name: 'Claude Code',
    provider: 'claude',
    enabled: true,
    poolGroup: null,
    cliCommand: 'claude',
    cliArgs: ['-p', '--output-format', 'stream-json', '--verbose'],
    // Claude Code không có lệnh probe CLI không tương tác; đọc rate_limit_event từ stream-json nếu có.
    quotaProbeCommand: '',
    cooldownUntil: null,
    cooldownReason: null,
    lastUsedAt: null,
    lastError: null,
  };

  return [...codexAccounts, agy, claude];
}

export function createDefaultSettings(): HubSettings {
  return {
    leadAgentId: 'claude',
    allowCrossProviderFallback: true,
    criticAgentId: 'agy',
    criticSkipTrivial: true,
    executorTarget: 'codex-pool',
    leadModel: 'auto',
    leadReasoningEffort: 'auto',
    executorModel: 'auto',
    executorReasoningEffort: 'auto',
    autonomyMode: 'supervised',
    maxHandoffLoops: 3,
    maxConcurrentTasks: 3,
    maxConcurrentPerAccount: 1,
    worktreeCleanupEnabled: true,
    worktreeRetentionHours: 24,
    worktreeMinFreeGb: 10,
    requirePinForRemoteApproval: false,
    agentAdminMode: false,
    alwaysOnSkills: ['ponytail:full'],
    quotaCeilingPct: 95,
    quotaCacheTtlSec: 45,
    codexPool: {
      strategy: 'highest_remaining',
      quotaThresholdPct: 95,
      autoCooldownOn429: true,
      staleSnapshotMinutes: 30,
      reserveBackupAccount: false,
    },
    bindHost: '127.0.0.1',
    enableRemoteBind: false,
    trustProxy: false,
    trustedProxies: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
    allowedWorkspaceRoots: [],
    remotePort: 4789,
    remotePublicUrl: '',
    repos: [],
    activeRepoId: null,
  };
}
