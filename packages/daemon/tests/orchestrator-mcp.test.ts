import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { toSpokenText, type AssistantAskResult } from '@agenthub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/database.js';
import { CodexPoolManager } from '../src/agents/codex-pool.js';
import {
  buildModelAndEffortArgs,
  resolveEffectiveModelAndEffort,
} from '../src/agents/adapters.js';
import { AgentProcessRunner, ProcessCallbacks } from '../src/agents/process-runner.js';
import { GitWorktreeManager } from '../src/git/worktree-manager.js';
import { HybridQuotaEngine } from '../src/quota/quota-engine.js';
import { CriticEvaluator, LeadOrchestrator } from '../src/orchestrator/lead-orchestrator.js';
import {
  extractTextAndSessionFromCliLine,
  LEAD_ADMIN_SYSTEM_PROMPT_VI,
  LEAD_SYSTEM_PROMPT_VI,
  runLeadChatViaCli,
} from '../src/orchestrator/lead-critic-cli.js';
import { TaskSemaphore } from '../src/orchestrator/task-semaphore.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

interface RecordedSpawn {
  taskId: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
}

class FakeCliRunner implements AgentProcessRunner {
  public spawned: RecordedSpawn[] = [];
  public inputs: Array<{ taskId: string; input: string }> = [];
  public killed: string[] = [];
  public responder?: (req: RecordedSpawn, callbacks: ProcessCallbacks) => void;
  private activeExits = new Map<string, () => void>();

