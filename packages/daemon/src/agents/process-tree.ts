import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const GRACE_MS = 5000;

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export function windowsSystemTool(...parts: string[]): string {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new Error('Thiếu đường dẫn SystemRoot của Windows.');
  return path.join(root, 'System32', ...parts);
}

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export async function terminateProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await runFile(windowsSystemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
        timeout: GRACE_MS,
        windowsHide: true,
      });
    } catch (error) {
      if (!pidGone(pid)) throw error;
    }
    return;
  }

  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = performance.now() + GRACE_MS;
  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) {
      signalGroup(pid, 'SIGKILL');
      return;
    }
    await delay(50);
  }
}
