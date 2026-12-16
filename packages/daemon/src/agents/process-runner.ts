import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import type { TaskProcessInfo } from '@agenthub/shared';
import { createPromptDirectory, removePromptDirectory } from './prompt-file.js';
import { readProcessIdentity } from './process-identity.js';
import { spawnExecutable } from './executable.js';
import { terminateProcessTree } from './process-tree.js';
import { CommandInvocation } from './adapters.js';

export interface ProcessCallbacks {
  onSpawn?: (info: TaskProcessInfo) => void;
  onStdout: (line: string) => void;
  onStderr: (line: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (err: Error) => void;
}

export interface RunningProcessHandle {
  taskId: string;
  writeInput: (input: string) => boolean;
  kill: () => Promise<number | null>;
}

export interface AgentProcessRunner {
  spawnTask(
    taskId: string,
    invocation: CommandInvocation,
    callbacks: ProcessCallbacks,
  ): RunningProcessHandle;
  sendInput(taskId: string, input: string): boolean;
  killTask(taskId: string): Promise<number | null>;
  hasRunning(taskId: string): boolean;
}

interface ActiveProcess {
  child: ChildProcess;
  closed: Promise<void>;
  exitSeen: boolean;
  stopping?: Promise<number | null>;
}

function readLines(stream: Readable | null, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const consume = (text: string) => {
    const lines = (pending + text).split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const line of lines) onLine(stripVTControlCharacters(line));
  };
  stream?.on('data', (chunk: Buffer) => consume(decoder.write(chunk)));
  return () => {
    consume(decoder.end());
    if (pending) onLine(stripVTControlCharacters(pending));
  };
}

export class LocalProcessRunner implements AgentProcessRunner {
  private processes = new Map<string, ActiveProcess>();

  spawnTask(
    taskId: string,
    invocation: CommandInvocation,
    callbacks: ProcessCallbacks,
  ): RunningProcessHandle {
    if (this.processes.has(taskId)) throw new Error(`Task ${taskId} đã có tiến trình đang chạy.`);
    let promptDir: string | undefined;
    const cleanupPrompt = () => {
      if (!promptDir) return;
      try {
        removePromptDirectory(promptDir);
      } catch (error) {
        callbacks.onError(error as Error);
      }
    };

    let child: ChildProcess;
    try {
      let args = invocation.args;
      if (invocation.promptFile !== undefined) {
        promptDir = createPromptDirectory();
        const promptPath = path.join(promptDir, 'prompt.txt');
        fs.writeFileSync(promptPath, invocation.promptFile, { encoding: 'utf8', mode: 0o600 });
        args = args.map((arg) => arg === '{promptFile}' ? promptPath : arg);
      }
      child = spawnExecutable(invocation.command, args, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdio: [invocation.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      cleanupPrompt();
      throw error;
    }
    child.stdin?.on('error', callbacks.onError);
    child.stdin?.end(invocation.stdin, 'utf8');

    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    const active: ActiveProcess = { child, closed, exitSeen: false };
    this.processes.set(taskId, active);

    child.once('spawn', () => {
      if (!child.pid || !callbacks.onSpawn) return;
      const info: TaskProcessInfo = {
        pid: child.pid,
        startedAt: new Date().toISOString(),
        ...(promptDir ? { promptDirectory: promptDir } : {}),
      };
      callbacks.onSpawn(info);
      void readProcessIdentity(child.pid).then((identity) => {
        if (identity && !active.exitSeen) callbacks.onSpawn?.({ ...info, identity });
      });
    });

    child.once('exit', () => { active.exitSeen = true; });

    const flushStdout = readLines(child.stdout, callbacks.onStdout);
    const flushStderr = readLines(child.stderr, callbacks.onStderr);

    child.on('error', callbacks.onError);
    child.once('close', (code, signal) => {
      active.exitSeen = true;
      markClosed();
      const finish = () => {
        cleanupPrompt();
        flushStdout();
        flushStderr();
        this.processes.delete(taskId);
        callbacks.onExit(code, signal);
      };
      if (active.stopping) {
        void active.stopping.then(finish, finish);
      } else {
        finish();
      }
    });

    return {
      taskId,
      writeInput: (input: string) => this.sendInput(taskId, input),
      kill: () => this.killTask(taskId),
    };
  }

  sendInput(taskId: string, input: string): boolean {
    const stdin = this.processes.get(taskId)?.child.stdin;
    if (!stdin?.writable || stdin.writableEnded) return false;
    stdin.write(input);
    return true;
  }

  async killTask(taskId: string): Promise<number | null> {
    const active = this.processes.get(taskId);
    if (!active) return null;
    if (active.stopping) return active.stopping;
    const pid = active.child.pid;
    if (!pid || (process.platform === 'win32' && active.exitSeen)) {
      await this.waitForClose(active);
      return null;
    }
    active.stopping = this.stop(active, pid);
    return active.stopping;
  }

  private async stop(active: ActiveProcess, pid: number): Promise<number> {
    await terminateProcessTree(pid);
    // On Windows, grandchild processes can occasionally keep inherited stdio pipes open
    // briefly after the process tree is terminated; destroy pipes if close hasn't fired promptly.
    const destroyPipes = () => {
      active.child.stdin?.destroy();
      active.child.stdout?.destroy();
      active.child.stderr?.destroy();
    };
    const pipeTimer = setTimeout(destroyPipes, 1200);
    try {
      await this.waitForClose(active);
    } catch (err) {
      destroyPipes();
      if (!active.exitSeen) throw err;
    } finally {
      clearTimeout(pipeTimer);
    }
    return pid;
  }

  private async waitForClose(active: ActiveProcess): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Chưa nhận được sự kiện close cho PID ${active.child.pid}.`));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  hasRunning(taskId: string): boolean {
    return this.processes.has(taskId);
  }
}
