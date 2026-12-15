import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentHubDatabase } from '../src/db/database.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import { AgentProcessRunner, ProcessCallbacks } from '../src/agents/process-runner.js';
import { GitWorktreeManager } from '../src/git/worktree-manager.js';
import { HybridQuotaEngine, ProbeCommandExecutor } from '../src/quota/quota-engine.js';
import { CriticEvaluator, LeadOrchestrator } from '../src/orchestrator/lead-orchestrator.js';
import { LocalMcpServer } from '../src/orchestrator/mcp-server.js';

class MockProcessRunner implements AgentProcessRunner {
  public spawned: Array<{ taskId: string; command: string; args: string[] }> = [];
  public inputs: Array<{ taskId: string; input: string }> = [];
  public killed: string[] = [];

  spawnTask(
    taskId: string,
    invocation: { command: string; args: string[]; env: Record<string, string>; cwd: string },
    callbacks: ProcessCallbacks,
  ) {
    this.spawned.push({ taskId, command: invocation.command, args: invocation.args });
    setTimeout(() => {
      callbacks.onStdout(
        JSON.stringify({
          type: 'result',
          usage: { input_tokens: 1500, cache_read_input_tokens: 500, output_tokens: 300 },
          total_cost_usd: 0.05,
        }),
      );
      callbacks.onExit(0, null);
    }, 10);
    return {
      taskId,
      writeInput: (input: string) => {
        this.inputs.push({ taskId, input });
        return true;
      },
      kill: async () => {
        this.killed.push(taskId);
        return null;
      },
    };
  }

  sendInput(taskId: string, input: string): boolean {
    this.inputs.push({ taskId, input });
    return true;
  }

  async killTask(taskId: string): Promise<number | null> {
    this.killed.push(taskId);
    return null;
  }

  hasRunning(): boolean {
    return false;
  }
}

async function waitForTaskDone(
  orchestrator: LeadOrchestrator,
  taskId: string,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = orchestrator.getTaskStatus(taskId);
    if (t && ['completed', 'failed', 'killed', 'rejected'].includes(t.status)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}

describe('Lead Agent MCP Orchestrator & Autonomy Modes', () => {
  let db: AgentHubDatabase;
  let pool: CodexPoolManager;
  let quota: HybridQuotaEngine;
  let worktrees: GitWorktreeManager;
  let runner: MockProcessRunner;

  const mockProbe: ProbeCommandExecutor = async () => ({
    stdout: '5h limit: 25% used resets in 4h',
    stderr: '',
    exitCode: 0,
  });

  beforeEach(async () => {
    db = await AgentHubDatabase.create(null);
    pool = new CodexPoolManager(db);
    quota = new HybridQuotaEngine(db, pool, mockProbe);
    worktrees = new GitWorktreeManager();
    runner = new MockProcessRunner();
  });

  afterEach(() => {
    db.close();
  });

  it('exposes all 7 required MCP tools via JSON-RPC 2.0', async () => {
    const orchestrator = new LeadOrchestrator(db, pool, quota, worktrees, runner);
    const mcp = new LocalMcpServer(orchestrator);

    const res = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (res.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(tools).toEqual([
      'list_agents_and_quota',
      'dispatch_task',
      'get_task_status',
      'read_task_diff',
      'send_followup',
      'ask_critic',
      'request_approval',
    ]);
  });

  it('strictly blocks dispatch_task in advisory mode', async () => {
    const settings = db.getSettings();
    db.saveSettings({ ...settings, autonomyMode: 'advisory' });

    const orchestrator = new LeadOrchestrator(db, pool, quota, worktrees, runner);
    const mcp = new LocalMcpServer(orchestrator);

    const rpcRes = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dispatch_task',
        arguments: { title: 'Refactor auth', prompt: 'Refactor auth middleware' },
      },
    });
    const payload = (rpcRes.result as { structuredContent: { status: string } }).structuredContent;
    expect(payload.status).toBe('blocked');
    expect(runner.spawned.length).toBe(0);
  });

  it('requires user approval in supervised mode before executing', async () => {
    const settings = db.getSettings();
    db.saveSettings({ ...settings, autonomyMode: 'supervised', allowedWorkspaceRoots: [os.tmpdir()] });

    const orchestrator = new LeadOrchestrator(db, pool, quota, worktrees, runner);
    const dispatch = await orchestrator.dispatchTask({
      title: 'Fix CSS layout',
      prompt: 'Fix mobile nav spacing',
      repoPath: os.tmpdir(),
    });

    expect(dispatch.status).toBe('pending_approval');
    expect(dispatch.approval?.status).toBe('pending');
    expect(runner.spawned.length).toBe(0);

    // User approves -> execution starts and completes
    await orchestrator.resolveApproval(dispatch.approval!.id, 'approved');
    await waitForTaskDone(orchestrator, dispatch.task!.id);

    expect(runner.spawned.length).toBe(1);
    const finished = orchestrator.getTaskStatus(dispatch.task!.id)!;
    expect(finished.status).toBe('completed');
    expect(finished.quotaDelta).not.toBeNull();
  });

  it('enforces maxHandoffLoops ceiling in autonomous mode with Executor -> Critic -> Fix loop', async () => {
    const settings = db.getSettings();
    db.saveSettings({ ...settings, autonomyMode: 'autonomous', maxHandoffLoops: 3, allowedWorkspaceRoots: [os.tmpdir()] });

    let criticCalls = 0;
    const strictCritic: CriticEvaluator = async (criticProfile, task) => {
      criticCalls += 1;
      return {
        criticAgentId: criticProfile.id,
        verdict: 'request_changes',
        summary: `Vòng ${criticCalls}: còn thiếu unit test.`,
        issues: ['Add missing edge-case test'],
        loopNumber: task.handoffLoop,
        reviewedAt: new Date().toISOString(),
      };
    };

    const orchestrator = new LeadOrchestrator(
      db,
      pool,
      quota,
      worktrees,
      runner,
      () => {},
      strictCritic,
    );

    const dispatch = await orchestrator.dispatchTask({
      title: 'Autonomous loop test',
      prompt: 'Implement feature X',
      repoPath: os.tmpdir(),
    });
    expect(dispatch.status).toBe('dispatched');

    await waitForTaskDone(orchestrator, dispatch.task!.id);

    // Must stop strictly at maxHandoffLoops = 3
    expect(runner.spawned.length).toBe(3);
    expect(criticCalls).toBe(3);
    const finalTask = orchestrator.getTaskStatus(dispatch.task!.id)!;
    expect(finalTask.handoffLoop).toBe(3);
    expect(finalTask.criticReviews.length).toBe(3);
  });
});
