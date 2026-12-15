import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { windowsSystemTool } from './process-tree.js';

const runFile = promisify(execFile);
const options = { timeout: 5000, windowsHide: true } as const;

// Bind a saved PID to its OS creation time. Unix executors must still be
// group leaders before it is safe to signal their negative PID.
export async function readProcessIdentity(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0xffffffff) return;
  try {
    if (process.platform === 'win32') {
      const powershell = windowsSystemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
      const { stdout } = await runFile(powershell, [
        '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; ` +
        "if ($p.Path) { '{0}:{1}' -f $p.StartTime.ToUniversalTime().Ticks, $p.Path }",
      ], options);
      const identity = stdout.trim();
      if (identity) return `win32:${identity}`;
    }

    if (process.platform === 'linux') {
      const stat = fs.readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
      // Skip pid and the parenthesized comm field, which can contain spaces or ')'.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const [state, , group] = fields;
      const started = fields[19];
      if (state === 'Z' || Number(group) !== pid || !started) return;
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return `linux:${boot}:${started}`;
    }

    if (process.platform === 'darwin') {
      const { stdout } = await runFile('/bin/ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart=', '-o', 'comm='], {
        ...options,
        env: { LC_ALL: 'C', TZ: 'UTC' },
      });
      const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
      if (match && Number(match[1]) === pid) return `darwin:${match[2]}`;
    }
  } catch {
    // Exited or inaccessible. Recovery must skip PIDs without a verified identity.
  }
}
