import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_CONVERSATION_ID, type ChatMessage, type Conversation, type WsEvent } from '@agenthub/shared';
import { AgentHubDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/database.js';
import { runLeadChatViaCli } from '../src/orchestrator/lead-critic-cli.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

vi.mock('../src/orchestrator/lead-critic-cli.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/orchestrator/lead-critic-cli.js')>(),
  runLeadChatViaCli: vi.fn(),
}));

const runLead = vi.mocked(runLeadChatViaCli);
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

describe('Conversations', () => {
  let ctx: AgentHubServerContext | undefined;
  let tmp: string;
  let base: string;
  let socket: WebSocket | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-conversations-'));
    runLead.mockReset();
    runLead.mockImplementation(async ({ userMessage, sessionId, onStreamChunk }) => {
      const reply = `Lead: ${userMessage}`;
      onStreamChunk?.(reply);
      return { reply, sessionId: sessionId ?? `session-${userMessage}` };
    });
  });

  afterEach(async () => {
    socket?.terminate();
    socket = undefined;
    await ctx?.close();
    ctx = undefined;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function startServer(): Promise<AgentHubServerContext> {
    ctx = await createAgentHubServer({ startWatcher: false, localTokenPath: path.join(tmp, 'test-auth') });
    const listening = once(ctx.server, 'listening');
    ctx.server.listen(0, '127.0.0.1');
    await listening;
    base = `http://127.0.0.1:${(ctx.server.address() as AddressInfo).port}`;
    return ctx;
  }

  function request(route: string, method = 'GET', body?: object, token = ctx?.localAdminToken): Promise<Response> {
    return fetch(`${base}/api${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }

  async function createConversation(title?: string): Promise<Conversation> {
    const response = await request('/conversations', 'POST', { title });
    expect(response.status).toBe(201);
    return (await response.json()).conversation;
  }

  async function chat(route = ''): Promise<ChatMessage[]> {
    const response = await request(`/chat${route}`);
    expect(response.status).toBe(200);
    return (await response.json()).messages;
  }

  it('migrates a version 5 database, keeping the original message and resumable Lead session', async () => {
    const file = path.join(tmp, 'old.sqlite');
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data_json TEXT NOT NULL);
    `);
    const createdAt = '2025-01-01T00:00:00.000Z';
    const message = { id: 'old-message', role: 'user', agentId: null, content: 'Lịch sử cũ', createdAt };
    legacy.prepare('INSERT INTO chat_messages VALUES (?, ?, ?)').run(message.id, createdAt, JSON.stringify(message));
    const insertKv = legacy.prepare('INSERT INTO kv_store VALUES (?, ?, ?)');
    insertKv.run('schema_version', '5', createdAt);
    insertKv.run('lead_session_id:claude', JSON.stringify('original-lead-session'), createdAt);
    legacy.close();

    for (let open = 0; open < 2; open += 1) {
      const db = await AgentHubDatabase.create(file);
      try {
        expect(db.getKv('schema_version')).toBe(CURRENT_SCHEMA_VERSION);
        expect(db.listConversations()).toEqual([
          { id: DEFAULT_CONVERSATION_ID, title: 'Cuộc trò chuyện đầu tiên', createdAt, updatedAt: createdAt },
        ]);
        expect(db.listChatMessages()).toEqual([{ ...message, conversationId: DEFAULT_CONVERSATION_ID }]);
        expect(db.getLeadSession('claude', DEFAULT_CONVERSATION_ID)).toBe('original-lead-session');
        expect(db.getLeadSession('claude', 'other')).toBeNull();
      } finally {
        db.close();
      }
    }
  });

  it('allows remote CRUD, preserves the last conversation and moves the legacy fallback after default is deleted', async () => {
    const { auth, agentToken } = await startServer();
    const remote = 'fake-remote-bearer';
    vi.spyOn(auth, 'verifyJwtDetailed').mockReturnValue({
      ok: true,
      payload: { sub: 'fake-device', name: 'Test', scope: 'remote', iat: 0, exp: 1 },
    });
    expect((await request('/conversations', 'GET', undefined, agentToken)).status).toBe(403);
    const created = await request('/conversations', 'POST', { title: '  Kế hoạch  ' }, remote);
    expect(created.status).toBe(201);
    const { conversation } = await created.json();
    expect(conversation.title).toBe('Kế hoạch');
    const route = `/conversations/${conversation.id}`;
    expect((await request(route, 'PATCH', { title: '  ' }, remote)).status).toBe(400);
    expect((await request(route, 'PATCH', { title: 'Kế hoạch mới' }, remote)).status).toBe(200);
    await request('/chat', 'POST', { content: '/help', conversationId: conversation.id }, remote);
    const listed = await request('/conversations', 'GET', undefined, remote);
    expect(listed.status).toBe(200);
    expect((await listed.json()).conversations.map(({ title }: Conversation) => title))
      .toEqual(['Kế hoạch mới', 'Cuộc trò chuyện đầu tiên']);
    expect((await request('/conversations/default', 'DELETE', undefined, remote)).status).toBe(200);
    expect((await request(route, 'DELETE', undefined, remote)).status).toBe(409);
    expect((await request('/conversations/default', 'DELETE', undefined, remote)).status).toBe(404);
    expect((await chat()).every((message) => message.conversationId === conversation.id)).toBe(true);
    expect((await request('/chat?conversationId=default')).status).toBe(404);
  });

  it('isolates history and cursors, broadcasts the conversation, and deletes only its messages', async () => {
    await startServer();
    const other = await createConversation();
    await request('/chat', 'POST', { content: '/help' });
    const original = await chat();
    expect(original).toHaveLength(2);

    const ticket = (await (await request('/ws-ticket', 'POST')).json()).ticket;
    socket = new WebSocket(`${base.replace('http', 'ws')}/ws?ticket=${ticket}`, 'agenthub-v1');
    const events: WsEvent[] = [];
    socket.on('message', (data) => events.push(JSON.parse(data.toString()) as WsEvent));
    await once(socket, 'open');
    const content = 'Tin nhắn đầu tiên có nội dung dài hơn bốn mươi ký tự';
    expect((await request(`/chat?conversationId=${other.id}`, 'POST', { content })).status).toBe(200);
    const otherMessages = await chat(`?conversationId=${other.id}`);
    expect(otherMessages).toHaveLength(2);
    const latest = await chat(`?conversationId=${other.id}&limit=1`);
    expect(latest).toHaveLength(1);
    expect(await chat(`?conversationId=${other.id}&before=${latest[0].id}`)).toEqual(otherMessages.slice(0, 1));
    expect(await chat(`?conversationId=${other.id}&before=${original[0].id}`)).toEqual([]);
    await vi.waitFor(() => {
      expect(events).toContainEqual(expect.objectContaining({
        type: 'chat_message',
        conversationId: other.id,
        message: expect.objectContaining({ role: 'user', content }),
        conversation: expect.objectContaining({ title: content.slice(0, 40) }),
      }));
    });
    expect((await request(`/conversations/${other.id}`, 'DELETE')).status).toBe(200);
    expect(ctx?.db.listChatMessages(200, undefined, other.id)).toEqual([]);
    expect(await chat()).toEqual(original);
  });

  it('resumes each conversation independently and scopes compaction and clear to that conversation', async () => {
    const { db } = await startServer();
    const leadId = db.getSettings().leadAgentId;
    db.setKv(`lead_session_id:${leadId}`, 'legacy-session');
    const other = await createConversation();
    const send = (content: string, conversationId?: string) => request('/chat', 'POST', { content, conversationId });
    expect((await send('legacy turn')).status).toBe(200);
    expect((await send('other turn', other.id)).status).toBe(200);
    expect((await send('other follow-up', other.id)).status).toBe(200);
    expect(runLead.mock.calls.map(([call]) => [call.sessionId, new URL(call.mcpUrl).searchParams.get('conversationId')]))
      .toEqual([['legacy-session', DEFAULT_CONVERSATION_ID], [null, other.id], ['session-other turn', other.id]]);

    runLead.mockResolvedValueOnce({ reply: '', sessionId: null });
    const compacted = await request('/chat/compact', 'POST', { conversationId: other.id });
    expect(compacted.status).toBe(200);
    const { summary } = await compacted.json();
    expect(summary).toContain('other turn');
    expect(summary).not.toContain('legacy turn');
    expect(db.getLeadSession(leadId, other.id)).toBeNull();
    expect(db.getLeadSession(leadId, DEFAULT_CONVERSATION_ID)).toBe('legacy-session');
    await send('legacy again');
    expect(runLead.mock.lastCall?.[0].compactedSummary).toBeNull();
    await send('after compact', other.id);
    expect(runLead.mock.lastCall?.[0].compactedSummary).toContain('other turn');
    await send('/clear', other.id);
    expect(await chat(`?conversationId=${other.id}`)).toHaveLength(1);
    expect(await chat()).toHaveLength(4);
    expect(db.getLeadSession(leadId, other.id)).toBeNull();
    expect(db.getLeadSession(leadId, DEFAULT_CONVERSATION_ID)).toBe('legacy-session');
  });

  it('routes MCP approval cards and their resolution to the originating conversation', async () => {
    const { agentToken } = await startServer();
    const other = await createConversation();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp?conversationId=${other.id}`), {
      requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
    });
    const client = new Client({ name: 'conversation-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      const approval = await client.callTool({
        name: 'request_approval',
        arguments: { title: 'Kiểm tra', summary: 'Duyệt trong hội thoại đã chọn' },
      });
      expect(approval.isError).toBeFalsy();
      const [card] = await chat(`?conversationId=${other.id}`);
      expect(card.content).toContain('Duyệt trong hội thoại đã chọn');
      expect((await request(`/approvals/${card.approvalId}/resolve`, 'POST', { decision: 'rejected' })).status).toBe(200);
      expect(await chat(`?conversationId=${other.id}`)).toHaveLength(2);
      expect(await chat()).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('does not restore a deleted conversation when an in-flight Lead turn finishes', async () => {
    const { db } = await startServer();
    const other = await createConversation();
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      runLead.mockImplementationOnce(() => new Promise((done) => {
        finish = () => done({ reply: 'finished', sessionId: 'finished-session' });
        resolve();
      }));
    });
    const pending = request('/chat', 'POST', { content: 'still running', conversationId: other.id });
    await ready;
    try {
      expect((await request(`/conversations/${other.id}`, 'DELETE')).status).toBe(200);
    } finally {
      finish();
      await pending;
    }
    expect(db.getLeadSession(db.getSettings().leadAgentId, other.id)).toBeNull();
    expect(db.listChatMessages(200, undefined, other.id)).toEqual([]);
    expect(await chat()).toEqual([]);
  });
});
