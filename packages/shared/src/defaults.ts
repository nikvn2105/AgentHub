import os from 'node:os';
import path from 'node:path';
import { AgentProfile, HubSettings } from './types.js';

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
    // TODO: Xác minh cú pháp headless của agy. Cấu hình cliArgs và promptInput trong profile.
    cliArgs: [],
    // agy.exe không có subcommand status/quota đã xác minh.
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
    criticAgentId: 'agy',
    executorTarget: 'codex-pool',
    autonomyMode: 'supervised',
    maxHandoffLoops: 3,
    maxConcurrentTasks: 3,
    maxConcurrentPerAccount: 1,
    worktreeRetentionDays: 7,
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
