import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino, { type Logger } from 'pino';

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function resolveLogsDir(): string {
  if (process.env.AGENTHUB_DATA_DIR?.trim()) {
    return path.join(process.env.AGENTHUB_DATA_DIR.trim(), 'logs');
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AgentHub', 'logs');
  }
  return path.join(os.homedir(), '.local', 'share', 'agenthub', 'logs');
}

function createRotatingStream(filePath: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return {
    write(msg: string) {
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size >= MAX_LOG_BYTES) {
          const backup = `${filePath}.1`;
          if (fs.existsSync(backup)) fs.rmSync(backup, { force: true });
          fs.renameSync(filePath, backup);
        }
        fs.appendFileSync(filePath, msg, 'utf8');
      } catch {
        // Never crash daemon on log write failure
      }
    },
  };
}

export const REDACT_PATHS = [
  'authorization',
  'headers.authorization',
  'req.headers.authorization',
  'token',
  'refreshToken',
  'localAdminToken',
  'agentToken',
  'shellToken',
  'shellPin',
  'pin',
  'password',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AGENTHUB_AGENT_TOKEN',
  '*.token',
  '*.refreshToken',
  '*.authorization',
  '*.pin',
  '*.shellPin',
];

export function createDaemonLogger(logFilePath?: string): Logger {
  const target = logFilePath ?? path.join(resolveLogsDir(), 'daemon-structured.log');
  return pino(
    {
      level: process.env.AGENTHUB_LOG_LEVEL || 'info',
      redact: {
        paths: REDACT_PATHS,
        censor: '[REDACTED]',
      },
      base: { service: 'agenthub-daemon', pid: process.pid },
    },
    createRotatingStream(target),
  );
}
