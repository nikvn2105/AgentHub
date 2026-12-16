import fs from 'node:fs';
import { AgentProfile } from '@agenthub/shared';

export interface CommandInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdin?: string;
  promptFile?: string;
}

const INHERITED_ENV = new Set([
  'PATH', 'PATHEXT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'HOME', 'LANG', 'AGENTHUB_AGENT_TOKEN',
].map((key) => process.platform === 'win32' ? key.toUpperCase() : key));

export function buildIsolatedEnv(
  profile: AgentProfile,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  const envKey = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;
  for (const [key, value] of Object.entries(baseEnv)) {
    const name = envKey(key);
    if (typeof value === 'string' && INHERITED_ENV.has(name)) env[name] = value;
  }
  if (profile.provider === 'codex' && profile.codexHome) {
    env.CODEX_HOME = profile.codexHome;
  }
  for (const [key, value] of Object.entries(profile.env ?? {})) {
    env[envKey(key)] = value;
  }
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  return env;
}

export function ensureProfileHome(profile: AgentProfile): void {
  if (profile.provider === 'codex' && profile.codexHome) {
    try {
      fs.mkdirSync(profile.codexHome, { recursive: true });
    } catch {
      // Ignore if path is virtual or read-only in restricted environments
    }
  }
}

export function buildTaskInvocation(
  profile: AgentProfile,
  prompt: string,
  cwd: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): CommandInvocation {
  const env = buildIsolatedEnv(profile, baseEnv);
  const args = [...profile.cliArgs];
  if (profile.provider === 'agy' && !profile.promptInput) {
    throw new Error('Hãy cấu hình cliArgs và promptInput (stdin hoặc file) cho CLI agy trong profile.');
  }
  if (profile.promptInput === 'file') {
    if (!args.includes('{promptFile}')) {
      throw new Error('cliArgs cần có đối số {promptFile} khi promptInput là file.');
    }
    return { command: profile.cliCommand, args, env, cwd, promptFile: prompt };
  }

  if (profile.provider === 'codex') {
    if (args[0] !== 'exec') args.unshift('exec');
    const legacyAuto = args.indexOf('--full-auto');
    if (legacyAuto !== -1) {
      const sandbox = args.some((arg) => arg === '-s' || arg === '--sandbox' || arg.startsWith('--sandbox='));
      args.splice(legacyAuto, 1, ...(sandbox ? [] : ['--sandbox', 'workspace-write']));
    }
    if (!args.includes('--json') && !args.includes('--experimental-json')) args.splice(1, 0, '--json');
    if (!args.some((arg) => arg.includes('approval_policy='))) {
      args.push('-c', 'approval_policy="never"');
    }
    if (args.at(-1) !== '-') args.push('-');
  } else if (profile.provider === 'claude') {
    if (!args.includes('-p') && !args.includes('--print')) args.unshift('-p');
    const formatIndex = args.indexOf('--output-format');
    const inlineFormat = args.find((arg) => arg.startsWith('--output-format='));
    const format = formatIndex !== -1 ? args[formatIndex + 1] : inlineFormat?.split('=')[1];
    if (formatIndex === -1 && !inlineFormat) args.push('--output-format', 'stream-json');
    if ((format === undefined || format === 'stream-json') && !args.includes('--verbose')) {
      args.push('--verbose');
    }
  }
  return {
    command: profile.cliCommand,
    args,
    env,
    cwd,
    stdin: prompt,
  };
}

export function parseShellCommand(rawCommand: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  const [command = '', ...args] = tokens;
  return { command, args };
}
