import { ChildProcess, spawn } from 'node:child_process';
import { CommandInvocation } from './adapters.js';

export interface ProcessCallbacks {
  onStdout: (line: string) => void;
  onStderr: (line: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (err: Error) => void;
}

export interface RunningProcessHandle {
  taskId: string;
  writeInput: (input: string) => boolean;
  kill: () => void;
}

export interface AgentProcessRunner {
  spawnTask(
    taskId: string,
    invocation: CommandInvocation,
    callbacks: ProcessCallbacks,
  ): RunningProcessHandle;
  sendInput(taskId: string, input: string): boolean;
  killTask(taskId: string): boolean;
  killAll(): string[];
  hasRunning(taskId: string): boolean;
}

export class LocalProcessRunner implements AgentProcessRunner {
  private processes = new Map<string, ChildProcess>();

  spawnTask(
    taskId: string,
    invocation: CommandInvocation,
    callbacks: ProcessCallbacks,
  ): RunningProcessHandle {
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.processes.set(taskId, child);

    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        callbacks.onStdout(line);
      }
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        callbacks.onStderr(line);
      }
    });

    child.on('error', (err) => {
      this.processes.delete(taskId);
      callbacks.onError(err);
    });

    child.on('close', (code, signal) => {
      if (stdoutBuf.length > 0) callbacks.onStdout(stdoutBuf);
      if (stderrBuf.length > 0) callbacks.onStderr(stderrBuf);
      this.processes.delete(taskId);
      callbacks.onExit(code, signal);
    });

    return {
      taskId,
      writeInput: (input: string) => this.sendInput(taskId, input),
      kill: () => {
        this.killTask(taskId);
      },
    };
  }

  sendInput(taskId: string, input: string): boolean {
    const child = this.processes.get(taskId);
    if (!child || !child.stdin || child.killed) return false;
    child.stdin.write(input);
    return true;
  }

  killTask(taskId: string): boolean {
    const child = this.processes.get(taskId);
    if (!child) return false;
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 1500).unref?.();
    } catch {
      // ignore
    }
    this.processes.delete(taskId);
    return true;
  }

  killAll(): string[] {
    const ids = Array.from(this.processes.keys());
    for (const id of ids) {
      this.killTask(id);
    }
    return ids;
  }

  hasRunning(taskId: string): boolean {
    return this.processes.has(taskId);
  }
}
