import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { AgentProfile, HubSettings, WsEvent } from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import { CodexPoolManager } from '../agents/codex-pool.js';
import { AgentProcessRunner, LocalProcessRunner } from '../agents/process-runner.js';
import { recoverInterruptedTasks } from '../agents/recover-tasks.js';
import { GitWorktreeManager } from '../git/worktree-manager.js';
import { HybridQuotaEngine, ProbeCommandExecutor } from '../quota/quota-engine.js';
import { CriticEvaluator, LeadOrchestrator } from '../orchestrator/lead-orchestrator.js';
import { LocalMcpServer } from '../orchestrator/mcp-server.js';
import { RemoteAuthManager } from '../security/remote-auth.js';
import {
  createHostAndOriginMiddleware,
  extractClientIp,
  isAllowedHost,
  isAllowedOrigin,
  resolveRequestPort,
} from '../security/http-security.js';
import {
  generateAndWriteLocalToken,
  resolveLocalTokenPath,
} from '../security/local-token.js';
import {
  AuthenticatedRequest,
  createAuthorizationMiddleware,
} from '../security/rbac.js';
import {
  clampHandoffLoops,
  validateProfilePayload,
  validateSettingsPatch,
} from '../security/validation.js';

export interface CreateDaemonAppOptions {
  dbPath?: string | null;
  webUiDistDir?: string;
  probeExecutor?: ProbeCommandExecutor;
  processRunner?: AgentProcessRunner;
  criticEvaluator?: CriticEvaluator;
  startWatcher?: boolean;
  forceRemoteAuth?: boolean;
  localTokenPath?: string;
  onShutdown?: () => Promise<void> | void;
}

export interface AgentHubServerContext {
  app: express.Express;
  server: http.Server;
  wss: WebSocketServer;
  db: AgentHubDatabase;
  pool: CodexPoolManager;
  quota: HybridQuotaEngine;
  worktrees: GitWorktreeManager;
  orchestrator: LeadOrchestrator;
  mcp: LocalMcpServer;
  auth: RemoteAuthManager;
  localAdminToken: string;
  localTokenPath: string;
  agentToken: string;
  broadcast: (event: WsEvent) => void;
  close: () => Promise<void>;
}

