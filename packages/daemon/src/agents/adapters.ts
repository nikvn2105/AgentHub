import fs from 'node:fs';
import {
  AgentProfile,
  AgentProvider,
  PROVIDER_MODEL_CATALOG,
  PROVIDER_PRIORITY_MODEL,
  ReasoningEffort,
} from '@agenthub/shared';

const VALID_EFFORTS = new Set<ReasoningEffort>([
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export function resolveEffectiveModelAndEffort(
  provider: AgentProvider,
  requestedModel?: string | null,
  requestedEffort?: ReasoningEffort | null,
): { model: string | null; effort: Exclude<ReasoningEffort, 'auto'> | null } {
  const catalog = PROVIDER_MODEL_CATALOG[provider] ?? [];
  const priorityModel = PROVIDER_PRIORITY_MODEL[provider] || null;

  const rawModel = (requestedModel ?? '').trim();
  let model: string | null = null;
  if (!rawModel || rawModel.toLowerCase() === 'auto') {
    model = priorityModel;
  } else {
    const inCatalog = catalog.some((m) => m.id.toLowerCase() === rawModel.toLowerCase());
    // Prevent cross-provider mismatch (e.g. passing claude-opus-5-5 to codex CLI)
    const looksWrongProvider =
      (provider === 'codex' && /^(claude-|gemini-|opus|sonnet|haiku)/i.test(rawModel)) ||
      (provider === 'claude' && /^(gpt-|gemini-|codex-)/i.test(rawModel)) ||
      (provider === 'agy' && /^(gpt-|codex-)/i.test(rawModel));
    model = inCatalog ? rawModel : looksWrongProvider ? priorityModel : rawModel;
  }

  const rawEffort = (requestedEffort ?? 'auto') as ReasoningEffort;
  let effort: Exclude<ReasoningEffort, 'auto'> | null =
    VALID_EFFORTS.has(rawEffort) && rawEffort !== 'auto' ? rawEffort : null;

  // Map unsupported highest effort cleanly per provider
  if (effort === 'ultra' && (provider === 'claude' || provider === 'agy')) {
    effort = 'max';
  }

  // AGY neon/carbon/hydrogen models encode effort in their slug (e.g. gemini-4-neon-xhigh)
  if (provider === 'agy' && model && effort && /^gemini-4-(neon|carbon|hydrogen)-/i.test(model)) {
    const family = model.match(/^gemini-4-(neon|carbon|hydrogen)-/i)![1].toLowerCase();
    const mappedTier =
      effort === 'max'
        ? family === 'carbon'
          ? 'high'
          : 'xhigh'
        : effort === 'xhigh' && family === 'carbon'
          ? 'high'
          : effort;
    model = `gemini-4-${family}-${mappedTier}`;
  }

  return { model, effort };
}

export function buildModelAndEffortArgs(
  provider: AgentProvider,
  model: string | null,
  effort: Exclude<ReasoningEffort, 'auto'> | null,
): string[] {
  const out: string[] = [];
  if (provider === 'codex') {
    if (model) out.push('-m', model);
    if (effort) out.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  } else if (provider === 'claude') {
    if (model) out.push('--model', model);
    if (effort) out.push('--effort', effort === 'ultra' ? 'max' : effort);
  } else if (provider === 'agy') {
    if (model) out.push('--model', model);
    if (effort) out.push('--effort', effort === 'ultra' ? 'max' : effort);
  }
  return out;
}

export function stripExistingModelAndEffortArgs(args: string[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-m' || arg === '--model' || arg === '--effort') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--model=') || arg.startsWith('--effort=')) continue;
    if (arg === '-c' && i + 1 < args.length && /^model_reasoning_effort\s*=/.test(args[i + 1])) {
      i += 1;
      continue;
    }
    cleaned.push(arg);
  }
  return cleaned;
}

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
  } else if (profile.provider === 'agy') {
    // Strip legacy placeholder "run" subcommand from older saved profiles
    if (args[0] === 'run') args.shift();
    const hasFormat =
      args.includes('--output-format') || args.some((arg) => arg.startsWith('--output-format='));
    if (!hasFormat) {
      args.push('--output-format', 'stream-json');
    }
    const hasPermissionMode =
      args.includes('--dangerously-skip-permissions') ||
      args.includes('--mode') ||
      args.some((arg) => arg.startsWith('--mode='));
    if (!hasPermissionMode) {
      args.push('--dangerously-skip-permissions');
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
