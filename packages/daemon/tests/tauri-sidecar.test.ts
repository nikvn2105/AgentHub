import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { isAllowedOrigin } from '../src/security/http-security.js';
import { createAgentHubServer, type AgentHubServerContext } from '../src/server/app.js';

describe('Tauri sidecar security: Origin allowlist & /api/shutdown', () => {
  let ctx: AgentHubServerContext | undefined;

  afterEach(async () => {
    await ctx?.close();
    ctx = undefined;
  });

  async function startServer(onShutdown?: () => Promise<void> | void) {
    ctx = await createAgentHubServer({
      dbPath: null,
      startWatcher: false,
      onShutdown,
    });
    ctx.server.listen(0, '127.0.0.1');
    await once(ctx.server, 'listening');
    const { port } = ctx.server.address() as AddressInfo;
    return { ctx, port, baseUrl: `http://127.0.0.1:${port}` };
  }

  it('allows exact Tauri origins (http://tauri.localhost & tauri://localhost) and blocks foreign origins', async () => {
    expect(isAllowedOrigin('http://tauri.localhost', 4789)).toBe(true);
    expect(isAllowedOrigin('https://tauri.localhost', 4789)).toBe(true);
    expect(isAllowedOrigin('tauri://localhost', 4789)).toBe(true);
    expect(isAllowedOrigin('https://evil.example', 4789)).toBe(false);
    expect(isAllowedOrigin('tauri://evil.example', 4789)).toBe(false);
    expect(isAllowedOrigin('http://tauri.localhost.evil.com', 4789)).toBe(false);
    expect(isAllowedOrigin('null', 4789)).toBe(false);

    const { ctx: serverCtx, port, baseUrl } = await startServer();

    for (const origin of ['http://tauri.localhost', 'tauri://localhost']) {
      const res = await fetch(`${baseUrl}/api/health`, { headers: { Origin: origin } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    }

    const blocked = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://attacker.example' },
    });
    expect(blocked.status).toBe(403);

    // WebSocket upgrade allows tauri://localhost & http://tauri.localhost, rejects foreign origin
    for (const origin of ['http://tauri.localhost', 'tauri://localhost']) {
      const ticketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serverCtx.localAdminToken}`,
          Origin: origin,
        },
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['agenthub-v1', `agenthub-ticket.${ticket}`], {
        origin,
      });
      await once(ws, 'open');
      ws.close();
      await once(ws, 'close');
    }

    const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['agenthub-v1'], {
      origin: 'https://attacker.example',
    });
    const [err] = await once(badWs, 'error');
    expect(String(err)).toContain('403');
  });

  it('enforces local admin token on POST /api/shutdown (401 no token, 403 remote/agent, 200 local admin)', async () => {
    const shutdownSpy = vi.fn();
    const { ctx: serverCtx, baseUrl } = await startServer(shutdownSpy);

    // 1. No token -> 401
    const unauth = await fetch(`${baseUrl}/api/shutdown`, { method: 'POST' });
    expect(unauth.status).toBe(401);
    expect(shutdownSpy).not.toHaveBeenCalled();

    // 2. Remote JWT token -> 403
    const pairing = await serverCtx.auth.createPairingSession(baseUrl);
    const paired = serverCtx.auth.exchangePairingCode(pairing.code, 'iPhone Test', 'Safari', '127.0.0.1');
    expect(paired.ok).toBe(true);
    if (!paired.ok) throw new Error('Pairing failed');

    const remoteRes = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paired.token}` },
    });
    expect(remoteRes.status).toBe(403);
    expect(shutdownSpy).not.toHaveBeenCalled();

    // 3. Agent token -> 403
    const agentRes = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serverCtx.agentToken}` },
    });
    expect(agentRes.status).toBe(403);
    expect(shutdownSpy).not.toHaveBeenCalled();

    // 4. Local admin token -> 200 and triggers shutdown handler
    const adminRes = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serverCtx.localAdminToken}` },
    });
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toEqual({ ok: true, shuttingDown: true });
    await vi.waitFor(() => expect(shutdownSpy).toHaveBeenCalledTimes(1));
  });
});