  spawnTask(
    taskId: string,
    invocation: {
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd: string;
      stdin?: string;
    },
    callbacks: ProcessCallbacks,
  ) {
    const rec: RecordedSpawn = {
      taskId,
      command: invocation.command,
      args: invocation.args,
      env: invocation.env,
      stdin: invocation.stdin,
    };
    this.spawned.push(rec);

    let exited = false;
    const wrappedCallbacks: ProcessCallbacks = {
      ...callbacks,
      onExit: (code, signal) => {
        if (exited) return;
        exited = true;
        this.activeExits.delete(taskId);
        callbacks.onExit(code, signal);
      },
    };
    this.activeExits.set(taskId, () => wrappedCallbacks.onExit(1, 'SIGTERM'));

    if (this.responder) {
      this.responder(rec, wrappedCallbacks);
    } else {
      setTimeout(() => {
        if (exited) return;
        wrappedCallbacks.onStdout(
          JSON.stringify({
            type: 'result',
            session_id: 'sess-fake-001',
            result: 'Phản hồi mẫu từ fake CLI.',
            usage: { input_tokens: 1500, cache_read_input_tokens: 500, output_tokens: 300 },
            total_cost_usd: 0.05,
          }),
        );
        wrappedCallbacks.onExit(0, null);
      }, 10);
    }

    return {
      taskId,
      writeInput: (input: string) => {
        this.inputs.push({ taskId, input });
        return true;
      },
      kill: async () => {
        this.killed.push(taskId);
        this.activeExits.get(taskId)?.();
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
    this.activeExits.get(taskId)?.();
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

describe('MCP SDK Streamable HTTP, Lead/Critic CLI, Permissions & Hard Limits', () => {
  let tmpDir: string;
  let server: AgentHubServerContext | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@agenthub.local'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'AgentHub Test'], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startTestServer(runner = new FakeCliRunner(), criticEvaluator?: CriticEvaluator) {
    server = await createAgentHubServer({
      dbPath: null,
      localTokenPath: path.join(tmpDir, 'local.token'),
      processRunner: runner,
      criticEvaluator,
      startWatcher: false,
    });
    server.db.saveSettings({
      ...server.db.getSettings(),
      allowedWorkspaceRoots: [tmpDir],
    });
    server.server.listen(0, '127.0.0.1');
    await once(server.server, 'listening');
    const { port } = server.server.address() as AddressInfo;
    return {
      ctx: server,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      runner,
    };
  }

  function askAssistant(baseUrl: string, token: string, body: Record<string, unknown>) {
    return fetch(`${baseUrl}/api/assistant/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function finishLead(callbacks: ProcessCallbacks, text: string) {
    callbacks.onStdout(JSON.stringify({
      type: 'item.completed', item: { type: 'agent_message', text },
    }));
    callbacks.onExit(0, null);
  }

  it('creates the assistant conversation and returns each queued caller its own Lead reply', async () => {
    const { ctx, baseUrl, runner } = await startTestServer();
    const queued: ProcessCallbacks[] = [];
    runner.responder = (_req, callbacks) => { queued.push(callbacks); };
    ctx.db.saveSettings({ ...ctx.db.getSettings(), leadAgentId: 'codex-1' });
    vi.spyOn(ctx.quota, 'preCheck').mockRejectedValue(new Error('No quota probe in this test'));
    const handleChat = vi.spyOn(ctx.orchestrator, 'handleLeadChat');
    const first = askAssistant(baseUrl, ctx.localAdminToken, { text: '  Lượt một  ' });
    await vi.waitFor(() => expect(queued).toHaveLength(1));
    const second = askAssistant(baseUrl, ctx.localAdminToken, { text: 'Lượt hai', voice: false });
    try {
      await vi.waitFor(() => expect(handleChat).toHaveBeenCalledTimes(2));
      expect(queued).toHaveLength(1);
      expect(ctx.db.getConversation('assistant')?.title).toBe('Trợ lý giọng nói');
      expect(ctx.db.listChatMessages(10, undefined, 'assistant')[0]).toMatchObject({ content: 'Lượt một', source: 'voice' });
      // An uncorrelated question in this conversation must not settle either HTTP request.
      ctx.orchestrator.askUser([{ question: 'Câu hỏi cũ?', options: [{ label: 'Có' }, { label: 'Không' }] }], 'assistant');
      finishLead(queued[0], '**Đã xong lượt một.**');
      await vi.waitFor(() => expect(queued).toHaveLength(2));
      finishLead(queued[1], 'Đã xong lượt hai.');
      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const replies = await Promise.all(responses.map((response) => response.json() as Promise<AssistantAskResult>));
      expect(replies.map(({ reply, spokenReply, pending }) => ({ reply, spokenReply, pending }))).toEqual([
        { reply: '**Đã xong lượt một.**', spokenReply: 'Đã xong lượt một.', pending: false },
        { reply: 'Đã xong lượt hai.', spokenReply: 'Đã xong lượt hai.', pending: false },
      ]);
      for (const reply of replies) expect(ctx.db.getChatMessage(reply.messageId!)?.content).toBe(reply.reply);
      expect(runner.spawned[0].stdin).toContain('Chế độ trả lời bằng giọng nói');
      expect(runner.spawned[1].stdin).not.toContain('Chế độ trả lời bằng giọng nói');
    } finally {
      for (const callbacks of queued) callbacks.onExit(0, null);
    }
  });

  it('returns pending after the wait expires and saves the reply when Lead finishes', async () => {
    const { ctx, baseUrl, runner } = await startTestServer();
    ctx.db.saveSettings({ ...ctx.db.getSettings(), leadAgentId: 'codex-1' });
    vi.spyOn(ctx.quota, 'preCheck').mockRejectedValue(new Error('No quota probe in this test'));
    let complete: ProcessCallbacks | undefined;
    runner.responder = (_req, callbacks) => { complete = callbacks; };
    const response = await askAssistant(baseUrl, ctx.localAdminToken, { text: 'Chờ xử lý', waitMs: 1000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reply: '', spokenReply: 'Em vẫn đang xử lý, xong sẽ báo trong AgentHub.', messageId: null, pending: true,
    });
    await vi.waitFor(() => expect(complete).toBeDefined());
    finishLead(complete!, 'Đã xử lý xong.');
    await vi.waitFor(() => expect(ctx.db.listChatMessages(10, undefined, 'assistant')).toContainEqual(
      expect.objectContaining({ role: 'lead', content: 'Đã xử lý xong.' }),
    ));
  });

  it('returns the MCP question and options while its own Lead turn is still running', async () => {
    const { ctx, baseUrl, runner } = await startTestServer();
    ctx.db.saveSettings({ ...ctx.db.getSettings(), leadAgentId: 'codex-1' });
    vi.spyOn(ctx.quota, 'preCheck').mockRejectedValue(new Error('No quota probe in this test'));
    let complete: ProcessCallbacks | undefined;
    runner.responder = (_req, callbacks) => { complete = callbacks; };
    const response = askAssistant(baseUrl, ctx.localAdminToken, { text: 'Hỏi lại nếu cần', waitMs: 3000 });
    const client = new Client({ name: 'assistant-test', version: '1.0.0' });
    try {
      await vi.waitFor(() => expect(complete).toBeDefined());
      const urlArg = runner.spawned[0].args.find((arg) => arg.startsWith('mcp_servers.agenthub.url='))!;
      const url = new URL(JSON.parse(urlArg.slice(urlArg.indexOf('=') + 1)));
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${ctx.agentToken}` } },
      }));
      await client.callTool({ name: 'ask_user', arguments: {
        questions: [{ question: 'Anh muốn mở tệp nào?', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }],
      } });
      const result = await (await response).json() as AssistantAskResult;
      expect(result).toMatchObject({
        reply: 'Anh muốn mở tệp nào?', spokenReply: 'Anh muốn mở tệp nào? Anh chọn: A, B hay C?', pending: true,
      });
      expect(ctx.db.getChatMessage(result.messageId!)?.questions).toHaveLength(1);
      expect(ctx.orchestrator.getTaskStatus(runner.spawned[0].taskId)?.status).toBe('running');
    } finally {
      if (complete) finishLead(complete, 'Đang đợi câu trả lời.');
      await response;
      await client.close();
    }
  });

  it('applies chat RBAC and validates assistant input before creating a conversation', async () => {
    const { ctx, baseUrl } = await startTestServer();
    expect((await askAssistant(baseUrl, ctx.agentToken, { text: '/help' })).status).toBe(403);
    expect((await askAssistant(baseUrl, 'viewer', { text: '/help' })).status).toBe(401);
    for (const body of [{ text: '  ' }, { text: 'a'.repeat(2001) }, { text: '/help', waitMs: 999 }]) {
      expect((await askAssistant(baseUrl, ctx.localAdminToken, body)).status).toBe(400);
    }
    expect(ctx.db.getConversation('assistant')).toBeUndefined();
    const pairing = await ctx.auth.createPairingSession(baseUrl);
    const paired = ctx.auth.exchangePairingCode(pairing.code, 'Siri test', 'Shortcuts', '127.0.0.1');
    if (!paired.ok) throw new Error('Test pairing failed');
    const conversationId = ctx.db.defaultConversationId();
    const response = await askAssistant(baseUrl, paired.token, { text: '/help', conversationId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ pending: false, spokenReply: expect.stringContaining('/help') });
    expect(ctx.db.listChatMessages(10, undefined, conversationId)).toContainEqual(expect.objectContaining({ content: '/help', source: 'voice' }));
  });

  it('completes standard MCP SDK handshake (initialize -> 202 initialized -> ping -> tools/list -> tools/call) and enforces auth + Origin', async () => {
    const { ctx, mcpUrl, baseUrl } = await startTestServer();

    // 1. Missing token -> 401
    const unauth = await fetch(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(unauth.status).toBe(401);

    // 2. Foreign Origin -> 403
    const badOrigin = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.agentToken}`,
        Origin: 'https://attacker.example',
      },
      body: '{}',
    });
    expect(badOrigin.status).toBe(403);

    // 3. GET /mcp without session does NOT return 404 HTML
    const getNoSession = await fetch(mcpUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ctx.agentToken}` },
    });
    expect(getNoSession.status).not.toBe(404);
    expect(getNoSession.headers.get('content-type')).toContain('application/json');

    // 4. Raw initialize -> Mcp-Session-Id -> notifications/initialized returns 202 empty body
    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${ctx.agentToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'raw-test', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const notifRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${ctx.agentToken}`,
        'Mcp-Session-Id': sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe('');

    // 5. Full SDK Client handshake: connect -> ping -> listTools -> callTool
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: { Authorization: `Bearer ${ctx.agentToken}` },
      },
    });
    const client = new Client({ name: 'sdk-test-client', version: '1.0.0' });
    await client.connect(transport);
    await client.ping();

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'list_agents_and_quota',
      'dispatch_task',
      'ask_user',
      'get_task_status',
      'read_task_diff',
      'send_followup',
      'ask_critic',
      'request_approval',
      'apply_task_result',
      'send_chat_file',
      'update_project_memory',
    ]);

    const callRes = await client.callTool({ name: 'list_agents_and_quota', arguments: {} });
    expect(callRes.isError).toBeFalsy();
    await client.close();

    // 6. Agent token cannot modify settings -> 403
    const settingsMutate = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.agentToken}`,
      },
      body: JSON.stringify({ autonomyMode: 'autonomous' }),
    });
    expect(settingsMutate.status).toBe(403);
  });

  it('enforces autonomyMode permissions: advisory creates approvals (never executes), supervised requires approval', async () => {
    const { ctx, runner } = await startTestServer();

    // Advisory mode: dispatch_task & send_followup return approval request, never spawn
    ctx.db.saveSettings({ ...ctx.db.getSettings(), autonomyMode: 'advisory' });
    const advDispatch = await ctx.orchestrator.dispatchTask({
      title: 'Advisory refactor',
      prompt: 'Refactor auth',
      repoPath: tmpDir,
    });
    expect(advDispatch.status).toBe('pending_approval');
    expect(advDispatch.approval?.status).toBe('pending');
    expect(runner.spawned.length).toBe(0);

    const advFollowup = ctx.orchestrator.sendFollowup(advDispatch.task!.id, 'continue');
    expect(advFollowup.sent).toBe(false);
    expect(advFollowup.approval?.status).toBe('pending');

    // Supervised mode: creates approval, executes only after admin resolves approval
    ctx.db.saveSettings({ ...ctx.db.getSettings(), autonomyMode: 'supervised' });
    const supDispatch = await ctx.orchestrator.dispatchTask({
      title: 'Fix CSS',
      prompt: 'Fix mobile nav',
      repoPath: tmpDir,
    });
    expect(supDispatch.status).toBe('pending_approval');
    expect(runner.spawned.length).toBe(0);

    await ctx.orchestrator.resolveApproval(supDispatch.approval!.id, 'approved');
    await waitForTaskDone(ctx.orchestrator, supDispatch.task!.id);
    expect(runner.spawned.length).toBe(1);
    expect(ctx.orchestrator.getTaskStatus(supDispatch.task!.id)?.status).toBe('completed');
  });

  it('runs real Lead CLI session with MCP config & session resume, and handles malformed Critic JSON without looping', async () => {
    const runner = new FakeCliRunner();
    let criticAttempts = 0;

    runner.responder = (req, callbacks) => {
      setTimeout(() => {
        if (req.taskId.startsWith('lead_chat_')) {
          callbacks.onStdout(
            JSON.stringify({
              type: 'result',
              session_id: 'lead-sess-abc',
              result: 'Tôi đã phân tích yêu cầu và sẵn sàng giao việc qua MCP.',
            }),
          );
          callbacks.onExit(0, null);
        } else if (req.taskId.startsWith('critic_')) {
          criticAttempts += 1;
          // Emit intentionally malformed JSON on both attempts -> must stop cleanly with verdict 'comment'
          callbacks.onStdout('not valid json { broken');
          callbacks.onExit(0, null);
        } else {
          callbacks.onStdout(JSON.stringify({ type: 'result', result: 'Done' }));
          callbacks.onExit(0, null);
        }
      }, 10);
    };

    const { ctx } = await startTestServer(runner);
    ctx.db.saveSettings({ ...ctx.db.getSettings(), autonomyMode: 'autonomous', maxHandoffLoops: 3 });

    // 1. Lead chat turn 1: attaches --mcp-config & AGENTHUB_AGENT_TOKEN, saves session_id
    const turn1 = await ctx.orchestrator.handleLeadChat('Hãy xem giúp kiến trúc daemon');
    expect(turn1.leadMsg.content).toContain('phân tích yêu cầu');
    const firstLeadSpawn = runner.spawned.find((s) => s.taskId.startsWith('lead_chat_'))!;
    expect(firstLeadSpawn.args).toContain('--mcp-config');
    expect(firstLeadSpawn.args).toContain('--strict-mcp-config');
    expect(firstLeadSpawn.env.AGENTHUB_AGENT_TOKEN).toBe(ctx.agentToken);

    // 2. Lead chat turn 2: resumes with --resume lead-sess-abc
    await ctx.orchestrator.handleLeadChat('Tiếp tục bước 2');
    const leadSpawns = runner.spawned.filter((s) => s.taskId.startsWith('lead_chat_'));
    expect(leadSpawns).toHaveLength(2);
    expect(leadSpawns[1].args).toContain('--resume');
    expect(leadSpawns[1].args).toContain('lead-sess-abc');

    // 3. Autonomous task with malformed Critic JSON -> retries once (2 attempts), returns comment, does NOT loop executor!
    const execCountBefore = runner.spawned.filter((s) => s.taskId.startsWith('task_')).length;
    // Set critic to claude (has valid cliArgs)
    ctx.db.saveSettings({ ...ctx.db.getSettings(), criticAgentId: 'claude', criticSkipTrivial: false });
    const dispatched = await ctx.orchestrator.dispatchTask({
      title: 'Test bad critic json',
      prompt: 'Write helper',
      repoPath: tmpDir,
    });
    expect(dispatched.status).toBe('dispatched');
    await waitForTaskDone(ctx.orchestrator, dispatched.task!.id);

    const execCountAfter = runner.spawned.filter((s) => s.taskId.startsWith('task_')).length;
    expect(execCountAfter - execCountBefore).toBe(1); // Did NOT loop!
    expect(criticAttempts).toBe(2); // Initial + 1 retry
    const finished = ctx.orchestrator.getTaskStatus(dispatched.task!.id)!;
    expect(finished.criticReviews[0]?.verdict).toBe('comment');
  });

  it('enforces hard limits: clamps maxHandoffLoops=9999 to 5, rejects disallowed repoPath, stops repeated critic issues, and queues via semaphore', async () => {
    // 1. DB v4 migration clamps legacy maxHandoffLoops=9999 -> 5
    const dbPath = path.join(tmpDir, 'limits.sqlite');
    const raw: NodeDatabaseSync = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    const now = new Date().toISOString();
    raw
      .prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('schema_version', '3', now);
    raw
      .prepare('INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('hub_settings', JSON.stringify({ maxHandoffLoops: 9999 }), now);
    raw.close();

    const migrated = await AgentHubDatabase.create(dbPath);
    expect(migrated.getKv<number>('schema_version')).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated.getSettings().maxHandoffLoops).toBe(5);
    migrated.close();

    // 2. Disallowed repoPath is rejected
    const { ctx } = await startTestServer();
    await expect(
      ctx.orchestrator.dispatchTask({
        title: 'Escape workspace',
        prompt: 'Read outside',
        repoPath: path.dirname(tmpDir),
      }),
    ).rejects.toThrow(/allowedWorkspaceRoots/);

    // 3. Repeated identical Critic issue stops loop after 2 consecutive identical findings
    let criticCalls = 0;
    const repeatingCritic: CriticEvaluator = async (criticProfile, task) => {
      criticCalls += 1;
      return {
        criticAgentId: criticProfile.id,
        verdict: 'request_changes',
        summary: 'Same issue again',
        issues: [{ file: 'src/a.ts', line: 10, severity: 'high', message: 'Null check missing' }],
        loopNumber: task.handoffLoop,
        reviewedAt: new Date().toISOString(),
      };
    };
    const db = await AgentHubDatabase.create(null);
    db.saveSettings({
      ...db.getSettings(),
      autonomyMode: 'autonomous',
      maxHandoffLoops: 5,
      criticAgentId: 'claude',
      criticSkipTrivial: false,
      allowedWorkspaceRoots: [tmpDir],
    });
    const pool = new CodexPoolManager(db);
    const quota = new HybridQuotaEngine(db, pool);
    const runner = new FakeCliRunner();
    const orch = new LeadOrchestrator(
      db,
      pool,
      quota,
      new GitWorktreeManager(),
      runner,
      () => {},
      repeatingCritic,
    );
    const d = await orch.dispatchTask({ title: 'Loop stop', prompt: 'Do X', repoPath: tmpDir });
    await waitForTaskDone(orch, d.task!.id);
    expect(criticCalls).toBe(2); // Stopped on 2nd identical issue instead of burning all 5 loops!
    db.close();

    // 4. Concurrency semaphore queues 2nd task on same account when maxPerAccount=1
    const sem = new TaskSemaphore();
    const order: string[] = [];
    const release1 = await sem.acquire('codex-1', { maxGlobal: 3, maxPerAccount: 1 });
    order.push('start-1');
    const secondPromise = sem
      .acquire('codex-1', { maxGlobal: 3, maxPerAccount: 1 })
      .then((release2) => {
        order.push('start-2');
        release2();
      });
    expect(sem.getActiveCounts()).toEqual({ global: 1, queued: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start-1']); // 2nd task is still queued!
    release1();
    await secondPromise;
    expect(order).toEqual(['start-1', 'start-2']);
    expect(sem.getActiveCounts()).toEqual({ global: 0, queued: 0 });
  });

  it.each([true, false])('reconciles Claude deltas with the final text (assistant snapshot: %s)', async (hasAssistant) => {
    const db = await AgentHubDatabase.create(null);
    const leadProfile = db.getProfile('claude')!;
    db.close();
    const runner = new FakeCliRunner();
    const deltaLines = [
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Xin"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":" "}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"chào.\\n"}}}',
    ];
    const assistant = '{"type":"assistant","message":{"content":[{"type":"text","text":"Xin chào.\\nDòng cuối."}]}}';
    const result = '{"type":"result","session_id":"claude-session","result":"Xin chào.\\nDòng cuối."}';
    runner.responder = (_req, callbacks) => {
      for (const line of deltaLines) callbacks.onStdout(line);
      if (hasAssistant) callbacks.onStdout(assistant);
      callbacks.onStdout(result);
      callbacks.onExit(0, null);
    };

    const onStreamChunk = vi.fn();
    const onStdoutLine = vi.fn();
    const reply = await runLeadChatViaCli({
      leadProfile,
      userMessage: 'Xin chào',
      sessionId: null,
      mcpUrl: 'http://127.0.0.1/mcp',
      cwd: tmpDir,
      runner,
      onStreamChunk,
      onStdoutLine,
    });

    expect(runner.spawned[0].args).toContain('--include-partial-messages');
    expect(onStreamChunk.mock.calls.flat()).toEqual(['Xin', 'Xin ', 'Xin chào.\n', 'Xin chào.\nDòng cuối.']);
    expect(onStdoutLine.mock.calls.flat()).toEqual(hasAssistant ? [assistant, result] : [result]);
    expect(reply).toEqual({ reply: 'Xin chào.\nDòng cuối.', sessionId: 'claude-session' });
  });

  it('coalesces Lead broadcasts, flushes the final reply with the same ID, and skips Codex reasoning', async () => {
    expect(LEAD_SYSTEM_PROMPT_VI).toContain('dispatch_task');
    expect(LEAD_ADMIN_SYSTEM_PROMPT_VI).toContain('dispatch_task');
    expect(LEAD_SYSTEM_PROMPT_VI).toContain('`ask_user`');
    expect(LEAD_ADMIN_SYSTEM_PROMPT_VI).toContain('`ask_user`');
    expect(
      extractTextAndSessionFromCliLine(
        JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'internal thought' } }),
      ).text,
    ).toBeUndefined();
    expect(
      extractTextAndSessionFromCliLine(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Đã chia 2 task' } }),
      ).text,
    ).toBe('Đã chia 2 task');

    const db = await AgentHubDatabase.create(null);
    db.saveSettings({
      ...db.getSettings(),
      leadAgentId: 'codex-1',
      allowedWorkspaceRoots: [tmpDir],
    });
    const pool = new CodexPoolManager(db);
    const quota = new HybridQuotaEngine(db, pool);
    const runner = new FakeCliRunner();
    const spawned = new Promise<ProcessCallbacks>((resolve) => {
      runner.responder = (_req, callbacks) => resolve(callbacks);
    });

    const broadcastedChat: Array<{ id: string; content: string }> = [];
    const orch = new LeadOrchestrator(
      db,
      pool,
      quota,
      new GitWorktreeManager(),
      runner,
      (ev) => {
        if (ev.type === 'chat_message' && ev.message.role === 'lead') {
          broadcastedChat.push({ id: ev.message.id, content: ev.message.content });
        }
      },
    );

    vi.useFakeTimers();
    try {
      const turn = orch.handleLeadChat('Hãy sửa lỗi và chia việc');
      const callbacks = await spawned;
      const emit = (text: string) => callbacks.onStdout(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
      );
      callbacks.onStdout(
        JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'hidden thinking' } }),
      );
      emit('Bước 1: khảo sát.');
      emit('Bước 2: chia việc.');
      emit('Bước 3: giao việc.');
      const first = 'Bước 1: khảo sát.';
      const coalesced = `${first}\n\nBước 2: chia việc.\n\nBước 3: giao việc.`;
      vi.advanceTimersByTime(99);
      expect(broadcastedChat.map((message) => message.content)).toEqual([first]);
      vi.advanceTimersByTime(1);
      expect(broadcastedChat.map((message) => message.content)).toEqual([first, coalesced]);

      emit('Đã xong.');
      callbacks.onExit(0, null);
      const { leadMsg } = await turn;
      const final = `${coalesced}\n\nĐã xong.`;
      expect(leadMsg.content).toBe(final);
      vi.advanceTimersByTime(100);
      expect(broadcastedChat).toEqual([first, coalesced, final].map((content) => ({ id: leadMsg.id, content })));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('resolves priority models (gpt-6.2-sol, claude-opus-5-5, gemini-4-neon-high), builds exact CLI effort flags, and honors Lead proposals vs explicit overrides', async () => {
    expect(resolveEffectiveModelAndEffort('codex', 'auto', 'high')).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    expect(resolveEffectiveModelAndEffort('claude', 'auto', 'ultra')).toEqual({
      model: 'claude-opus-5-5',
      effort: 'max',
    });
    expect(resolveEffectiveModelAndEffort('agy', 'auto', 'xhigh')).toEqual({
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    });
    // Cross-provider mismatch falls back safely to priority model
    expect(resolveEffectiveModelAndEffort('codex', 'claude-opus-5-5', 'medium').model).toBe('gpt-6.2-sol');
    expect(buildModelAndEffortArgs('codex', 'gpt-6.2-sol', 'high')).toEqual([
      '-m',
      'gpt-6.2-sol',
      '-c',
      'model_reasoning_effort="high"',
    ]);
    expect(buildModelAndEffortArgs('claude', 'claude-opus-5-5', 'xhigh')).toEqual([
      '--model',
      'claude-opus-5-5',
      '--effort',
      'xhigh',
    ]);

    const { ctx } = await startTestServer();
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      autonomyMode: 'supervised',
      executorModel: 'auto',
      executorReasoningEffort: 'auto',
    });
    const proposed = await ctx.orchestrator.dispatchTask({
      title: 'Optimize road solver',
      prompt: 'Tune graph search',
      repoPath: tmpDir,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      modelReason: 'Thuật toán đồ thị phức tạp cần tư duy xhigh',
    });
    expect(proposed.task?.model).toBe('gpt-6.2-sol');
    expect(proposed.task?.reasoningEffort).toBe('xhigh');
    expect(proposed.approval?.payload.modelReason).toContain('xhigh');

    // Explicit user override in settings wins over Lead proposal
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      executorModel: 'gpt-6.3-astra',
      executorReasoningEffort: 'low',
    });
    const overridden = await ctx.orchestrator.dispatchTask({
      title: 'Quick doc fix',
      prompt: 'Fix typo',
      repoPath: tmpDir,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'max',
    });
    expect(overridden.task?.model).toBe('gpt-6.3-astra');
    expect(overridden.task?.reasoningEffort).toBe('low');
  });

  it('uses OpenAI-strict Critic schema, adds --dangerously-skip-permissions for headless agy, and surfaces CLI errors instead of empty JSON errors', async () => {
    const { CRITIC_JSON_SCHEMA, runCriticViaCli } = await import('../src/orchestrator/lead-critic-cli.js');
    const { buildTaskInvocation } = await import('../src/agents/adapters.js');

    // Every property in issues.items must be in required for OpenAI strict structured outputs
    const itemProps = Object.keys(CRITIC_JSON_SCHEMA.properties.issues.items.properties);
    expect(CRITIC_JSON_SCHEMA.properties.issues.items.required).toEqual(itemProps);

    const agyInv = buildTaskInvocation(
      {
        id: 'agy',
        name: 'AGY Agent',
        provider: 'agy',
        enabled: true,
        poolGroup: null,
        cliCommand: 'agy',
        cliArgs: ['--output-format', 'stream-json'],
        promptInput: 'stdin',
        quotaProbeCommand: '',
        cooldownUntil: null,
        cooldownReason: null,
        lastError: null,
      },
      'Review diff',
      tmpDir,
    );
    expect(agyInv.args).toContain('--dangerously-skip-permissions');

    // Nullable file/line from strict JSON schema normalize cleanly
    const runner = new FakeCliRunner();
    runner.responder = (_req, callbacks) => {
      setTimeout(() => {
        callbacks.onStdout(
          JSON.stringify({
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: JSON.stringify({
                verdict: 'request_changes',
                summary: 'Missing null guard',
                issues: [{ file: null, line: null, severity: 'medium', message: 'Check null input' }],
              }),
            },
          }),
        );
        callbacks.onExit(0, null);
      }, 5);
    };
    const codexProfile: AgentProfile = {
      id: 'codex-5',
      name: 'Codex #5',
      provider: 'codex',
      enabled: true,
      poolGroup: 'codex-pool',
      cliCommand: 'codex',
      cliArgs: ['exec', '--full-auto'],
      quotaProbeCommand: '',
      cooldownUntil: null,
      cooldownReason: null,
      lastError: null,
    };
    const fakeTask = {
      id: 'task_critic_test',
      title: 'Test task',
      prompt: 'Fix bug',
      status: 'completed' as const,
      repoPath: tmpDir,
      handoffLoop: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      logs: [],
      criticReviews: [],
    };
    const review = await runCriticViaCli({
      criticProfile: codexProfile,
      task: fakeTask,
      diffText: '+const x = 1;',
      recentLogs: [],
      runner,
      cwd: tmpDir,
    });
    expect(review.verdict).toBe('request_changes');
    expect(review.issues).toEqual([{ file: undefined, line: undefined, severity: 'medium', message: 'Check null input' }]);

    // Empty stdout + CLI turn.failed surfaces real error instead of "Unexpected end of JSON input"
    runner.responder = (_req, callbacks) => {
      setTimeout(() => {
        callbacks.onStdout(JSON.stringify({ type: 'turn.failed', error: { message: 'quota exceeded' } }));
        callbacks.onExit(1, null);
      }, 5);
    };
    const failedReview = await runCriticViaCli({
      criticProfile: codexProfile,
      task: fakeTask,
      diffText: '+const x = 1;',
      recentLogs: [],
      runner,
      cwd: tmpDir,
    });
    expect(failedReview.verdict).toBe('comment');
    expect(failedReview.summary).toContain('quota exceeded');
    expect(failedReview.summary).not.toContain('Unexpected end of JSON input');
  });

  it('automatically wakes Lead once after all parallel Lead-dispatched Executors finish and posts final review', async () => {
    const runner = new FakeCliRunner();
    const leadFollowupPrompts: string[] = [];
    let releaseTask2!: () => void;
    const task2Gate = new Promise<void>((r) => (releaseTask2 = r));

    runner.responder = (req, callbacks) => {
      if (req.taskId.startsWith('lead_chat_')) {
        leadFollowupPrompts.push(req.stdin ?? '');
        setTimeout(() => {
          callbacks.onStdout(
            JSON.stringify({
              type: 'result',
              session_id: 'lead-auto-sess',
              result: 'Đã kiểm tra đủ 2 nhánh Executor và tổng kết hoàn tất.',
            }),
          );
          callbacks.onExit(0, null);
        }, 10);
      } else if (req.stdin?.includes('Part 1')) {
        setTimeout(() => {
          callbacks.onStdout(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Part 1 done' } }));
          callbacks.onExit(0, null);
        }, 15);
      } else {
        void task2Gate.then(() => {
          callbacks.onStdout(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Part 2 done' } }));
          callbacks.onExit(0, null);
        });
      }
    };

    const { ctx } = await startTestServer(runner);
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      autonomyMode: 'autonomous',
      criticAgentId: null,
      maxConcurrentTasks: 3,
    });

    const [d1, d2] = await Promise.all([
      ctx.orchestrator.dispatchTask({
        title: 'Wave 1A',
        prompt: 'Implement Part 1',
        repoPath: tmpDir,
        notifyLeadOnComplete: true,
      }),
      ctx.orchestrator.dispatchTask({
        title: 'Wave 1B',
        prompt: 'Implement Part 2',
        repoPath: tmpDir,
        notifyLeadOnComplete: true,
      }),
    ]);

    // Wait for Part 1 to finish while Part 2 is still running -> Lead must NOT wake up yet
    await waitForTaskDone(ctx.orchestrator, d1.task!.id);
    await new Promise((r) => setTimeout(r, 120));
    expect(leadFollowupPrompts.length).toBe(0);

    // Release Part 2 -> once both finish, Lead automatically wakes up ONCE with both results
    releaseTask2();
    await waitForTaskDone(ctx.orchestrator, d2.task!.id);

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const msgs = ctx.db.listChatMessages(50);
      if (msgs.some((m) => m.content.includes('Đã kiểm tra đủ 2 nhánh Executor'))) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(leadFollowupPrompts.length).toBe(1);
    expect(leadFollowupPrompts[0]).toContain('Wave 1A');
    expect(leadFollowupPrompts[0]).toContain('Wave 1B');
    const chatMsgs = ctx.db.listChatMessages(50);
    expect(chatMsgs.some((m) => m.role === 'lead' && m.content.includes('Đã kiểm tra đủ 2 nhánh Executor'))).toBe(true);
    // Must not inject a fake user chat bubble
    expect(chatMsgs.filter((m) => m.role === 'user').length).toBe(0);
  });

  it('steers an active Lead chat turn without killing running Executor tasks', async () => {
    const runner = new FakeCliRunner();
    let releaseExec!: () => void;
    const execGate = new Promise<void>((r) => (releaseExec = r));
    let leadSpawnCount = 0;
    const leadPrompts: string[] = [];

    runner.responder = (req, callbacks) => {
      if (req.taskId.startsWith('lead_chat_')) {
        leadSpawnCount += 1;
        leadPrompts.push(req.stdin ?? '');
        if (leadSpawnCount === 1) {
          // Hold first Lead turn open until steer kills it
          callbacks.onStdout(
            JSON.stringify({
              type: 'item.completed',
              item: { type: 'agent_message', text: 'Đang phân tích hướng A...' },
            }),
          );
          return;
        }
        setTimeout(() => {
          callbacks.onStdout(
            JSON.stringify({
              type: 'result',
              session_id: 'lead-steered-sess',
              result: 'Đã chuyển hướng sang phương án B ngay lập tức.',
            }),
          );
          callbacks.onExit(0, null);
        }, 10);
      } else {
        void execGate.then(() => {
          callbacks.onStdout(
            JSON.stringify({
              type: 'item.completed',
              item: { type: 'agent_message', text: 'Executor completed' },
            }),
          );
          callbacks.onExit(0, null);
        });
      }
    };

    const { ctx } = await startTestServer(runner);
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      autonomyMode: 'autonomous',
      criticAgentId: null,
      maxConcurrentTasks: 3,
    });

    // Start a background Executor task
    const execDispatch = await ctx.orchestrator.dispatchTask({
      title: 'Background Executor',
      prompt: 'Keep working in background',
      repoPath: tmpDir,
      notifyLeadOnComplete: false,
    });
    const execTaskId = execDispatch.task!.id;

    // Start Lead turn 1 (will stay open until steered)
    const firstTurnPromise = ctx.orchestrator.handleLeadChat('Làm phương án A nhé');

    // Wait until both Executor and Lead turn 1 are spawned
    const waitStart = Date.now();
    while (Date.now() - waitStart < 3000) {
      const hasLead = runner.spawned.some((s) => s.taskId.startsWith('lead_chat_'));
      const hasExec = runner.spawned.some((s) => s.taskId === execTaskId);
      if (hasLead && hasExec) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const firstLeadTaskId = runner.spawned.find((s) => s.taskId.startsWith('lead_chat_'))!.taskId;

    // Steer Lead turn while it is running
    const steeredRes = await ctx.orchestrator.handleLeadChat(
      'Đổi hướng làm B thay vì A',
      undefined,
      [],
      { mode: 'steer' },
    );
    const firstTurnRes = await firstTurnPromise;

    expect(steeredRes.steered).toBe(true);
    expect(steeredRes.leadMsg.content).toContain('phương án B');
    expect(runner.killed).toContain(firstLeadTaskId);
    expect(runner.killed).not.toContain(execTaskId);
    expect(leadPrompts[1]).toContain('CHUYỂN HƯỚNG');
    expect(leadPrompts[1]).toContain('Đổi hướng làm B thay vì A');
    expect(firstTurnRes.leadMsg.content).toContain('chuyển hướng');

    // Executor task should still be running until we release it
    expect(ctx.orchestrator.getTaskStatus(execTaskId)?.status).toBe('running');
    releaseExec();
    await waitForTaskDone(ctx.orchestrator, execTaskId);
    expect(ctx.orchestrator.getTaskStatus(execTaskId)?.status).toBe('completed');
  });
});

describe('Vietnamese spoken replies', () => {
  it('strips Markdown, links, emoji and tables and announces code blocks', () => {
    const markdown = [
      '## Xin chào 👋',
      '',
      '- Mở [tài liệu](https://example.com/t%C3%A0i-li%E1%BB%87u) và chạy `npm test`.',
      '',
      '```powershell',
      'Get-ChildItem',
      '```',
      '',
      '| Tên | Số |',
      '| --- | ---: |',
      '| RAM | 16 GB |',
      '',
      '> **Đã xong!** 🇻🇳',
    ].join('\n');
    expect(toSpokenText(markdown)).toBe('Xin chào Mở tài liệu và chạy npm test. Em đã gửi đoạn mã trong AgentHub. Đã xong!');
  });

  it('limits long replies at a sentence boundary', () => {
    const sentence = 'ZiK đã mở tài liệu anh yêu cầu. ';
    const spoken = toSpokenText(sentence.repeat(30));
    expect(spoken.length).toBeLessThanOrEqual(600);
    expect(spoken).toBe(`${sentence.repeat(17).trimEnd()}… Chi tiết trong AgentHub.`);
  });
});
