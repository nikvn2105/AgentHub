import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfiles, resolveCodexHomePath, type AgentProfile, type TaskProcessInfo, type TaskRecord } from '@agenthub/shared';
import { buildIsolatedEnv, buildTaskInvocation } from '../src/agents/adapters.js';
import { createPromptDirectory } from '../src/agents/prompt-file.js';
import { LocalProcessRunner } from '../src/agents/process-runner.js';
import { AgentHubDatabase } from '../src/db/database.js';
import { isAllowedCliCommand } from '../src/security/validation.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

const onWindows = process.platform === 'win32';
const fixtures = fileURLToPath(new URL('./fixtures/process/', import.meta.url));
const prompt = '" % ^ Tiếng Việt\n'.padEnd(100_000, 'x');
const sha256 = createHash('sha256').update(prompt).digest('hex');

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

describe('Local CLI process lifecycle', () => {
  let cwd: string;
  let runner: LocalProcessRunner;
  let profile: AgentProfile;
  let server: AgentHubServerContext | undefined;
  let db: AgentHubDatabase | undefined;
  let startedTasks: string[];
  let orphanedPromptDir: string | undefined;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub Tiếng Việt '));
    for (const entry of fs.readdirSync(fixtures)) {
      fs.copyFileSync(path.join(fixtures, entry), path.join(cwd, entry));
    }
    if (!onWindows) fs.chmodSync(path.join(cwd, 'fake-codex'), 0o755);
    runner = new LocalProcessRunner();
    startedTasks = [];
    const codex = createDefaultProfiles()[0];
    profile = {
      ...codex,
      codexHome: path.join(cwd, 'home'),
      cliCommand: 'fake-codex',
      env: {
        PATH: [cwd, path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
        ...(onWindows ? { PATHEXT: '.EXE;.CMD' } : {}),
      },
    };
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await Promise.allSettled(startedTasks.map((id) => runner.killTask(id)));
    db?.close();
    db = undefined;
    fs.rmSync(cwd, { recursive: true, force: true });
    if (orphanedPromptDir) fs.rmSync(orphanedPromptDir, { recursive: true, force: true });
    orphanedPromptDir = undefined;
  });

  function launch(id: string, overrides: Partial<AgentProfile> = {}) {
    const invocation = buildTaskInvocation({ ...profile, ...overrides }, prompt, cwd, {
      ...process.env,
      OPENAI_API_KEY: 'must-not-inherit',
    });
    const stdout: Array<Record<string, unknown>> = [];
    const stderr: string[] = [];
    const errors: Error[] = [];
    let processInfo: TaskProcessInfo | undefined;
    let resolveExit!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExit = resolve;
    });
    const handle = runner.spawnTask(id, invocation, {
      onSpawn: (info) => { processInfo = info; },
      onStdout: (line) => stdout.push(JSON.parse(line) as Record<string, unknown>),
      onStderr: (line) => stderr.push(line),
      onError: (error) => errors.push(error),
      onExit: (code, signal) => resolveExit({ code, signal }),
    });
    startedTasks.push(id);
    return { stdout, stderr, errors, exit, handle, processInfo: () => processInfo };
  }

  it('runs by name and preserves long stdin, UTF-8 across chunks, ANSI-free JSONL, and key isolation', async () => {
    const execution = launch('by-name');
    expect(execution.handle.writeInput('extra input')).toBe(false);
    expect(await execution.exit).toEqual({ code: 0, signal: null });
    expect(execution.errors).toEqual([]);
    expect(execution.stdout).toEqual([{
      type: 'result',
      text: 'Tiếng Việt',
      sha256,
      key: null,
      shim: null,
      args: ['exec', '--json', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-'],
    }]);
    expect(execution.stderr).toEqual(['Tiếng Việt']);
  });

  it('runs an absolute CLI path with spaces and Vietnamese characters', async () => {
    const cli = path.join(cwd, onWindows ? 'fake-codex.cmd' : 'fake-codex');
    const execution = launch('absolute', { cliCommand: cli });
    expect((await execution.exit).code).toBe(0);
    expect(execution.stdout[0].sha256).toBe(sha256);
    expect(isAllowedCliCommand(path.join(cwd, onWindows ? 'codex.cmd' : 'codex'))).toBe(true);
    expect(isAllowedCliCommand(path.join(cwd, 'sh'))).toBe(false);
    expect(isAllowedCliCommand('codex --version')).toBe(false);
    expect(isAllowedCliCommand('C:codex')).toBe(false);
    expect(isAllowedCliCommand(path.join('relative path', 'codex'))).toBe(false);
  });

  it.runIf(onWindows)('uses cross-spawn for a non-npm batch wrapper with the prompt on stdin', async () => {
    const execution = launch('fallback', { cliCommand: path.join(cwd, 'fallback-codex.cmd') });
    expect((await execution.exit).code).toBe(0);
    expect(execution.stdout[0]).toMatchObject({ sha256, shim: 'fallback' });
  });

  it('uses and cleans up a private prompt file when requested by a profile', async () => {
    const execution = launch('file', {
      provider: 'agy',
      promptInput: 'file',
      cliArgs: ['--file', '{promptFile}'],
    });
    expect((await execution.exit).code).toBe(0);
    const result = execution.stdout[0];
    expect(result.sha256).toBe(sha256);
    const [, file] = result.args as string[];
    expect(path.basename(file)).toBe('prompt.txt');
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it('uses documented flags for existing profiles and allows only explicitly configured credentials', () => {
    const [codex, , , , , agy, claude] = createDefaultProfiles();
    const existingCodex = buildTaskInvocation({ ...codex, cliArgs: ['exec', '--full-auto'] }, prompt, cwd);
    expect(existingCodex.args).toEqual(['exec', '--json', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-']);
    const existingClaude = buildTaskInvocation({
      ...claude,
      cliArgs: ['--print', '--output-format', 'stream-json'],
    }, prompt, cwd);
    expect(existingClaude.args).toEqual(['--print', '--output-format', 'stream-json', '--verbose']);
    expect(existingClaude.stdin).toBe(prompt);
    expect(buildTaskInvocation(agy, prompt, cwd).args).toEqual([
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);
    expect(buildTaskInvocation({ ...agy, cliArgs: ['run'], promptInput: undefined }, prompt, cwd).args).toEqual([
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);
    expect(buildTaskInvocation({ ...agy, promptInput: 'stdin' }, prompt, cwd).stdin).toBe(prompt);
    const env = buildIsolatedEnv({ ...codex, env: { OPENAI_API_KEY: 'explicit' } }, {
      PATH: 'agent-path',
      AGENTHUB_AGENT_TOKEN: 'scoped-agent-token',
      OPENAI_API_KEY: 'inherited',
      ANTHROPIC_API_KEY: 'inherited',
      UNRELATED_SECRET: 'inherited',
    });
    expect(env).toMatchObject({
      PATH: 'agent-path',
      CODEX_HOME: codex.codexHome,
      OPENAI_API_KEY: 'explicit',
      AGENTHUB_AGENT_TOKEN: 'scoped-agent-token',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    });
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).not.toHaveProperty('UNRELATED_SECRET');
  });

  it('uses real profile home directories and rejects a relative LOCALAPPDATA', () => {
    expect(resolveCodexHomePath('codex-1', 'win32', {
      LOCALAPPDATA: 'D:\\Người dùng\\Local',
    })).toBe('D:\\Người dùng\\Local\\AgentHub\\profiles\\codex-1');
    expect(resolveCodexHomePath('codex-1', 'win32', {
      USERPROFILE: 'D:\\Người dùng',
    })).toBe('D:\\Người dùng\\AppData\\Local\\AgentHub\\profiles\\codex-1');
    expect(() => resolveCodexHomePath('codex-1', 'win32', { LOCALAPPDATA: 'relative' })).toThrow(/LOCALAPPDATA/);
  });

  it('returns stopped root PIDs from the Kill Switch and kills their children before marking tasks killed', async () => {
    server = await createAgentHubServer({
      processRunner: runner,
      startWatcher: false,
      probeExecutor: async () => ({ stdout: '5h limit: 10% used resets in 4h', stderr: '', exitCode: 0 }),
    });
    const statusAtExit: Array<TaskRecord['status'] | undefined> = [];
    const spawnTask = runner.spawnTask.bind(runner);
    vi.spyOn(runner, 'spawnTask').mockImplementation((id, invocation, callbacks) =>
      spawnTask(id, invocation, {
        ...callbacks,
        onExit: (code, signal) => {
          statusAtExit.push(server!.db.getTask(id)?.status);
          callbacks.onExit(code, signal);
        },
      }),
    );
    server.db.upsertProfile({ ...profile, cliArgs: ['exec', '--hold'] });
    server.db.saveSettings({
      ...server.db.getSettings(),
      allowedWorkspaceRoots: [cwd],
      maxConcurrentPerAccount: 2,
    });
    const tasks: Array<{ id: string; pid: number; childPid: number }> = [];
    for (let index = 0; index < 2; index++) {
      const dispatch = await server.orchestrator.dispatchTask({
        title: `Task ${index}`,
        prompt,
        repoPath: cwd,
        executorTarget: profile.id,
      });
      expect(dispatch.status).toBe('pending_approval');
      const approval = await server.orchestrator.resolveApproval(dispatch.approval!.id, 'approved');
      const id = approval.task!.id;
      await vi.waitFor(() => {
        server!.orchestrator.flushLogs();
        const task = server!.db.getTask(id)!;
        const { logs } = server!.db.getTaskLogs(id, 0, 50);
        const child = logs.find((log) => log.stream === 'stdout' && log.text.startsWith('{"childPid":'));
        expect(child).toBeDefined();
        tasks.push({ id, pid: task.process!.pid, childPid: JSON.parse(child!.text).childPid });
      }, { timeout: 7000 });
    }

    server.server.listen(0, '127.0.0.1');
    await once(server.server, 'listening');
    const { port } = server.server.address() as AddressInfo;
    const response = fetch(`http://127.0.0.1:${port}/api/kill-switch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.localAdminToken}` },
    });
    for (const { id, pid, childPid } of tasks) {
      expect(pidAlive(pid)).toBe(true);
      expect(pidAlive(childPid)).toBe(true);
      expect(runner.hasRunning(id)).toBe(true);
      expect(server.db.getTask(id)?.status).toBe('running');
    }
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      ok: true,
      killedTaskIds: tasks.map(({ id }) => id),
      killedPids: tasks.map(({ pid }) => pid),
      failedTaskIds: [],
    });
    expect(statusAtExit).toEqual(['running', 'running']);
    for (const { id, pid, childPid } of tasks) {
      await vi.waitFor(() => expect(pidAlive(childPid)).toBe(false));
      expect(pidAlive(pid)).toBe(false);
      expect(runner.hasRunning(id)).toBe(false);
      expect(server.db.getTask(id)?.status).toBe('killed');
    }
  });

  it.skipIf(onWindows)('keeps the entry until actual close and escalates SIGTERM to SIGKILL', async () => {
    const execution = launch('escalate', { cliArgs: ['exec', '--hold', '--ignore-term'] });
    await vi.waitFor(() => expect(execution.stdout[1]?.childPid).toBeGreaterThan(1));
    const pid = execution.processInfo()!.pid;
    const stopping = execution.handle.kill();
    expect(runner.hasRunning('escalate')).toBe(true);
    expect(await stopping).toBe(pid);
    expect(await execution.exit).toEqual({ code: null, signal: 'SIGKILL' });
    expect(pidAlive(pid)).toBe(false);
    expect(pidAlive(execution.stdout[1].childPid as number)).toBe(false);
    expect(runner.hasRunning('escalate')).toBe(false);
  });

  it('marks stale tasks interrupted at startup and stops only a matching saved process tree', async () => {
    const live = launch('orphan', { cliArgs: ['exec', '--hold'] });
    const unrelated = launch('reused-pid', { cliArgs: ['exec', '--hold'] });
    await vi.waitFor(() => {
      expect(live.processInfo()?.identity).toBeDefined();
      expect(unrelated.processInfo()?.identity).toBeDefined();
      expect(live.stdout[1]?.childPid).toBeGreaterThan(1);
    }, { timeout: 7000 });
    const info = live.processInfo()!;
    const other = unrelated.processInfo()!;
    const dbPath = path.join(cwd, 'tasks.sqlite');
    db = await AgentHubDatabase.create(dbPath);
    db.upsertTask(staleTask('matched', cwd, info));
    db.upsertTask(staleTask('mismatch', cwd, { ...other, identity: 'different-process' }));
    db.upsertTask(staleTask('legacy', cwd));
    orphanedPromptDir = createPromptDirectory();
    fs.writeFileSync(path.join(orphanedPromptDir, 'prompt.txt'), prompt);
    db.upsertTask(staleTask('orphaned-file', cwd, {
      pid: other.pid,
      startedAt: other.startedAt,
      promptDirectory: orphanedPromptDir,
    }));
    db.upsertTask(staleTask('foreign-dir', cwd, {
      pid: other.pid,
      startedAt: other.startedAt,
      promptDirectory: cwd,
    }));
    db.close();
    db = undefined;

    server = await createAgentHubServer({
      dbPath,
      localTokenPath: path.join(cwd, 'local.token'),
      startWatcher: false,
    });
    expect(server.db.getTask('matched')).toMatchObject({ status: 'interrupted', process: info });
    expect(server.db.getTask('mismatch')?.status).toBe('interrupted');
    expect(server.db.getTask('legacy')?.status).toBe('interrupted');
    expect(server.db.getTask('orphaned-file')?.status).toBe('interrupted');
    expect(fs.existsSync(orphanedPromptDir)).toBe(false);
    expect(fs.existsSync(cwd)).toBe(true);
    await live.exit;
    expect(pidAlive(info.pid)).toBe(false);
    await vi.waitFor(() => expect(pidAlive(live.stdout[1].childPid as number)).toBe(false));
    expect(pidAlive(other.pid)).toBe(true);
  });
});

function staleTask(id: string, repoPath: string, process?: TaskProcessInfo): TaskRecord {
  const now = new Date().toISOString();
  return {
    id,
    process,
    repoPath,
    title: 'Stale task',
    prompt,
    status: 'running',
    autonomyMode: 'supervised',
    leadAgentId: 'claude',
    executorAgentId: 'codex-1',
    criticAgentId: null,
    worktreePath: null,
    branchName: null,
    handoffLoop: 1,
    maxHandoffLoops: 3,
    logs: [],
    diffText: '',
    criticReviews: [],
    quotaBefore: null,
    quotaLive: null,
    quotaAfter: null,
    quotaDelta: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}
