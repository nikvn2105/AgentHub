import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';
import { extractClientIp } from '../src/security/http-security.js';
import { resolveBindHost } from '../src/index.js';

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk.toString('utf8');
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: data,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function startTestServer(
  extra: Parameters<typeof createAgentHubServer>[0] = {},
): Promise<{ ctx: AgentHubServerContext; port: number; baseUrl: string }> {
  const ctx = await createAgentHubServer({
    dbPath: null,
    startWatcher: false,
    ...extra,
  });
  await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', () => resolve()));
  const addr = ctx.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { ctx, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function pairRemoteDevice(
  ctx: AgentHubServerContext,
  baseUrl: string,
  name = 'iPhone 16 Pro',
): Promise<{ token: string; refreshToken: string; deviceId: string }> {
  const session = await ctx.auth.createPairingSession(baseUrl);
  const res = await fetch(`${baseUrl}/api/remote/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: session.code, deviceName: name }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    token: string;
    refreshToken: string;
    device: { id: string };
  };
  return { token: json.token, refreshToken: json.refreshToken, deviceId: json.device.id };
}

describe('P0 Security Lockdown Integration Suite', () => {
  const activeServers: AgentHubServerContext[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const s = activeServers.pop()!;
      await s.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario 1: blocks disallowed Origin preflight (403) and unauthenticated loopback mutations (401)', async () => {
    const { ctx, port, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    // Verify local.token file was written with 64-char hex (32 bytes) and 0600 permissions on Linux/macOS
    const rawToken = fs.readFileSync(ctx.localTokenPath, 'utf8').trim();
    expect(rawToken).toBe(ctx.localAdminToken);
    expect(rawToken).toMatch(/^[a-f0-9]{64}$/);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(ctx.localTokenPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Disallowed Origin preflight OPTIONS -> 403
    const evilPreflight = await rawHttpRequest({
      port,
      method: 'OPTIONS',
      path: '/api/settings',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'PUT',
      },
    });
    expect(evilPreflight.statusCode).toBe(403);
    expect(evilPreflight.headers['access-control-allow-origin']).toBeUndefined();

    // Allowed Origin (Tauri) preflight OPTIONS -> 204 with strict ACAO
    const tauriPreflight = await rawHttpRequest({
      port,
      method: 'OPTIONS',
      path: '/api/settings',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://tauri.localhost',
        'Access-Control-Request-Method': 'PUT',
      },
    });
    expect(tauriPreflight.statusCode).toBe(204);
    expect(tauriPreflight.headers['access-control-allow-origin']).toBe('http://tauri.localhost');

    // Unauthenticated loopback PUT /api/settings -> 401
    const unauthSettings = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autonomyMode: 'autonomous' }),
    });
    expect(unauthSettings.status).toBe(401);

    // Unauthenticated loopback POST /api/profiles -> 401
    const unauthProfile = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'p1', name: 'P1', cliCommand: 'codex' }),
    });
    expect(unauthProfile.status).toBe(401);

    // Default bind host must be 127.0.0.1 unless enableRemoteBind is explicitly true
    expect(resolveBindHost({ bindHost: '0.0.0.0', enableRemoteBind: false }).host).toBe('127.0.0.1');
    expect(resolveBindHost({ bindHost: '0.0.0.0', enableRemoteBind: true }).isNonLoopback).toBe(true);
  });

  it('Scenario 2: rejects foreign Host header (DNS rebinding) with 403', async () => {
    const { ctx, port } = await startTestServer();
    activeServers.push(ctx);

    const rebindRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/health',
      headers: {
        Host: 'evil.example:4789',
      },
    });
    expect(rebindRes.statusCode).toBe(403);

    const validRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/health',
      headers: {
        Host: `127.0.0.1:${port}`,
      },
    });
    expect(validRes.statusCode).toBe(200);
  });

  it('Scenario 3: blocks remote JWT on admin-only routes (403) and requires old PIN when changing Shell PIN', async () => {
    const { ctx, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    const { token: remoteToken, refreshToken, deviceId } = await pairRemoteDevice(ctx, baseUrl);
    const remoteHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${remoteToken}`,
    };
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.localAdminToken}`,
    };

    // Remote JWT calling admin-only routes -> 403
    expect((await fetch(`${baseUrl}/api/profiles`, { headers: remoteHeaders })).status).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/profiles`, {
          method: 'POST',
          headers: remoteHeaders,
          body: JSON.stringify({ id: 'x', name: 'X', cliCommand: 'codex' }),
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${baseUrl}/api/settings`, { headers: remoteHeaders })).status).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/settings`, {
          method: 'PUT',
          headers: remoteHeaders,
          body: JSON.stringify({ maxHandoffLoops: 2 }),
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/remote/pairing`, { method: 'POST', headers: remoteHeaders })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/remote/shell-pin`, {
          method: 'POST',
          headers: remoteHeaders,
          body: JSON.stringify({ pin: '123456' }),
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${baseUrl}/api/remote/devices`, { headers: remoteHeaders })).status).toBe(403);

    // Unmatched API route -> default-deny 403
    expect((await fetch(`${baseUrl}/api/nonexistent-endpoint`, { headers: adminHeaders })).status).toBe(
      403,
    );

    // Short PIN (< 6 digits) rejected with 400
    const shortPin = await fetch(`${baseUrl}/api/remote/shell-pin`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pin: '1234' }),
    });
    expect(shortPin.status).toBe(400);

    // Initial 6-digit PIN succeeds
    const setInitial = await fetch(`${baseUrl}/api/remote/shell-pin`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pin: '654321' }),
    });
    expect(setInitial.status).toBe(200);

    // Changing Shell PIN WITHOUT old PIN -> rejected (403)
    const changeNoOld = await fetch(`${baseUrl}/api/remote/shell-pin`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pin: '987654' }),
    });
    expect([400, 403]).toContain(changeNoOld.status);

    // Changing Shell PIN WITH wrong old PIN -> rejected (403)
    const changeWrongOld = await fetch(`${baseUrl}/api/remote/shell-pin`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pin: '987654', oldPin: '000000' }),
    });
    expect(changeWrongOld.status).toBe(403);

    // Changing Shell PIN WITH correct old PIN -> 200
    const changeOk = await fetch(`${baseUrl}/api/remote/shell-pin`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pin: '987654', oldPin: '654321' }),
    });
    expect(changeOk.status).toBe(200);

    // Refresh token rotation & immediate invalidation on revoke
    const refreshRes = await fetch(`${baseUrl}/api/remote/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { token: string; refreshToken: string };
    expect(refreshed.token).toBeTruthy();
    expect(refreshed.refreshToken).not.toBe(refreshToken);

    // Revoke device -> both refreshed access JWT and refresh token fail immediately with REPAIR_REQUIRED
    expect(
      (
        await fetch(`${baseUrl}/api/remote/devices/${deviceId}/revoke`, {
          method: 'POST',
          headers: adminHeaders,
        })
      ).status,
    ).toBe(200);

    const revokedState = await fetch(`${baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${refreshed.token}` },
    });
    expect(revokedState.status).toBe(401);
    const revokedBody = (await revokedState.json()) as { code?: string };
    expect(revokedBody.code).toBe('REPAIR_REQUIRED');

    const revokedRefresh = await fetch(`${baseUrl}/api/remote/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refreshed.refreshToken }),
    });
    expect(revokedRefresh.status).toBe(401);
  });

  it('Scenario 4: locks out Shell PIN after repeated failures despite X-Forwarded-For rotation and persists in SQLite DB', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-sec-db-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'security.sqlite');
    const tokenPath = path.join(tmpDir, 'local.token');

    const { ctx, baseUrl } = await startTestServer({ dbPath, localTokenPath: tokenPath });
    activeServers.push(ctx);

    ctx.auth.setShellPin('888999');
    const { token: remoteToken, deviceId } = await pairRemoteDevice(ctx, baseUrl);

    let lockedStatus = 0;
    for (let i = 1; i <= 30; i++) {
      const res = await fetch(`${baseUrl}/api/remote/shell-unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${remoteToken}`,
          // Attempt to bypass lockout by rotating X-Forwarded-For every single request
          'X-Forwarded-For': `198.51.100.${i}, 203.0.113.${i}`,
        },
        body: JSON.stringify({ pin: '111111' }),
      });
      if (res.status === 429 || res.status === 423) {
        lockedStatus = res.status;
      }
    }
    expect([429, 423]).toContain(lockedStatus);

    // Verify lockout is persisted in SQLite DB across server restart
    await ctx.close();
    activeServers.pop();

    const restarted = await startTestServer({ dbPath, localTokenPath: tokenPath });
    activeServers.push(restarted.ctx);

    const afterRestart = await fetch(`${restarted.baseUrl}/api/remote/shell-unlock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
        'X-Forwarded-For': '192.0.2.250',
      },
      body: JSON.stringify({ pin: '888999' }), // even valid PIN is still locked out!
    });
    expect([429, 423]).toContain(afterRestart.status);

    // Also verify rightmost untrusted IP extraction when trustProxy is explicitly enabled
    const mockReq = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55, 127.0.0.1' },
    } as unknown as http.IncomingMessage;
    expect(
      extractClientIp(mockReq, { trustProxy: false, trustedProxies: ['127.0.0.1'] }),
    ).toBe('127.0.0.1');
    expect(
      extractClientIp(mockReq, { trustProxy: true, trustedProxies: ['127.0.0.1'] }),
    ).toBe('203.0.113.55');
    expect(deviceId).toBeTruthy();
  });

  it('Scenario 5: forbids agent token from resolving approvals (403) and records full audit trail on admin/remote resolve', async () => {
    const { ctx, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    const approval = ctx.orchestrator.requestApproval({
      title: 'Test Approval',
      summary: 'Verify agent cannot self-approve',
    });

    // Agent token calling POST /api/approvals/:id/resolve -> 403
    const agentAttempt = await fetch(`${baseUrl}/api/approvals/${approval.id}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.agentToken}`,
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(agentAttempt.status).toBe(403);

    // Remote token CAN resolve approval and records full audit metadata in SQLite
    const { token: remoteToken, deviceId } = await pairRemoteDevice(ctx, baseUrl, 'iPhone Audit');
    const remoteResolve = await fetch(`${baseUrl}/api/approvals/${approval.id}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${remoteToken}`,
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(remoteResolve.status).toBe(200);
    const resolvedJson = (await remoteResolve.json()) as {
      approval: {
        resolvedBy: string;
        resolvedScope: string;
        resolvedDeviceId: string;
        resolvedAt: string;
      };
    };
    expect(resolvedJson.approval.resolvedBy).toBe('iPhone Audit');
    expect(resolvedJson.approval.resolvedScope).toBe('remote');
    expect(resolvedJson.approval.resolvedDeviceId).toBe(deviceId);
    expect(resolvedJson.approval.resolvedAt).toBeTruthy();

    const audits = ctx.db.listApprovalAudits(approval.id);
    expect(audits.length).toBe(1);
    expect(audits[0].resolvedScope).toBe('remote');
    expect(audits[0].resolvedDeviceId).toBe(deviceId);
  });

  it('Scenario 6: clamps maxHandoffLoops=9999 to 5, rejects unknown fields (400), and enforces cliCommand allowlist', async () => {
    const { ctx, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.localAdminToken}`,
    };

    // maxHandoffLoops: 9999 -> stored and returned as 5
    const clampRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ maxHandoffLoops: 9999 }),
    });
    expect(clampRes.status).toBe(200);
    const clamped = (await clampRes.json()) as { settings: { maxHandoffLoops: number } };
    expect(clamped.settings.maxHandoffLoops).toBe(5);
    expect(ctx.db.getSettings().maxHandoffLoops).toBe(5);

    // Unknown/extra field in settings -> 400
    const extraSettings = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ maxHandoffLoops: 3, unknownInjectedField: true }),
    });
    expect(extraSettings.status).toBe(400);

    // Disallowed cliCommand in profile -> 400
    const badCli = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'evil-shell',
        name: 'Evil',
        cliCommand: '/bin/sh',
      }),
    });
    expect(badCli.status).toBe(400);

    // Allowed cliCommand (absolute path ending in codex) -> 201
    const goodCli = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'codex-custom',
        name: 'Codex Custom',
        cliCommand: '/usr/local/bin/codex',
      }),
    });
    expect(goodCli.status).toBe(201);
  });

  it('Scenario 7: rejects repoPath outside allowedWorkspaceRoots, .. traversal, and escaping symlinks', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-ws-'));
    tempDirs.push(tmpBase);
    const allowedRoot = path.join(tmpBase, 'allowed');
    const outsideDir = path.join(tmpBase, 'outside');
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const escapingSymlink = path.join(allowedRoot, 'escape-link');
    fs.symlinkSync(outsideDir, escapingSymlink, process.platform === 'win32' ? 'junction' : 'dir');

    const { ctx, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.localAdminToken}`,
    };

    // Configure allowedWorkspaceRoots
    const setRoots = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ allowedWorkspaceRoots: [allowedRoot] }),
    });
    expect(setRoots.status).toBe(200);

    // 1. Outside allowed root -> rejected (400)
    const outsideRes = await fetch(`${baseUrl}/api/tasks/dispatch`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Outside', prompt: 'test', repoPath: outsideDir }),
    });
    expect(outsideRes.status).toBe(400);

    // 2. Traversal with ".." -> rejected (400)
    const traversalRes = await fetch(`${baseUrl}/api/tasks/dispatch`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Traversal',
        prompt: 'test',
        repoPath: `${allowedRoot}/../outside`,
      }),
    });
    expect(traversalRes.status).toBe(400);

    // 3. Symlink escaping outside allowed root -> rejected (400)
    const symlinkRes = await fetch(`${baseUrl}/api/tasks/dispatch`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Symlink', prompt: 'test', repoPath: escapingSymlink }),
    });
    expect(symlinkRes.status).toBe(400);

    // 4. Valid path inside allowed root -> succeeds (200)
    const validRes = await fetch(`${baseUrl}/api/tasks/dispatch`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Valid', prompt: 'test', repoPath: allowedRoot }),
    });
    expect(validRes.status).toBe(200);
  });

  it('Scenario 8: rejects WebSocket /ws without valid ticket, with legacy ?token=, or with disallowed Origin', async () => {
    const { ctx, port, baseUrl } = await startTestServer();
    activeServers.push(ctx);

    const connectWs = (
      url: string,
      protocols?: string[],
      headers?: Record<string, string>,
    ): Promise<{ opened: boolean; statusCode?: number; ws?: WebSocket }> =>
      new Promise((resolve) => {
        const ws = protocols ? new WebSocket(url, protocols, { headers }) : new WebSocket(url, { headers });
        ws.once('open', () => resolve({ opened: true, ws }));
        ws.once('unexpected-response', (_req, res) => {
          resolve({ opened: false, statusCode: res.statusCode });
        });
        ws.once('error', () => {
          resolve({ opened: false });
        });
      });

    // 1. No ticket -> rejected (401)
    const noTicket = await connectWs(`ws://127.0.0.1:${port}/ws`);
    expect(noTicket.opened).toBe(false);
    expect(noTicket.statusCode).toBe(401);

    // 2. Legacy ?token=... -> rejected (401) even with real admin token
    const legacyQuery = await connectWs(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(ctx.localAdminToken)}`,
    );
    expect(legacyQuery.opened).toBe(false);
    expect(legacyQuery.statusCode).toBe(401);

    // Issue a real 30s single-use ticket
    const ticketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.localAdminToken}` },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // 3. Valid ticket but disallowed Origin -> rejected (403)
    const evilOriginWs = await connectWs(
      `ws://127.0.0.1:${port}/ws`,
      ['agenthub-v1', `agenthub-ticket.${ticket}`],
      { Origin: 'https://evil.example' },
    );
    expect(evilOriginWs.opened).toBe(false);
    expect(evilOriginWs.statusCode).toBe(403);

    // 4. Valid ticket with allowed Origin -> succeeds and receives events
    const validWs = await connectWs(
      `ws://127.0.0.1:${port}/ws`,
      ['agenthub-v1', `agenthub-ticket.${ticket}`],
      { Origin: `http://127.0.0.1:${port}` },
    );
    expect(validWs.opened).toBe(true);

    const received = new Promise<string>((resolve) => {
      validWs.ws!.once('message', (data) => resolve(data.toString('utf8')));
    });
    ctx.broadcast({
      type: 'kill_switch',
      triggeredAt: new Date().toISOString(),
      killedTaskIds: [],
    });
    const msg = await received;
    expect(msg).toContain('kill_switch');
    validWs.ws!.close();

    // 5. Replaying the same single-use ticket -> rejected (401)
    const replayWs = await connectWs(
      `ws://127.0.0.1:${port}/ws`,
      ['agenthub-v1', `agenthub-ticket.${ticket}`],
      { Origin: `http://127.0.0.1:${port}` },
    );
    expect(replayWs.opened).toBe(false);
    expect(replayWs.statusCode).toBe(401);
  });
});
