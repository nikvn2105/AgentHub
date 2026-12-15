import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentHubDatabase } from '../src/db/database.js';
import { RemoteAuthManager } from '../src/security/remote-auth.js';
import { createAgentHubServer } from '../src/server/app.js';

describe('Remote Pairing, JWT Auth, Shell PIN & Rate Limiting', () => {
  let db: AgentHubDatabase;
  let auth: RemoteAuthManager;

  beforeEach(async () => {
    db = await AgentHubDatabase.create(null);
    auth = new RemoteAuthManager(db, { maxFailures: 3, lockoutMs: 60_000 });
  });

  afterEach(() => {
    db.close();
  });

  it('generates QR pairing session, issues signed JWT, and immediately revokes device access', async () => {
    const session = await auth.createPairingSession('https://hub.example.com');
    expect(session.qrSvg).toContain('<svg');
    expect(session.pairingUrl).toContain(`?pair=${session.code}`);

    const exchange = auth.exchangePairingCode(
      session.code,
      'iPhone 16 Pro',
      'Mobile Safari',
      '203.0.113.10',
    );
    expect(exchange.ok).toBe(true);
    if (!exchange.ok) return;

    // Code is single-use
    const replay = auth.exchangePairingCode(
      session.code,
      'Attacker',
      'curl',
      '203.0.113.99',
    );
    expect(replay.ok).toBe(false);

    // Valid JWT passes verification
    const payload = auth.verifyJwt(exchange.token, 'remote');
    expect(payload?.sub).toBe(exchange.device.id);

    // Revoking device immediately invalidates JWT
    expect(auth.revokeDevice(exchange.device.id)).toBe(true);
    expect(auth.verifyJwt(exchange.token, 'remote')).toBeNull();
  });

  it('enforces brute-force rate limiting on repeated invalid pairing attempts', () => {
    const ip = '198.51.100.77';
    for (let i = 0; i < 3; i++) {
      const r = auth.exchangePairingCode('bad-code', 'Bad', 'curl', ip);
      expect(r.ok).toBe(false);
    }
    const locked = auth.exchangePairingCode('bad-code', 'Bad', 'curl', ip);
    expect(locked.ok).toBe(false);
    if (!locked.ok) {
      expect(locked.status).toBe(429);
    }
  });

  it('enforces separate Shell PIN before remote clients can send raw PTY input over HTTP', async () => {
    const ctx = await createAgentHubServer({
      dbPath: null,
      startWatcher: false,
      forceRemoteAuth: true,
    });

    await new Promise<void>((resolve) => ctx.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = ctx.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated remote call is rejected with 401
      const unauth = await fetch(`${baseUrl}/api/state`);
      expect(unauth.status).toBe(401);

      // Pair device via code
      const session = await ctx.auth.createPairingSession(baseUrl);
      const pairRes = await fetch(`${baseUrl}/api/remote/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: session.code, deviceName: 'iPhone Test' }),
      });
      expect(pairRes.status).toBe(200);
      const { token } = (await pairRes.json()) as { token: string };

      // Authenticated state succeeds
      const stateRes = await fetch(`${baseUrl}/api/state`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(stateRes.status).toBe(200);

      // Set Shell PIN
      ctx.auth.setShellPin('246810');

      // Remote PTY input WITHOUT Shell PIN unlock is blocked with 403
      const blockedInput = await fetch(`${baseUrl}/api/tasks/nonexistent/input`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ input: 'ls -la' }),
      });
      expect(blockedInput.status).toBe(403);

      // Wrong PIN fails
      const wrongPin = await fetch(`${baseUrl}/api/remote/shell-unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin: '000000' }),
      });
      expect(wrongPin.status).toBe(403);

      // Correct PIN returns shellToken
      const unlockRes = await fetch(`${baseUrl}/api/remote/shell-unlock`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin: '246810' }),
      });
      expect(unlockRes.status).toBe(200);
      const { shellToken } = (await unlockRes.json()) as { shellToken: string };

      // Now PTY input passes Shell PIN gate (returns 200 with sent: false since task isn't running)
      const allowedInput = await fetch(`${baseUrl}/api/tasks/nonexistent/input`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-shell-token': shellToken,
        },
        body: JSON.stringify({ input: 'ls -la' }),
      });
      expect(allowedInput.status).toBe(200);
    } finally {
      await ctx.close();
    }
  });
});
