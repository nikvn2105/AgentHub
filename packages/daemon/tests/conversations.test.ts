import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_CONVERSATION_ID, type ChatMessage, type ChatSearchMatch, type Conversation, type WsEvent } from '@agenthub/shared';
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

  async function search(query: string, limit = 30, token?: string): Promise<ChatSearchMatch[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const response = await request(`/chat/search?${params}`, 'GET', undefined, token);
    expect(response.status).toBe(200);
    return (await response.json()).matches;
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
        expect(db.searchChatMessages('sử cũ')).toEqual([{
          conversationId: DEFAULT_CONVERSATION_ID,
          conversationTitle: 'Cuộc trò chuyện đầu tiên',
          messageId: message.id,
          role: message.role,
          snippet: message.content,
          createdAt,
        }]);
        expect(db.getLeadSession('claude', DEFAULT_CONVERSATION_ID)).toBe('original-lead-session');
        expect(db.getLeadSession('claude', 'other')).toBeNull();
      } finally {
        db.close();
      }
    }
  });

  it('searches across conversations newest first with chat history scopes and excludes deleted messages', async () => {
    const { db, auth, agentToken } = await startServer();
    const other = await createConversation('Kế hoạch');
    const older = db.addChatMessage({
      id: 'older', role: 'user', agentId: null, content: 'Cần kiểm tra phần này',
      createdAt: '2025-01-01T00:00:00.000Z', conversationId: DEFAULT_CONVERSATION_ID,
    });
    const newer = db.addChatMessage({
      id: 'newer', role: 'lead', agentId: 'claude',
      content: `${'A'.repeat(240)} Đã kiểm tra kết quả ${'B'.repeat(240)}`,
      createdAt: '2025-01-02T00:00:00.000Z', conversationId: other.id,
    });
    vi.spyOn(auth, 'verifyJwtDetailed').mockReturnValue({
      ok: true,
      payload: { sub: 'fake-device', name: 'Test', scope: 'remote', iat: 0, exp: 1 },
    });

    const matches = await search('kiểm tra', 30, 'fake-remote-bearer');
    expect(matches).toEqual([
      {
        conversationId: other.id, conversationTitle: other.title, messageId: newer.id,
        role: newer.role, snippet: expect.stringContaining('kiểm tra'), createdAt: newer.createdAt,
      },
      {
        conversationId: DEFAULT_CONVERSATION_ID, conversationTitle: 'Cuộc trò chuyện đầu tiên',
        messageId: older.id, role: older.role, snippet: older.content, createdAt: older.createdAt,
      },
    ]);
    expect(matches[0].snippet.length).toBeLessThan(200);
    expect(await search('kiểm tra', 1)).toEqual(matches.slice(0, 1));
    expect((await request('/chat/search?q=abc', 'GET', undefined, agentToken)).status).toBe(403);

    expect((await request(`/conversations/${other.id}`, 'DELETE')).status).toBe(200);
    expect(await search('kiểm tra')).toEqual(matches.slice(1));
    db.clearConversationData(DEFAULT_CONVERSATION_ID);
    expect(await search('kiểm tra')).toEqual([]);
  });

  it('treats SQL wildcards, quotes and FTS operators as literal text and updates replaced messages', async () => {
    const { db } = await startServer();
    const message = {
      id: 'literal', role: 'user', agentId: null, content: `Giá trị 50%_" và ' OR '`,
      createdAt: '2025-01-01T00:00:00.000Z',
    } satisfies ChatMessage;
    db.addChatMessage(message);
    db.addChatMessage({ ...message, id: 'other', content: 'Giá trị 50xy và OR' });

    for (const query of ['%', '_', '"', '%_"', "' OR '", '50%_']) {
      expect((await search(query)).map(({ messageId }) => messageId)).toEqual([message.id]);
    }
    expect(await search('OR NOT "')).toEqual([]);
    db.addChatMessage({ ...message, content: 'Đã sửa nội dung' });
    expect(await search('50%_')).toEqual([]);
    expect((await search('sửa nội dung')).map(({ messageId }) => messageId)).toEqual([message.id]);
  });

  it('falls back to literal LIKE without FTS5 and refreshes the index when FTS5 returns', async () => {
    const file = path.join(tmp, 'search.sqlite');
    const message = {
      id: 'search', role: 'user', agentId: null, content: 'Phiên bản đầu',
      createdAt: '2025-01-01T00:00:00.000Z',
    } satisfies ChatMessage;
    const original = await AgentHubDatabase.create(file);
    original.addChatMessage(message);
    original.close();

    const exec = DatabaseSync.prototype.exec;
    const probe = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: InstanceType<typeof DatabaseSync>, sql) {
      if (sql.includes('temp.chat_fts_probe')) throw new Error('no such module: fts5');
      return exec.call(this, sql);
    });
    let fallback: AgentHubDatabase;
    try {
      fallback = await AgentHubDatabase.create(file);
    } finally {
      probe.mockRestore();
    }
    try {
      fallback.addChatMessage({ ...message, content: `Ký tự !%_" an toàn` });
      fallback.addChatMessage({ ...message, id: 'decoy', content: `Ký tự !ab" an toàn` });
      expect(fallback.searchChatMessages('!%_"').map(({ messageId }) => messageId)).toEqual([message.id]);
      expect(fallback.searchChatMessages('Phiên bản đầu')).toEqual([]);
    } finally {
      fallback.close();
    }

    const restored = await AgentHubDatabase.create(file);
    try {
      expect(restored.searchChatMessages('!%_"').map(({ messageId }) => messageId)).toEqual([message.id]);
      expect(restored.searchChatMessages('Phiên bản đầu')).toEqual([]);
    } finally {
      restored.close();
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

  it('validates ask_user input and posts one Lead card in the MCP conversation', async () => {
    const { agentToken, db } = await startServer();
    const other = await createConversation();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp?conversationId=${other.id}`), {
      requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
    });
    const client = new Client({ name: 'ask-user-test', version: '1.0.0' });
    const question = {
      question: 'Dùng phương án nào?', header: 'Phương án',
      options: [{ label: 'A (Khuyên dùng)', description: 'Ít thay đổi' }, { label: 'B' }],
    };
    const ask = (args: Record<string, unknown>) => client.callTool({ name: 'ask_user', arguments: args });
    try {
      await client.connect(transport);
      for (const args of [
        { questions: [] },
        { questions: Array(5).fill(question) },
        { questions: [question], conversationId: 'default' },
        { questions: [{ ...question, question: ' '.repeat(4) }] },
        { questions: [{ ...question, question: 'x'.repeat(301) }] },
        { questions: [{ ...question, header: 'x'.repeat(21) }] },
        { questions: [{ ...question, multiSelect: 'true' }] },
        { questions: [{ ...question, options: [{ label: 'A' }] }] },
        { questions: [{ ...question, options: Array.from({ length: 5 }, (_, i) => ({ label: `Option ${i}` })) }] },
        { questions: [{ ...question, options: [{ label: 'A' }, { label: 'A' }] }] },
        { questions: [{ ...question, options: [{ label: 'A' }, { label: 'x'.repeat(61) }] }] },
        { questions: [{ ...question, options: [{ label: 'A' }, { label: 'B', description: 'x'.repeat(201) }] }] },
        { questions: [{ ...question, options: [{ label: 'A', value: 1 }, { label: 'B' }] }] },
      ]) {
        expect((await ask(args)).isError).toBe(true);
      }
      expect(await chat(`?conversationId=${other.id}`)).toEqual([]);

      const result = await ask({ questions: [question] });
      const [card] = await chat(`?conversationId=${other.id}`);
      expect(result).toMatchObject({
        content: [{ type: 'text', text: JSON.stringify({ ok: true, messageId: card.id }, null, 2) }],
      });
      expect(card).toMatchObject({
        conversationId: other.id, role: 'lead', agentId: db.getSettings().leadAgentId, questions: [question],
      });
      expect(await chat(`?conversationId=${other.id}`)).toHaveLength(1);
      expect(await chat()).toEqual([]);
      expect(runLead).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('validates and broadcasts one answer, then sends it to the busy Lead through the conversation queue', async () => {
    const { auth, agentToken, orchestrator } = await startServer();
    const other = await createConversation();
    const card = orchestrator.askUser([
      { question: 'Chọn phương án?', header: 'Phương án', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Ưu tiên\nphần nào?', multiSelect: true, options: [{ label: 'UI' }, { label: 'API' }] },
      { question: 'Khi nào?', options: [{ label: 'Hôm nay' }, { label: 'Tuần sau' }] },
    ], other.id);
    const answer = (body: object, token?: string, id = card.id) =>
      request(`/chat/questions/${id}/answer`, 'POST', body, token);
    const valid = { answers: { 0: ['A'], 1: ['UI', 'API'], 2: [] }, note: '  Ngày mai  ' };
    expect((await answer(valid, agentToken)).status).toBe(403);
    expect((await answer(valid, undefined, 'missing')).status).toBe(404);
    for (const body of [
      { answers: { 0: ['C'], 1: ['UI'], 2: ['Hôm nay'] } },
      { answers: { 0: ['A', 'B'], 1: ['UI'], 2: ['Hôm nay'] } },
      { answers: { 0: ['A'], 1: ['UI', 'UI'], 2: ['Hôm nay'] } },
      { answers: { 0: ['A'], 1: ['UI'] }, note: '  ' },
      { answers: { 0: ['A'], 1: ['UI'], 2: ['Hôm nay'], 3: ['A'] } },
      { answers: { 0: ['C'], 1: ['UI'], 2: [] }, note: 'Ngày mai' },
      { answers: { 0: 'A', 1: ['UI'], 2: ['Hôm nay'] } },
    ]) {
      expect((await answer(body)).status).toBe(400);
    }
    expect(await chat(`?conversationId=${other.id}`)).toEqual([card]);

    const ticket = (await (await request('/ws-ticket', 'POST')).json()).ticket;
    socket = new WebSocket(`${base.replace('http', 'ws')}/ws?ticket=${ticket}`, 'agenthub-v1');
    const events: WsEvent[] = [];
    socket.on('message', (data) => events.push(JSON.parse(data.toString()) as WsEvent));
    await once(socket, 'open');
    vi.spyOn(auth, 'verifyJwtDetailed').mockReturnValue({
      ok: true,
      payload: { sub: 'fake-device', name: 'Test', scope: 'remote', iat: 0, exp: 1 },
    });

    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      runLead.mockImplementationOnce(() => new Promise((done) => {
        finish = () => done({ reply: 'Xong', sessionId: 'same-session' });
        resolve();
      }));
    });
    const busy = request('/chat', 'POST', { content: 'Đang xử lý', conversationId: other.id });
    await ready;
    const handleChat = vi.spyOn(orchestrator, 'handleLeadChat');
    const text = 'Trả lời câu hỏi: Phương án → A\nTrả lời câu hỏi: Ưu tiên phần nào? → UI, API\nTrả lời câu hỏi: Khi nào? → Khác\nKhác: Ngày mai';
    try {
      const responses = await Promise.all([answer(valid, 'fake-remote-bearer'), answer(valid, 'fake-remote-bearer')]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
      const { message } = await responses.find(({ ok }) => ok)!.json();
      expect(message).toEqual({ ...card, answers: valid.answers, answerNote: 'Ngày mai', answeredAt: expect.any(String) });
      expect(await chat(`?conversationId=${other.id}`)).toContainEqual(message);
      await vi.waitFor(() => {
        expect(events).toContainEqual(expect.objectContaining({ type: 'chat_message', conversationId: other.id, message }));
      });
      expect(handleChat).toHaveBeenCalledTimes(1);
      expect(handleChat).toHaveBeenCalledWith(
        text, expect.objectContaining({ scope: 'remote', deviceId: 'fake-device' }), [],
        { mode: 'queue', conversationId: other.id },
      );
      expect(runLead).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await busy;
      await handleChat.mock.results[0]?.value;
    }
    expect(runLead).toHaveBeenLastCalledWith(expect.objectContaining({ userMessage: text, sessionId: 'same-session' }));
    expect(await chat(`?conversationId=${other.id}`)).toContainEqual(expect.objectContaining({ role: 'user', content: text }));
    expect(await chat()).toEqual([]);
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
