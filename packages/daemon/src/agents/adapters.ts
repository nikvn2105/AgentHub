import fs from 'node:fs';
import { AgentProfile } from '@agenthub/shared';

export interface CommandInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export function buildIsolatedEnv(
  profile: AgentProfile,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') {
      env[k] = v;
    }
  }
  if (profile.provider === 'codex' && profile.codexHome) {
    env.CODEX_HOME = profile.codexHome;
  }
  if (profile.env) {
    for (const [k, v] of Object.entries(profile.env)) {
      env[k] = v;
    }
  }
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
  const args = [...profile.cliArgs, prompt];
  return {
    command: profile.cliCommand,
    args,
    env,
    cwd,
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