export async function createAgentHubServer(
  options: CreateDaemonAppOptions = {},
): Promise<AgentHubServerContext> {
  const db = await AgentHubDatabase.create(options.dbPath ?? null);
  await recoverInterruptedTasks(db);
  let ephemeralTokenDir: string | null = null;
  let localTokenPath: string;
  if (options.localTokenPath || process.env.AGENTHUB_LOCAL_TOKEN_PATH) {
    localTokenPath = resolveLocalTokenPath(options.localTokenPath);
  } else if (options.dbPath === null || options.dbPath === undefined) {
    ephemeralTokenDir = path.join(os.tmpdir(), `agenthub-token-${crypto.randomBytes(8).toString('hex')}`);
    localTokenPath = path.join(ephemeralTokenDir, 'local.token');
  } else {
    localTokenPath = resolveLocalTokenPath();
  }
  const localAdminToken = generateAndWriteLocalToken(localTokenPath);
  const agentToken = crypto.randomBytes(32).toString('hex');
  const pool = new CodexPoolManager(db);
  const worktrees = new GitWorktreeManager();
  const auth = new RemoteAuthManager(db);
  const runner = options.processRunner ?? new LocalProcessRunner();

  const clients = new Set<WebSocket>();
  const broadcast = (event: WsEvent): void => {
    const payload = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  };

  const quota = new HybridQuotaEngine(db, pool, options.probeExecutor);
  quota.onQuotaUpdate((snapshot) => {
    broadcast({ type: 'quota_updated', snapshot });
  });
  quota.onQuotaDelta((delta) => {
    broadcast({ type: 'quota_delta', delta });
  });
  if (options.startWatcher !== false) {
    quota.startWatcher();
  }

  let httpServerRef: http.Server | null = null;
  const orchestrator = new LeadOrchestrator(
    db,
    pool,
    quota,
    worktrees,
    runner,
    broadcast,
    options.criticEvaluator,
    agentToken,
    () => {
      const addr = httpServerRef?.address();
      const activePort =
        addr && typeof addr === 'object' && addr.port > 0
          ? addr.port
          : db.getSettings().remotePort;
      return `http://127.0.0.1:${activePort}/mcp`;
    },
  );
  const mcp = new LocalMcpServer(orchestrator);

  const app = express();
  app.use(createHostAndOriginMiddleware(() => db.getSettings()));
  app.use(express.json({ limit: '5mb' }));

  // Centralized default-deny scope-based RBAC for /api/* and /mcp
  app.use(
    createAuthorizationMiddleware({
      localAdminToken,
      agentToken,
      verifyRemoteToken: (token) => {
        const res = auth.verifyJwtDetailed(token, 'remote');
        if (!res.ok) {
          return {
            ok: false,
            code: res.code,
            error: res.error,
          };
        }
        return { ok: true, deviceId: res.payload.sub, name: res.payload.name };
      },
    }),
  );

  // Public health check
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'agenthub-daemon',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
  });

  // Local admin-only graceful shutdown (used by Tauri desktop shell)
  let shuttingDown = false;
  app.post('/api/shutdown', (_req, res) => {
    const firstCall = !shuttingDown;
    shuttingDown = true;
    res.status(200).json({ ok: true, shuttingDown: true });
    if (firstCall) {
      res.once('finish', () => {
        const handler = options.onShutdown ?? close;
        void Promise.resolve(handler()).catch(() => {});
      });
    }
  });

  // Public pairing code exchange (rate-limited)
  app.post('/api/remote/pair', (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    const deviceName = String(req.body?.deviceName ?? 'iPhone Safari');
    const ua = String(req.headers['user-agent'] ?? 'unknown');
    const result = auth.exchangePairingCode(code, deviceName, ua, extractClientIp(req, db.getSettings()));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      token: result.token,
      refreshToken: result.refreshToken,
      expiresAt: result.expiresAt,
      device: result.device,
    });
  });

  // Public device-bound refresh token exchange
  app.post('/api/remote/refresh', (req, res) => {
    const refreshToken = String(req.body?.refreshToken ?? '');
    const result = auth.refreshRemoteSession(refreshToken, extractClientIp(req, db.getSettings()));
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
      return;
    }
    res.json({
      token: result.token,
      refreshToken: result.refreshToken,
      expiresAt: result.expiresAt,
      device: result.device,
    });
  });



  // Single-use 30s WebSocket ticket
  app.post('/api/ws-ticket', (req: AuthenticatedRequest, res) => {
    if (!req.auth || (req.auth.scope !== 'admin' && req.auth.scope !== 'remote')) {
      res.status(403).json({ error: 'Không có quyền cấp WebSocket ticket.' });
      return;
    }
    const issued = auth.issueWsTicket({
      scope: req.auth.scope,
      actor: req.auth.actor,
      deviceId: req.auth.deviceId,
    });
    res.json(issued);
  });

  // Bootstrap state
  app.get('/api/state', (_req, res) => {
    res.json({
      settings: db.getSettings(),
      profiles: db.listProfiles(),
      snapshots: quota.getLatestSnapshots(),
      tasks: db.listTasks(50),
      approvals: db.listApprovals(),
      chat: db.listChatMessages(150),
      devices: auth.listDevices(),
      hasShellPin: auth.hasShellPin(),
      deltas: db.listQuotaDeltas(30),
    });
  });

  // Profiles CRUD
  app.get('/api/profiles', (_req, res) => {
    res.json({ profiles: db.listProfiles() });
  });

  app.post('/api/profiles', (req, res) => {
    const checked = validateProfilePayload(req.body, true);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const body = checked.data;
    const cliCommand = body.cliCommand!;
    const probeCommand = /\s/.test(cliCommand) ? `"${cliCommand}"` : cliCommand;
    const profile: AgentProfile = {
      id: body.id!,
      name: body.name!,
      provider: body.provider ?? 'custom',
      enabled: body.enabled ?? true,
      poolGroup: body.poolGroup ?? null,
      codexHome: body.codexHome,
      cliCommand,
      cliArgs: body.cliArgs ?? [],
      promptInput: body.promptInput,
      quotaProbeCommand: body.quotaProbeCommand ?? `${probeCommand} status`,
      env: body.env,
      cooldownUntil: null,
      cooldownReason: null,
      lastError: null,
    };
    db.upsertProfile(profile);
    quota.refreshWatcherTargets();
    const profiles = db.listProfiles();
    broadcast({ type: 'profiles_updated', profiles });
    res.status(201).json({ profile });
  });

  app.put('/api/profiles/:id', (req, res) => {
    const existing = db.getProfile(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Không tìm thấy agent profile.' });
      return;
    }
    const checked = validateProfilePayload(req.body, false);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const updated: AgentProfile = {
      ...existing,
      ...checked.data,
      id: existing.id,
    };
    db.upsertProfile(updated);
    quota.refreshWatcherTargets();
    const profiles = db.listProfiles();
    broadcast({ type: 'profiles_updated', profiles });
    res.json({ profile: updated });
  });

  app.delete('/api/profiles/:id', (req, res) => {
    const deleted = db.deleteProfile(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Không tìm thấy agent profile.' });
      return;
    }
    quota.refreshWatcherTargets();
    const profiles = db.listProfiles();
    broadcast({ type: 'profiles_updated', profiles });
    res.json({ ok: true });
  });

  app.post('/api/profiles/:id/test-probe', async (req, res) => {
    try {
      const snapshot = await quota.preCheck(req.params.id, {
        forceRefresh: true,
        source: 'probe',
      });
      res.json({ snapshot });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/profiles/:id/clear-cooldown', (req, res) => {
    const existing = db.getProfile(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Không tìm thấy agent profile.' });
      return;
    }
    const updated = db.upsertProfile({
      ...existing,
      cooldownUntil: null,
      cooldownReason: null,
    });
    broadcast({ type: 'profiles_updated', profiles: db.listProfiles() });
    res.json({ profile: updated });
  });

  // Quota endpoints
  app.get('/api/quota', (_req, res) => {
    res.json({
      snapshots: quota.getLatestSnapshots(),
      deltas: db.listQuotaDeltas(30),
    });
  });

  app.post('/api/quota/refresh', async (_req, res) => {
    const map = await quota.preCheckAll(true);
    const snapshots: Record<string, unknown> = {};
    for (const [k, v] of map.entries()) snapshots[k] = v;
    res.json({ snapshots });
  });

  app.get('/api/quota/history', (req, res) => {
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : undefined;
    res.json({ history: db.listQuotaHistory(agentId, 100) });
  });

  // Settings
  app.get('/api/settings', (_req, res) => {
    res.json({ settings: db.getSettings() });
  });

  app.put('/api/settings', (req, res) => {
    const checked = validateSettingsPatch(req.body);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const current = db.getSettings();
    const body = checked.patch;
    const updated: HubSettings = {
      ...current,
      ...body,
      maxHandoffLoops: clampHandoffLoops(body.maxHandoffLoops ?? current.maxHandoffLoops),
      codexPool: {
        ...current.codexPool,
        ...(body.codexPool ?? {}),
      },
    };
    db.saveSettings(updated);
    broadcast({ type: 'settings_updated', settings: updated });
    res.json({ settings: updated });
  });

  // Tasks
  app.get('/api/tasks', (_req, res) => {
    res.json({ tasks: db.listTasks(100) });
  });

  app.post('/api/tasks/dispatch', async (req, res) => {
    const { title, prompt, repoPath, executorTarget, criticAgentId } = req.body as Record<
      string,
      unknown
    >;
    if (!prompt || typeof prompt !== 'string') {
      res.status(400).json({ error: 'Thiếu nội dung prompt cho task.' });
      return;
    }
    try {
      const result = await orchestrator.dispatchTask({
        title: typeof title === 'string' && title.trim() ? title.trim() : prompt.slice(0, 64),
        prompt,
        repoPath: typeof repoPath === 'string' ? repoPath : undefined,
        executorTarget: typeof executorTarget === 'string' ? executorTarget : undefined,
        criticAgentId: typeof criticAgentId === 'string' ? criticAgentId : undefined,
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/tasks/:id', (req, res) => {
    const task = orchestrator.getTaskStatus(req.params.id);
    if (!task) {
      res.status(404).json({ error: 'Không tìm thấy task.' });
      return;
    }
    res.json({ task });
  });

  app.get('/api/tasks/:id/logs', (req, res) => {
    const task = db.getTask(req.params.id);
    if (!task) {
      res.status(404).json({ error: 'Không tìm thấy task.' });
      return;
    }
    orchestrator.flushLogs();
    const afterRaw = Number(req.query.after ?? 0);
    const limitRaw = Number(req.query.limit ?? 200);
    const after = Number.isFinite(afterRaw) && afterRaw >= 0 ? Math.trunc(afterRaw) : 0;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(1000, Math.trunc(limitRaw)) : 200;
    const page = db.getTaskLogs(req.params.id, after, limit);
    res.json({ taskId: req.params.id, after, ...page });
  });

  app.get('/api/tasks/:id/diff', async (req, res) => {
    try {
      const diff = await orchestrator.readTaskDiff(req.params.id);
      res.json({ taskId: req.params.id, diff });
    } catch (err: unknown) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Raw PTY / Stdin input — requires separate Shell PIN for remote clients!
  app.post('/api/tasks/:id/input', (req: AuthenticatedRequest, res) => {
    const isAdmin = req.auth?.scope === 'admin';
    if (!isAdmin) {
      const shellToken =
        typeof req.headers['x-shell-token'] === 'string' ? req.headers['x-shell-token'] : undefined;
      if (!auth.verifyShellAccess(shellToken)) {
        res.status(403).json({
          error: 'Yêu cầu mở khóa Shell PIN trước khi gửi lệnh trực tiếp vào Terminal từ xa.',
          requiresShellPin: true,
        });
        return;
      }
    }
    const input = String(req.body?.input ?? '');
    const result = orchestrator.sendFollowup(req.params.id, input);
    res.json(result);
  });

  app.post('/api/tasks/:id/kill', async (req, res) => {
    try {
      const result = await orchestrator.killTask(req.params.id);
      res.json({ ok: true, ...result });
    } catch {
      res.status(500).json({ ok: false, error: 'Không thể xác nhận cây tiến trình đã dừng.' });
    }
  });

  app.post('/api/tasks/:id/critic', async (req, res) => {
    try {
      const review = await orchestrator.askCritic(
        req.params.id,
        typeof req.body?.criticAgentId === 'string' ? req.body.criticAgentId : undefined,
      );
      res.json({ review });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/kill-switch', async (_req, res) => {
    const result = await orchestrator.triggerKillSwitch();
    res.status(result.failedTaskIds.length ? 500 : 200).json({
      ok: result.failedTaskIds.length === 0,
      ...result,
      ...(result.failedTaskIds.length ? { error: 'Không thể xác nhận mọi cây tiến trình đã dừng.' } : {}),
    });
  });

  // Approvals
  app.get('/api/approvals', (_req, res) => {
    res.json({ approvals: db.listApprovals() });
  });

  app.post('/api/approvals/:id/resolve', async (req: AuthenticatedRequest, res) => {
    if (!req.auth || (req.auth.scope !== 'admin' && req.auth.scope !== 'remote')) {
      res.status(403).json({ error: 'Chỉ admin hoặc remote mới có quyền phê duyệt.' });
      return;
    }
    const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
    try {
      const result = await orchestrator.resolveApproval(req.params.id, decision, {
        resolvedBy: req.auth.actor,
        resolvedScope: req.auth.scope,
        resolvedDeviceId: req.auth.deviceId ?? null,
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Chat with Lead Agent
  app.get('/api/chat', (_req, res) => {
    res.json({ messages: db.listChatMessages(200) });
  });

  app.post('/api/chat', async (req, res) => {
    const content = String(req.body?.content ?? '').trim();
    if (!content) {
      res.status(400).json({ error: 'Nội dung tin nhắn không được để trống.' });
      return;
    }
    const result = await orchestrator.handleLeadChat(content);
    res.json(result);
  });

  // Remote Pairing & Shell PIN management
  app.post('/api/remote/pairing', async (req, res) => {
    const settings = db.getSettings();
    const baseUrl =
      typeof req.body?.baseUrl === 'string' && req.body.baseUrl.trim()
        ? req.body.baseUrl.trim()
        : settings.remotePublicUrl || `http://localhost:${settings.remotePort}`;
    const session = await auth.createPairingSession(baseUrl);
    res.json(session);
  });

  app.get('/api/remote/devices', (_req, res) => {
    res.json({ devices: auth.listDevices(), hasShellPin: auth.hasShellPin() });
  });

  app.post('/api/remote/devices/:id/revoke', (req, res) => {
    const ok = auth.revokeDevice(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Không tìm thấy thiết bị.' });
      return;
    }
    res.json({ ok: true, devices: auth.listDevices() });
  });

  app.post('/api/remote/shell-pin', (req, res) => {
    const pin = String(req.body?.pin ?? '');
    const oldPin = typeof req.body?.oldPin === 'string' ? req.body.oldPin : undefined;
    try {
      auth.setShellPin(pin, oldPin);
      res.json({ ok: true, hasShellPin: true });
    } catch (err: unknown) {
      const status =
        typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/remote/shell-unlock', (req: AuthenticatedRequest, res) => {
    const pin = String(req.body?.pin ?? '');
    if (!req.auth) {
      res.status(401).json({ error: 'Thiếu Bearer token xác thực.' });
      return;
    }
    if (req.auth.scope === 'admin') {
      const check = auth.verifyShellPin(pin, 'admin', extractClientIp(req, db.getSettings()));
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      res.json({ ok: true, shellToken: 'admin-unlocked', expiresAt: new Date(Date.now() + 900_000).toISOString() });
      return;
    }
    const result = auth.unlockShellSession(req.auth.rawToken, pin, extractClientIp(req, db.getSettings()));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  // Local MCP Server Streamable HTTP endpoint (POST / GET / DELETE)
  app.all('/mcp', (req, res) => {
    void mcp.handleHttpRequest(req, res);
  });

  // Static Web UI serving (for Tauri Desktop & iPhone PWA)
  const webUiDir = options.webUiDistDir;
  if (webUiDir && fs.existsSync(webUiDir)) {
    app.use(express.static(webUiDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(webUiDir, 'index.html'));
    });
  }

  const server = http.createServer(app);
  httpServerRef = server;
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols.has('agenthub-v1')) return 'agenthub-v1';
      return false;
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const settings = db.getSettings();
    const activePort = resolveRequestPort(req, settings.remotePort);
    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${activePort}`);

    if (parsedUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // 1. Validate Host header (anti-DNS-rebinding)
    if (!isAllowedHost(req.headers.host, activePort, settings.remotePublicUrl)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // 2. Validate Origin header against allowlist
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.length > 0) {
      if (!isAllowedOrigin(originHeader, activePort, settings.remotePublicUrl)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    // 3. Strictly reject legacy ?token=... query string
    if (parsedUrl.searchParams.has('token')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // 4. Extract single-use 30s ticket from Sec-WebSocket-Protocol or ?ticket=
    let ticket = '';
    const protoHeader = req.headers['sec-websocket-protocol'];
    if (typeof protoHeader === 'string' && protoHeader.trim()) {
      const parts = protoHeader.split(',').map((p) => p.trim());
      const ticketProto = parts.find((p) => p.startsWith('agenthub-ticket.'));
      if (ticketProto) {
        ticket = ticketProto.slice('agenthub-ticket.'.length);
      }
    }
    if (!ticket) {
      ticket = parsedUrl.searchParams.get('ticket') ?? '';
    }

    const verified = auth.consumeWsTicket(ticket);
    if (!verified) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
  });

  const close = async (): Promise<void> => {
    quota.stopWatcher();
    await mcp.close();
    await orchestrator.triggerKillSwitch();
    orchestrator.flushLogs();
    for (const ws of clients) {
      ws.close();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    if (ephemeralTokenDir) {
      try {
        fs.rmSync(ephemeralTokenDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  };

  return {
    app,
    server,
    wss,
    db,
    pool,
    quota,
    worktrees,
    orchestrator,
    mcp,
    auth,
    localAdminToken,
    localTokenPath,
    agentToken,
    broadcast,
    close,
  };
}
