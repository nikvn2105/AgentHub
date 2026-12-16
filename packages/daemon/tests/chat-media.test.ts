import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentProcessRunner, ProcessCallbacks } from '../src/agents/process-runner.js';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';

class RecordingRunner implements AgentProcessRunner {
  public lastArgs: string[] = [];
  public lastStdin = '';
  spawnTask(
    _taskId: string,
    invocation: { command: string; args: string[]; cwd: string; env: Record<string, string>; stdin?: string },
    callbacks: ProcessCallbacks,
  ) {
    this.lastArgs = invocation.args;
    this.lastStdin = invocation.stdin ?? '';
    setTimeout(() => {
      callbacks.onStdout(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Đã xem ảnh.' } }),
      );
      callbacks.onExit(0, null);
    }, 10);
    return { pid: 12345, startedAt: new Date().toISOString() };
  }
  sendInput() {
    return false;
  }
  async killTask() {
    return null;
  }
  async killAll() {
    return [];
  }
}

describe('Chat Multimedia Upload, Download & Agent File Publishing', () => {
  let tmpDir: string;
  let ctx: AgentHubServerContext | null = null;
  let baseUrl = '';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-chat-media-'));
  });

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uploads PNG media, downloads with auth+nosniff, passes --image to Codex Lead, and lets agents publish files while blocking secrets', async () => {
    const runner = new RecordingRunner();
    const tokenPath = path.join(tmpDir, 'local.token');
    const dbPath = path.join(tmpDir, 'test.sqlite');
    ctx = await createAgentHubServer({
      dbPath,
      localTokenPath: tokenPath,
      processRunner: runner,
      startWatcher: false,
    });
    const workspaceDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    ctx.db.saveSettings({
      ...ctx.db.getSettings(),
      leadAgentId: 'codex-1',
      allowedWorkspaceRoots: [workspaceDir],
      agentAdminMode: false,
    });

    await new Promise<void>((resolve) => ctx!.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (ctx.server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // 1. Upload a minimal PNG binary
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const uploadRes = await fetch(`${baseUrl}/api/media/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.localAdminToken}`,
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent('ảnh chụp màn hình.png'),
        'x-file-mime': 'image/png',
      },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { id: string; name: string; kind: string; url: string; size: number };
    };
    expect(attachment.kind).toBe('image');
    expect(attachment.size).toBe(pngBytes.length);
    expect(attachment.url).toBe(`/api/media/${attachment.id}`);

    // 2. Unauthenticated download blocked (401); authenticated download succeeds with nosniff
    const unauth = await fetch(`${baseUrl}${attachment.url}`);
    expect(unauth.status).toBe(401);

    const dl = await fetch(`${baseUrl}${attachment.url}`, {
      headers: { Authorization: `Bearer ${ctx.localAdminToken}` },
    });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dl.headers.get('content-disposition')).toContain('inline');
    expect(Buffer.from(await dl.arrayBuffer()).equals(pngBytes)).toBe(true);

    // 3. Send chat message with attachment -> Codex Lead receives --image and local path in prompt
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.localAdminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: 'Xem ảnh lỗi này giúp anh', attachments: [attachment] }),
    });
    expect(chatRes.status).toBe(200);
    expect(runner.lastArgs).toContain('--image');
    expect(runner.lastStdin).toContain('Tệp đính kèm từ người dùng');

    // 4. Agent publishes a workspace file directly into Chat via /api/chat/agent-file
    const reportPath = path.join(workspaceDir, 'report.png');
    fs.writeFileSync(reportPath, pngBytes);
    const agentPub = await fetch(`${baseUrl}/api/chat/agent-file`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ filePath: reportPath, caption: 'Ảnh kết quả test' }),
    });
    expect(agentPub.status).toBe(201);
    const pubJson = (await agentPub.json()) as { message: { attachments?: Array<{ name: string }> } };
    expect(pubJson.message.attachments?.[0]?.name).toBe('report.png');

    // 5. Agent is blocked from sharing internal local.token or files outside workspace
    const secretAttempt = await fetch(`${baseUrl}/api/chat/agent-file`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ filePath: tokenPath }),
    });
    expect(secretAttempt.status).toBe(400);
  });
});
