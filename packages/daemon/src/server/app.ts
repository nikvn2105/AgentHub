import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import type { Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  AgentProfile,
  ApplyResultMode,
  AssistantAskResult,
  ChatAttachment,
  ChatMessage,
  HubSettings,
  TaskUrgency,
  toSpokenReply,
  WorktreeBaseStrategy,
  WsEvent,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import { CodexPoolManager } from '../agents/codex-pool.js';
import { resolveExecutable } from '../agents/executable.js';
import {
  DEFAULT_ALWAYS_ON_SKILLS,
  listSharedSkillCatalog,
  syncSharedSkills,
} from '../agents/skills-sync.js';
import { AgentProcessRunner, LocalProcessRunner } from '../agents/process-runner.js';
import { recoverInterruptedTasks } from '../agents/recover-tasks.js';
import { GitWorktreeManager, resolveWorktreesBaseDir } from '../git/worktree-manager.js';
import { HybridQuotaEngine, ProbeCommandExecutor } from '../quota/quota-engine.js';
import { createDaemonLogger } from '../observability/logger.js';
import { computeAnalyticsSummary } from '../observability/analytics.js';
import { WebPushService } from '../observability/push-service.js';
import { CriticEvaluator, LeadOrchestrator } from '../orchestrator/lead-orchestrator.js';
import { LocalMcpServer } from '../orchestrator/mcp-server.js';
import { TaskSchedulerService } from '../orchestrator/scheduler-service.js';
import { RemoteAuthManager } from '../security/remote-auth.js';
import { MAX_MEDIA_BYTES, MediaStore } from './media.js';

const execFileAsync = promisify(execFile);
const questionAnswerSchema = z.strictObject({
  answers: z.record(z.string().regex(/^[0-3]$/), z.array(z.string()).max(4)),
  note: z.string().trim().max(2000).optional(),
});

async function probeCliVersion(cmd: string): Promise<{ installed: boolean; version: string | null; path: string | null }> {
  try {
    const resolved = resolveExecutable(cmd);
    if (!resolved) {
      return { installed: false, version: null, path: null };
    }
    const { stdout, stderr } = await execFileAsync(resolved, ['--version'], {
      timeout: 2000,
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved),
    });
    const line = (stdout || stderr || '').trim().split(/\r?\n/)[0] ?? '';
    return {
      installed: true,
      version: line || 'unknown',
      path: resolved,
    };
  } catch {
    return { installed: false, version: null, path: null };
  }
}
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
  assistantAskSchema,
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
  const logger = createDaemonLogger(
    options.dbPath ? path.join(path.dirname(options.dbPath), 'logs', 'daemon-structured.log') : undefined,
  );
  const pushService = new WebPushService(db);
  const pool = new CodexPoolManager(db);
  const worktrees = new GitWorktreeManager(db);
  const auth = new RemoteAuthManager(db);
  const runner = options.processRunner ?? new LocalProcessRunner();

  const clients = new Set<WebSocket>();
  const WS_REPLAY_LIMIT = 500;
  let wsSeq = 0;
  const wsEventBuffer: Array<{ seq: number; payload: string }> = [];
  const notifiedFinishedTasks = new Set<string>();

  const broadcast = (event: WsEvent): void => {
    const seq = ++wsSeq;
    const enriched = { ...event, seq } as WsEvent;
    const payload = JSON.stringify(enriched);
    wsEventBuffer.push({ seq, payload });
    if (wsEventBuffer.length > WS_REPLAY_LIMIT) {
      wsEventBuffer.splice(0, wsEventBuffer.length - WS_REPLAY_LIMIT);
    }
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
    if (event.type === 'approval_created') {
      void pushService.notifyApproval(event.approval).catch((err) => {
        logger.warn({ err }, 'Web Push notification failed');
      });
    } else if (
      event.type === 'task_updated' &&
      !event.task.id.startsWith('lead_chat_') &&
      (event.task.status === 'completed' || event.task.status === 'failed' || event.task.status === 'review_needed')
    ) {
      const key = `${event.task.id}:${event.task.status}`;
      if (!notifiedFinishedTasks.has(key)) {
        notifiedFinishedTasks.add(key);
        if (notifiedFinishedTasks.size > 300) notifiedFinishedTasks.clear();
        void pushService.notifyTaskFinished(event.task).catch((err) => {
          logger.warn({ err }, 'Task finished Web Push notification failed');
        });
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

  const mediaDir = options.dbPath
    ? path.join(path.dirname(options.dbPath), 'media')
    : path.join(os.tmpdir(), `agenthub-media-${crypto.randomBytes(4).toString('hex')}`);
  const mediaStore = new MediaStore(mediaDir);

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
    mediaStore,
  );
  const mcp = new LocalMcpServer(orchestrator);
  const scheduler = new TaskSchedulerService(
    db,
    () => quota.getLatestSnapshots(),
    async (job) => {
      const settings = db.getSettings();
      const targetRepo = job.repoId
        ? settings.repos.find((r) => r.id === job.repoId)?.path
        : undefined;
      const res = await orchestrator.dispatchTask({
        title: `[Lịch] ${job.name}`,
        prompt: job.prompt,
        repoPath: targetRepo,
        requestedByAgentId: settings.leadAgentId,
      });
      return res.message;
    },
  );
  if (options.startWatcher !== false) {
    scheduler.start(30_000);
  }

  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupController: AbortController | undefined;
  let cleanupRun: ReturnType<GitWorktreeManager['cleanupFinishedWorktrees']> | undefined;
  let closing = false;
  const runWorktreeCleanup = () => {
    if (cleanupRun) return cleanupRun;
    cleanupController = new AbortController();
    cleanupRun = worktrees.cleanupFinishedWorktrees({
      signal: cleanupController.signal,
      isTaskBusy: (taskId) => orchestrator.isTaskExecuting(taskId),
      onError: (taskId, err) => logger.warn({ taskId, err }, 'Worktree cleanup failed'),
      onLowDisk: ({ freeGbAfter, removedWorktrees }) => {
        const lastNotice = db.getKv<number>('worktree_cleanup_last_notice');
        if (lastNotice !== null && Date.now() - lastNotice < 6 * 3_600_000) return;
        orchestrator.postChatMessage({
          id: `chat_${crypto.randomBytes(6).toString('hex')}`,
          role: 'system',
          agentId: null,
          content: `Ổ đĩa còn ${freeGbAfter.toFixed(1)} GB — đã dọn ${removedWorktrees} worktree cũ`,
          createdAt: new Date().toISOString(),
        });
        db.setKv('worktree_cleanup_last_notice', Date.now());
      },
    }).finally(() => {
      cleanupRun = undefined;
      cleanupController = undefined;
    });
    return cleanupRun;
  };
  const scheduleWorktreeCleanup = (delay: number) => {
    cleanupTimer = setTimeout(() => {
      scheduleWorktreeCleanup(30 * 60_000);
      if (db.getSettings().worktreeCleanupEnabled) {
        void runWorktreeCleanup().catch((err) => logger.warn({ err }, 'Worktree cleanup failed'));
      }
    }, delay);
    cleanupTimer.unref();
  };
  const stopWorktreeCleanup = () => {
    clearTimeout(cleanupTimer);
    cleanupController?.abort();
  };
  if (options.startWatcher !== false) scheduleWorktreeCleanup(60_000);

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
    db.recordAudit({
      action: 'device_paired',
      actor: result.device.name,
      scope: 'remote',
      deviceId: result.device.id,
      targetId: result.device.id,
      details: { message: `Ghép thiết bị mới: ${result.device.name}`, deviceName: result.device.name },
    });
    logger.info({ deviceId: result.device.id, deviceName: result.device.name }, 'Remote device paired');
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
  app.get('/api/state', (req: AuthenticatedRequest, res) => {
    res.json({
      settings: db.getSettings(),
      canManageWorktrees: req.auth?.scope === 'admin',
      profiles: db.listProfiles(),
      snapshots: quota.getLatestSnapshots(),
      tasks: db.listTasks(50),
      approvals: db.listApprovals(),
      chat: db.listChatMessages(150),
      conversations: db.listConversations(),
      devices: auth.listDevices(),
      hasShellPin: auth.hasShellPin(),
      deltas: db.listQuotaDeltas(30),
      skills: listSharedSkillCatalog().map((s) => ({ name: s.name, description: s.description })),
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
        awaitLive: true,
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

  app.put('/api/settings', (req: AuthenticatedRequest, res) => {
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
    db.recordAudit({
      action: 'settings_updated',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      details: { keys: Object.keys(body), message: `Cập nhật settings: ${Object.keys(body).join(', ')}` },
    });
    logger.info({ keys: Object.keys(body), actor: req.auth?.actor }, 'Settings updated');
    broadcast({ type: 'settings_updated', settings: updated });
    res.json({ settings: updated });
  });

  app.post('/api/maintenance/cleanup-worktrees', async (_req, res) => {
    if (closing) {
      res.status(503).json({ error: 'Daemon đang tắt.' });
      return;
    }
    try {
      res.json(await runWorktreeCleanup());
    } catch (err) {
      logger.warn({ err }, 'Manual worktree cleanup failed');
      res.status(500).json({ error: 'Không thể hoàn tất việc dọn worktree.' });
    }
  });

  // Safe remote/admin session role, autonomy mode & agent admin mode switch
  const SESSION_ROLE_KEYS = new Set([
    'leadAgentId',
    'executorTarget',
    'criticAgentId',
    'criticSkipTrivial',
    'leadModel',
    'leadReasoningEffort',
    'executorModel',
    'executorReasoningEffort',
    'autonomyMode',
    'agentAdminMode',
  ]);
  const VALID_AUTONOMY_MODES = new Set(['advisory', 'supervised', 'autonomous']);
  const VALID_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  const MODEL_SLUG_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
  app.put('/api/session/roles', (req: AuthenticatedRequest, res) => {
    const raw = req.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'Payload không hợp lệ.' });
      return;
    }
    const keys = Object.keys(raw as Record<string, unknown>);
    if (keys.length === 0) {
      res.status(400).json({ error: 'Cần truyền ít nhất 1 trường vai trò hoặc chế độ.' });
      return;
    }
    for (const k of keys) {
      if (!SESSION_ROLE_KEYS.has(k)) {
        res.status(400).json({ error: `Trường "${k}" chỉ được thay đổi bởi Admin trên PC.` });
        return;
      }
    }
    const body = raw as Record<string, unknown>;
    const profileIds = new Set(db.listProfiles().map((p) => p.id));
    const current = db.getSettings();
    const patch: Partial<HubSettings> = {};

    if (body.leadAgentId !== undefined) {
      if (typeof body.leadAgentId !== 'string' || !profileIds.has(body.leadAgentId)) {
        res.status(400).json({ error: 'Lead Agent không tồn tại.' });
        return;
      }
      patch.leadAgentId = body.leadAgentId;
    }
    if (body.executorTarget !== undefined) {
      if (
        typeof body.executorTarget !== 'string' ||
        (body.executorTarget !== 'codex-pool' && !profileIds.has(body.executorTarget))
      ) {
        res.status(400).json({ error: 'Executor không tồn tại.' });
        return;
      }
      patch.executorTarget = body.executorTarget;
    }
    if (body.criticAgentId !== undefined) {
      if (typeof body.criticAgentId !== 'string' || !profileIds.has(body.criticAgentId)) {
        res.status(400).json({ error: 'Critic Agent không tồn tại.' });
        return;
      }
      patch.criticAgentId = body.criticAgentId;
    }
    if (body.criticSkipTrivial !== undefined) {
      if (typeof body.criticSkipTrivial !== 'boolean') {
        res.status(400).json({ error: 'criticSkipTrivial phải là boolean.' });
        return;
      }
      patch.criticSkipTrivial = body.criticSkipTrivial;
    }
    for (const mk of ['leadModel', 'executorModel'] as const) {
      if (body[mk] !== undefined) {
        const v = typeof body[mk] === 'string' ? body[mk].trim() : '';
        if (v && !MODEL_SLUG_RE.test(v)) {
          res.status(400).json({ error: `${mk} không hợp lệ.` });
          return;
        }
        patch[mk] = v || 'auto';
      }
    }
    for (const ek of ['leadReasoningEffort', 'executorReasoningEffort'] as const) {
      if (body[ek] !== undefined) {
        if (typeof body[ek] !== 'string' || !VALID_EFFORTS.has(body[ek])) {
          res.status(400).json({ error: `${ek} không hợp lệ.` });
          return;
        }
        patch[ek] = body[ek] as HubSettings['leadReasoningEffort'];
      }
    }
    if (body.autonomyMode !== undefined) {
      if (typeof body.autonomyMode !== 'string' || !VALID_AUTONOMY_MODES.has(body.autonomyMode)) {
        res.status(400).json({ error: 'Chế độ tự chủ không hợp lệ.' });
        return;
      }
      patch.autonomyMode = body.autonomyMode as HubSettings['autonomyMode'];
    }
    if (body.agentAdminMode !== undefined) {
      if (typeof body.agentAdminMode !== 'boolean') {
        res.status(400).json({ error: 'agentAdminMode phải là kiểu boolean.' });
        return;
      }
      // Enabling full-computer Agent Admin Mode from remote requires Shell PIN if one is configured
      if (body.agentAdminMode === true && req.auth?.scope === 'remote' && auth.hasShellPin()) {
        const shellToken =
          typeof req.headers['x-shell-token'] === 'string' ? req.headers['x-shell-token'] : undefined;
        if (!auth.verifyShellAccess(shellToken)) {
          res.status(403).json({
            error: 'Yêu cầu xác nhận Shell PIN trước khi bật Chế độ Admin toàn quyền máy tính từ xa.',
            requiresShellPin: true,
          });
          return;
        }
      }
      patch.agentAdminMode = body.agentAdminMode;
    }

    const updated: HubSettings = { ...current, ...patch };
    db.saveSettings(updated);
    db.recordAudit({
      action:
        patch.agentAdminMode !== undefined
          ? patch.agentAdminMode
            ? 'agent_admin_mode_enabled'
            : 'agent_admin_mode_disabled'
          : 'session_roles_updated',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      details: patch,
    });
    if (patch.agentAdminMode !== undefined && patch.agentAdminMode !== Boolean(current.agentAdminMode)) {
      db.resetLeadSessions(updated.leadAgentId);
      orchestrator.postChatMessage({
        id: `chat_${crypto.randomBytes(6).toString('hex')}`,
        role: 'system',
        agentId: null,
        content: patch.agentAdminMode
          ? '⚠️ ĐÃ BẬT CHẾ ĐỘ ADMIN TOÀN QUYỀN MÁY TÍNH: Agent được phép đọc, ghi, xóa, cài đặt và chạy lệnh PowerShell/CMD/agent-desktop trên toàn bộ máy tính.'
          : 'Đã TẮT Chế độ Admin toàn quyền máy tính (quay về chỉ thao tác trong thư mục dự án).',
        createdAt: new Date().toISOString(),
      });
    }
    logger.info({ patch, actor: req.auth?.actor, scope: req.auth?.scope }, 'Session roles updated');
    broadcast({ type: 'settings_updated', settings: updated });
    res.json({ settings: updated });
  });

  // Create new project folder inside AgentHub/projects and open a fresh Lead session
  const resolveProjectsRoot = (): string => {
    const base = process.env.AGENTHUB_PROJECTS_ROOT?.trim() || path.resolve(process.cwd(), 'projects');
    fs.mkdirSync(base, { recursive: true });
    return base;
  };

  app.post('/api/projects', async (req: AuthenticatedRequest, res) => {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!rawName || rawName.length > 80) {
      res.status(400).json({ error: 'Tên dự án phải từ 1 đến 80 ký tự.' });
      return;
    }
    if (/[<>:"/\\|?*\x00-\x1f]/.test(rawName) || rawName === '.' || rawName === '..' || rawName.includes('..')) {
      res.status(400).json({ error: 'Tên dự án không được chứa ký tự đường dẫn (/, \\, .., :, *, ?, ", <, >, |).' });
      return;
    }
    const projectsRoot = resolveProjectsRoot();
    const projectDir = path.resolve(projectsRoot, rawName);
    const rel = path.relative(projectsRoot, projectDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      res.status(400).json({ error: 'Tên dự án không hợp lệ.' });
      return;
    }

    try {
      fs.mkdirSync(projectDir, { recursive: true });
      // Initialize git repo if not already a git repo so isolated worktrees work immediately
      if (!fs.existsSync(path.join(projectDir, '.git'))) {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: projectDir, windowsHide: true });
        await execFileAsync('git', ['config', 'user.email', 'agenthub@local'], { cwd: projectDir, windowsHide: true });
        await execFileAsync('git', ['config', 'user.name', 'AgentHub'], { cwd: projectDir, windowsHide: true });
        const readmePath = path.join(projectDir, 'README.md');
        if (!fs.existsSync(readmePath)) {
          fs.writeFileSync(readmePath, `# ${rawName}\n`, 'utf8');
        }
        await execFileAsync('git', ['add', '.'], { cwd: projectDir, windowsHide: true });
        await execFileAsync('git', ['commit', '-m', `Init project ${rawName}`], { cwd: projectDir, windowsHide: true });
      }

      const current = db.getSettings();
      const existing = current.repos.find((r) => path.resolve(r.path).toLowerCase() === projectDir.toLowerCase());
      const repoEntry = existing ?? {
        id: `proj_${crypto.randomBytes(4).toString('hex')}`,
        name: rawName,
        path: projectDir,
        defaultBranch: 'main',
      };
      const nextRepos = existing ? current.repos : [repoEntry, ...current.repos];
      const nextAllowed = current.allowedWorkspaceRoots.some(
        (root) => path.resolve(root).toLowerCase() === path.resolve(projectsRoot).toLowerCase(),
      )
        ? current.allowedWorkspaceRoots
        : [...current.allowedWorkspaceRoots, projectsRoot];

      const updated: HubSettings = {
        ...current,
        repos: nextRepos,
        activeRepoId: repoEntry.id,
        allowedWorkspaceRoots: nextAllowed,
      };
      db.saveSettings(updated);

      // Reset Lead CLI session so the new project starts a clean conversation thread
      db.resetLeadSessions(updated.leadAgentId);

      orchestrator.postChatMessage({
        id: `chat_${crypto.randomBytes(6).toString('hex')}`,
        role: 'system',
        agentId: null,
        content: `Đã mở phiên mới cho dự án "${repoEntry.name}" (${repoEntry.path}).`,
        createdAt: new Date().toISOString(),
      });
      db.recordAudit({
        action: 'project_created',
        actor: req.auth?.actor ?? 'local-admin',
        scope: req.auth?.scope ?? 'admin',
        deviceId: req.auth?.deviceId ?? null,
        targetId: repoEntry.id,
        details: { name: repoEntry.name, path: repoEntry.path },
      });
      broadcast({ type: 'settings_updated', settings: updated });
      res.status(201).json({ project: repoEntry, settings: updated });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Không thể tạo thư mục dự án.' });
    }
  });

  app.post('/api/projects/select', (req: AuthenticatedRequest, res) => {
    const repoId = typeof req.body?.repoId === 'string' ? req.body.repoId.trim() : '';
    const current = db.getSettings();
    const target = current.repos.find((r) => r.id === repoId);
    if (!target) {
      res.status(404).json({ error: 'Không tìm thấy dự án.' });
      return;
    }
    const updated: HubSettings = { ...current, activeRepoId: target.id };
    db.saveSettings(updated);
    db.resetLeadSessions(updated.leadAgentId);
    orchestrator.postChatMessage({
      id: `chat_${crypto.randomBytes(6).toString('hex')}`,
      role: 'system',
      agentId: null,
      content: `Đã chuyển sang phiên dự án "${target.name}" (${target.path}).`,
      createdAt: new Date().toISOString(),
    });
    broadcast({ type: 'settings_updated', settings: updated });
    res.json({ project: target, settings: updated });
  });

  app.get('/api/skills', (_req, res) => {
    res.json({
      skills: listSharedSkillCatalog().map((s) => ({ name: s.name, description: s.description })),
      alwaysOnSkills: db.getSettings().alwaysOnSkills ?? DEFAULT_ALWAYS_ON_SKILLS,
    });
  });

  app.post('/api/skills/reload', (req: AuthenticatedRequest, res) => {
    const result = syncSharedSkills(db.listProfiles());
    db.recordAudit({
      action: 'skills_reloaded',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      details: {
        skillCount: result.skills.length,
        targetsSynced: result.targetsSynced,
        linked: result.linked,
        pruned: result.pruned,
      },
    });
    res.json(result);
  });

  // Tasks
  app.get('/api/tasks', (_req, res) => {
    res.json({ tasks: db.listTasks(100) });
  });

  app.post('/api/tasks/dispatch', async (req, res) => {
    const {
      title,
      prompt,
      repoPath,
      executorTarget,
      criticAgentId,
      model,
      reasoningEffort,
      modelReason,
      baseStrategy,
      allowNonGit,
      urgency,
    } = req.body as Record<string, unknown>;
    if (!prompt || typeof prompt !== 'string') {
      res.status(400).json({ error: 'Thiếu nội dung prompt cho task.' });
      return;
    }
    const parsedBaseStrategy: WorktreeBaseStrategy | undefined =
      baseStrategy === 'head' || baseStrategy === 'snapshot' ? baseStrategy : undefined;
    const parsedUrgency: TaskUrgency | undefined =
      urgency === 'low' || urgency === 'normal' || urgency === 'high' ? urgency : undefined;
    try {
      const result = await orchestrator.dispatchTask({
        title: typeof title === 'string' && title.trim() ? title.trim() : prompt.slice(0, 64),
        prompt,
        repoPath: typeof repoPath === 'string' ? repoPath : undefined,
        executorTarget: typeof executorTarget === 'string' ? executorTarget : undefined,
        criticAgentId: typeof criticAgentId === 'string' ? criticAgentId : undefined,
        model: typeof model === 'string' ? model : undefined,
        reasoningEffort:
          typeof reasoningEffort === 'string' && VALID_EFFORTS.has(reasoningEffort)
            ? (reasoningEffort as HubSettings['executorReasoningEffort'])
            : undefined,
        modelReason: typeof modelReason === 'string' ? modelReason : undefined,
        baseStrategy: parsedBaseStrategy,
        allowNonGit: allowNonGit === true,
        urgency: parsedUrgency,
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

  app.get('/api/tasks/:id/diff/files', async (req, res) => {
    try {
      const { files, ...info } = await orchestrator.readTaskDiffFiles(req.params.id);
      res.json({ taskId: req.params.id, ...files, ...info });
    } catch (err: unknown) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/tasks/:id/diff/file', async (req, res) => {
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!filePath) {
      res.status(400).json({ error: 'Thiếu tham số query ?path=...' });
      return;
    }
    try {
      const result = await orchestrator.readTaskFileDiff(req.params.id, filePath);
      res.json({ taskId: req.params.id, ...result });
    } catch (err: unknown) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/apply', async (req: AuthenticatedRequest, res) => {
    const modeRaw = req.body?.mode;
    const mode: ApplyResultMode =
      modeRaw === 'cherry-pick' || modeRaw === 'push-pr' ? modeRaw : 'merge';
    const targetBranch =
      typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
        ? req.body.targetBranch.trim()
        : undefined;
    try {
      if (req.body?.requireApproval === true || req.auth?.scope === 'agent') {
        const approval = await orchestrator.requestApplyResult(req.params.id, mode, targetBranch);
        res.json({ approval });
        return;
      }
      const applied = await orchestrator.applyTaskResult(req.params.id, mode, targetBranch);
      db.recordAudit({
        action: 'worktree_apply',
        actor: req.auth?.actor ?? 'local-admin',
        scope: req.auth?.scope ?? 'admin',
        deviceId: req.auth?.deviceId ?? null,
        targetId: req.params.id,
        details: { mode, ok: applied.ok, message: applied.message, conflicts: applied.conflicts },
      });
      res.json(applied);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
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

  app.post('/api/tasks/:id/kill', async (req: AuthenticatedRequest, res) => {
    try {
      const result = await orchestrator.killTask(req.params.id);
      db.recordAudit({
        action: 'task_killed',
        actor: req.auth?.actor ?? 'local-admin',
        scope: req.auth?.scope ?? 'admin',
        deviceId: req.auth?.deviceId ?? null,
        targetId: req.params.id,
        details: { pid: result.pid ?? null, message: `Dừng task ${req.params.id}` },
      });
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

  app.post('/api/kill-switch', async (req: AuthenticatedRequest, res) => {
    stopWorktreeCleanup();
    const result = await orchestrator.triggerKillSwitch();
    db.recordAudit({
      action: 'kill_switch',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      details: { killedCount: result.killedTaskIds.length, killedTaskIds: result.killedTaskIds },
    });
    logger.warn({ killedTaskIds: result.killedTaskIds, actor: req.auth?.actor }, 'Global kill switch triggered');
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
    if (req.auth.scope === 'remote' && db.getSettings().requirePinForRemoteApproval) {
      const shellToken =
        typeof req.headers['x-shell-token'] === 'string' ? req.headers['x-shell-token'] : undefined;
      if (!auth.verifyShellAccess(shellToken)) {
        res.status(403).json({
          error: 'Yêu cầu xác nhận Shell PIN trước khi duyệt từ xa.',
          requiresShellPin: true,
        });
        return;
      }
    }
    const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
    try {
      const result = await orchestrator.resolveApproval(req.params.id, decision, {
        resolvedBy: req.auth.actor,
        resolvedScope: req.auth.scope,
        resolvedDeviceId: req.auth.deviceId ?? null,
      });
      db.recordAudit({
        action: decision === 'approved' ? 'approval_approved' : 'approval_rejected',
        actor: req.auth.actor,
        scope: req.auth.scope,
        deviceId: req.auth.deviceId ?? null,
        targetId: req.params.id,
        details: { decision, title: result.approval.title, kind: result.approval.kind },
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/conversations', (_req, res) => {
    res.json({ conversations: db.listConversations() });
  });

  app.post('/api/conversations', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const conversation = db.createConversation(title || undefined);
    broadcast({ type: 'conversation_updated', conversation });
    res.status(201).json({ conversation });
  });

  app.patch('/api/conversations/:id', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title) {
      res.status(400).json({ error: 'Tên cuộc trò chuyện không được để trống.' });
      return;
    }
    const conversation = db.renameConversation(req.params.id, title);
    if (!conversation) {
      res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
      return;
    }
    broadcast({ type: 'conversation_updated', conversation });
    res.json({ conversation });
  });

  app.delete('/api/conversations/:id', (req, res) => {
    const result = db.deleteConversation(req.params.id);
    if (result === 'missing') {
      res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
      return;
    }
    if (result === 'last') {
      res.status(409).json({ error: 'Phải giữ lại ít nhất một cuộc trò chuyện.' });
      return;
    }
    broadcast({ type: 'conversation_deleted', conversationId: req.params.id });
    res.json({ ok: true });
  });

  const readConversationId = (req: Request, res: Response): string | undefined => {
    const requested = req.body?.conversationId ?? req.query.conversationId;
    if (requested === undefined) return db.defaultConversationId();
    if (typeof requested !== 'string' || !requested.trim()) {
      res.status(400).json({ error: 'Mã cuộc trò chuyện không hợp lệ.' });
      return;
    }
    const id = requested.trim();
    if (db.getConversation(id)) return id;
    res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
  };

  // Chat with Lead Agent (paginated newest-first reversed, supports ?before=<id>&limit=<n>)
  app.get('/api/chat', (req, res) => {
    const conversationId = readConversationId(req, res);
    if (!conversationId) return;
    const beforeId = typeof req.query.before === 'string' && req.query.before.trim() ? req.query.before.trim() : undefined;
    const limitRaw = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.trunc(limitRaw)) : 200;
    res.json({ messages: db.listChatMessages(limit, beforeId, conversationId) });
  });

  app.get('/api/chat/search', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    res.json({ matches: db.searchChatMessages(q, limit) });
  });

  app.get('/api/projects/:id/memory', (req, res) => {
    res.json({ memory: orchestrator.getProjectMemory(req.params.id) });
  });

  app.put('/api/projects/:id/memory', (req: AuthenticatedRequest, res) => {
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const memory = orchestrator.saveProjectMemory(content, req.params.id);
    db.recordAudit({
      action: 'project_memory_updated',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      targetId: memory.repoId,
      details: { length: memory.content.length },
    });
    res.json({ memory });
  });

  app.post('/api/tasks/batch-apply/preview', async (req, res) => {
    const taskIds = Array.isArray(req.body?.taskIds)
      ? (req.body.taskIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    if (taskIds.length === 0) {
      res.status(400).json({ error: 'Cần chọn ít nhất 1 task để kiểm tra gộp.' });
      return;
    }
    const preview = await orchestrator.previewBatchApply(taskIds);
    res.json(preview);
  });

  app.post('/api/tasks/batch-apply', async (req: AuthenticatedRequest, res) => {
    const taskIds = Array.isArray(req.body?.taskIds)
      ? (req.body.taskIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    if (taskIds.length === 0) {
      res.status(400).json({ error: 'Cần chọn ít nhất 1 task để gộp.' });
      return;
    }
    const mode = req.body?.mode === 'cherry-pick' ? 'cherry-pick' : 'merge';
    const targetBranch =
      typeof req.body?.targetBranch === 'string' && req.body.targetBranch.trim()
        ? req.body.targetBranch.trim()
        : undefined;
    const result = await orchestrator.executeBatchApply(taskIds, mode, targetBranch);
    db.recordAudit({
      action: 'batch_apply_executed',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      targetId: taskIds.join(','),
      details: { mode, ok: result.ok, count: taskIds.length },
    });
    res.json(result);
  });

  // Web Push notifications (iOS 16.4+ PWA & desktop browsers)
  app.get('/api/push/vapid-public-key', (_req, res) => {
    res.json({ publicKey: pushService.getPublicKey() });
  });

  app.post('/api/push/subscribe', (req: AuthenticatedRequest, res) => {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    const p256dh = typeof req.body?.keys?.p256dh === 'string' ? req.body.keys.p256dh.trim() : '';
    const authKey = typeof req.body?.keys?.auth === 'string' ? req.body.keys.auth.trim() : '';
    if (!endpoint || !p256dh || !authKey) {
      res.status(400).json({ error: 'Thiếu thông tin PushSubscription hợp lệ (endpoint, keys.p256dh, keys.auth).' });
      return;
    }
    const saved = pushService.saveSubscription({
      endpoint,
      keys: { p256dh, auth: authKey },
      deviceId: req.auth?.deviceId ?? null,
    });
    res.status(201).json({ ok: true, subscription: { endpoint: saved.endpoint, deviceId: saved.deviceId } });
  });

  app.post('/api/push/test', async (_req, res) => {
    const result = await pushService.sendTestNotification();
    res.json(result);
  });

  app.post('/api/chat/compact', async (req, res) => {
    const conversationId = readConversationId(req, res);
    if (!conversationId) return;
    try {
      const result = await orchestrator.compactLeadSession(conversationId);
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Scheduled Jobs (once / interval / quota_reset)
  app.get('/api/schedules', (_req, res) => {
    res.json({ jobs: scheduler.list() });
  });

  app.post('/api/schedules', (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const triggerKind = req.body?.triggerKind;
    if (!prompt) {
      res.status(400).json({ error: 'Thiếu nội dung lệnh/prompt cho lịch chạy.' });
      return;
    }
    if (triggerKind !== 'once' && triggerKind !== 'interval' && triggerKind !== 'quota_reset') {
      res.status(400).json({ error: 'triggerKind phải là once, interval hoặc quota_reset.' });
      return;
    }
    try {
      const job = scheduler.create({
        name: typeof req.body?.name === 'string' ? req.body.name : prompt.slice(0, 48),
        prompt,
        repoId: typeof req.body?.repoId === 'string' ? req.body.repoId : null,
        triggerKind,
        runAt: typeof req.body?.runAt === 'string' ? req.body.runAt : null,
        everyMinutes: typeof req.body?.everyMinutes === 'number' ? req.body.everyMinutes : Number(req.body?.everyMinutes ?? 60),
      });
      res.status(201).json({ job });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/schedules/:id/toggle', (req, res) => {
    const job = scheduler.toggle(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Không tìm thấy lịch chạy.' });
      return;
    }
    res.json({ job });
  });

  app.delete('/api/schedules/:id', (req, res) => {
    const removed = scheduler.remove(req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Không tìm thấy lịch chạy.' });
      return;
    }
    res.json({ ok: true });
  });

  // Daily / Weekly Analytics
  app.get('/api/analytics', (req, res) => {
    const days = Number(req.query.days ?? 7);
    res.json({ summary: computeAnalyticsSummary(db, Number.isFinite(days) ? days : 7) });
  });

  // Diagnostics & Unified Audit Log
  app.get('/api/diagnostics', async (_req, res) => {
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : db.getSettings().remotePort;
    const [codex, claude, agy] = await Promise.all([
      probeCliVersion('codex'),
      probeCliVersion('claude'),
      probeCliVersion('agy'),
    ]);
    res.json({
      pid: process.pid,
      port: activePort,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSeconds: Math.round(process.uptime()),
      dataDir: options.dbPath ? path.dirname(options.dbPath) : 'in-memory',
      worktreesDir: resolveWorktreesBaseDir(),
      mcpEndpoint: `http://127.0.0.1:${activePort}/mcp`,
      wsSeq,
      wsClients: clients.size,
      clis: { codex, claude, agy },
    });
  });

  app.get('/api/audit-log', (req, res) => {
    const limitRaw = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.trunc(limitRaw)) : 100;
    res.json({ entries: db.listAuditLogs(limit) });
  });

  app.post(
    '/api/media/upload',
    express.raw({ type: 'application/octet-stream', limit: MAX_MEDIA_BYTES }),
    (req: AuthenticatedRequest, res) => {
      try {
        let buffer: Buffer;
        let fileName: string;
        let mimeType: string | undefined;

        if (Buffer.isBuffer(req.body)) {
          buffer = req.body;
          const rawHeaderName =
            typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : 'upload.bin';
          try {
            fileName = decodeURIComponent(rawHeaderName);
          } catch {
            fileName = rawHeaderName;
          }
          mimeType =
            typeof req.headers['x-file-mime'] === 'string' ? req.headers['x-file-mime'] : undefined;
        } else if (req.body && typeof req.body === 'object' && typeof req.body.dataBase64 === 'string') {
          buffer = Buffer.from(req.body.dataBase64, 'base64');
          fileName = typeof req.body.name === 'string' ? req.body.name : 'upload.bin';
          mimeType = typeof req.body.mimeType === 'string' ? req.body.mimeType : undefined;
        } else {
          res.status(400).json({ error: 'Thiếu dữ liệu tệp tải lên.' });
          return;
        }

        const saved = mediaStore.saveBuffer(fileName, mimeType, buffer);
        res.status(201).json({ attachment: saved.attachment });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  app.get('/api/media/:id', (req, res) => {
    const found = mediaStore.getMedia(req.params.id);
    if (!found) {
      res.status(404).json({ error: 'Không tìm thấy tệp đính kèm.' });
      return;
    }
    const safeDispName = encodeURIComponent(found.attachment.name);
    const disposition = found.inlineSafe
      ? `inline; filename*=UTF-8''${safeDispName}`
      : `attachment; filename*=UTF-8''${safeDispName}`;
    res.setHeader('Content-Type', found.attachment.mimeType);
    res.setHeader('Content-Length', String(found.attachment.size));
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    const stream = fs.createReadStream(found.localPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  });

  app.post('/api/chat/agent-file', (req: AuthenticatedRequest, res) => {
    const conversationId = req.body?.conversationId !== undefined || req.query.conversationId !== undefined
      ? readConversationId(req, res)
      : undefined;
    if (res.headersSent) return;
    const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath.trim() : '';
    if (!filePath) {
      res.status(400).json({ error: 'Thiếu đường dẫn filePath.' });
      return;
    }
    try {
      const result = orchestrator.publishAgentFileToChat({
        filePath,
        caption: typeof req.body?.caption === 'string' ? req.body.caption : undefined,
        agentId: typeof req.body?.agentId === 'string' ? req.body.agentId : undefined,
        taskId: typeof req.body?.taskId === 'string' ? req.body.taskId : null,
        fileName: typeof req.body?.fileName === 'string' ? req.body.fileName : undefined,
        conversationId,
      });
      res.status(201).json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const chatAuthContext = (req: AuthenticatedRequest) => ({
    actor: req.auth?.actor ?? 'local-admin',
    scope: req.auth?.scope ?? 'admin',
    deviceId: req.auth?.deviceId ?? null,
    hasShellPin: auth.hasShellPin(),
    hasShellUnlock: auth.verifyShellAccess(
      typeof req.headers['x-shell-token'] === 'string' ? req.headers['x-shell-token'] : undefined,
    ),
  });

  app.post('/api/chat/questions/:messageId/answer', (req: AuthenticatedRequest, res) => {
    const message = db.getChatMessage(req.params.messageId);
    const conversationId = message?.conversationId;
    if (!message || !conversationId || !db.getConversation(conversationId)) {
      res.status(404).json({ error: 'Không tìm thấy tin nhắn trong cuộc trò chuyện.' });
      return;
    }
    const { questions } = message;
    if (!questions?.length) {
      res.status(400).json({ error: 'Tin nhắn này không có câu hỏi.' });
      return;
    }
    if (message.answeredAt) {
      res.status(409).json({ error: 'Câu hỏi này đã được trả lời.' });
      return;
    }
    const parsed = questionAnswerSchema.safeParse(req.body);
    if (!parsed.success || Object.keys(parsed.data.answers).some((key) => Number(key) >= questions.length)) {
      res.status(400).json({ error: 'Câu trả lời không hợp lệ.' });
      return;
    }
    const { answers, note } = parsed.data;
    const lines: string[] = [];
    for (const [index, question] of questions.entries()) {
      const labels = answers[String(index)] ?? [];
      if ((!labels.length && !note) || (!question.multiSelect && labels.length > 1) ||
          new Set(labels).size !== labels.length ||
          labels.some((label) => !question.options.some((option) => option.label === label))) {
        res.status(400).json({ error: `Câu trả lời cho câu hỏi ${index + 1} không hợp lệ.` });
        return;
      }
      const prompt = question.header?.trim() || question.question;
      const answer = labels.length ? labels.join(', ') : 'Khác';
      lines.push(`Trả lời câu hỏi: ${prompt} → ${answer}`.replace(/[\r\n]+/g, ' '));
    }
    if (note) lines.push(`Khác: ${note}`);

    const authContext = chatAuthContext(req);
    const answered = orchestrator.postChatMessage({
      ...message,
      answers,
      ...(note ? { answerNote: note } : {}),
      answeredAt: new Date().toISOString(),
    });
    void orchestrator.handleLeadChat(lines.join('\n'), authContext, [], { mode: 'queue', conversationId })
      .catch((err: unknown) => logger.error({ err, conversationId, messageId: message.id }, 'Lead question reply failed'));
    res.json({ message: answered });
  });

  app.post('/api/chat', async (req: AuthenticatedRequest, res) => {
    const conversationId = readConversationId(req, res);
    if (!conversationId) return;
    const content = String(req.body?.content ?? '').trim();
    const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    const verifiedAttachments: ChatAttachment[] = [];
    for (const item of rawAttachments) {
      const id = item && typeof item === 'object' ? String((item as Record<string, unknown>).id ?? '') : '';
      if (!id) continue;
      const found = mediaStore.getMedia(id);
      if (found) verifiedAttachments.push(found.attachment);
    }
    if (!content && verifiedAttachments.length === 0) {
      res.status(400).json({ error: 'Nội dung tin nhắn hoặc tệp đính kèm không được để trống.' });
      return;
    }
    const mode = req.body?.mode === 'steer' ? 'steer' : 'queue';
    const voice = req.body?.voice === true;
    let question: ChatMessage | undefined;
    try {
      const result = await orchestrator.handleLeadChat(
        content,
        chatAuthContext(req),
        verifiedAttachments,
        {
          mode,
          conversationId,
          ...(voice ? {
            source: 'voice',
            spoken: true,
            onQuestion: (message: ChatMessage) => { question ??= message; },
          } : {}),
        },
      );
      res.json(question ? { ...result, question } : result);
    } catch (err: unknown) {
      res.status(db.getConversation(conversationId) ? 500 : 404)
        .json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/assistant/ask', async (req: AuthenticatedRequest, res: Response<AssistantAskResult | { error: string }>) => {
    const parsed = assistantAskSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Yêu cầu giọng nói không hợp lệ.' });
      return;
    }
    const { text, voice, waitMs, conversationId = 'assistant' } = parsed.data;
    if (!db.getConversation(conversationId)) {
      if (conversationId !== 'assistant') {
        res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
        return;
      }
      const conversation = db.createConversation('Trợ lý giọng nói', conversationId);
      broadcast({ type: 'conversation_updated', conversation });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const message = await new Promise<ChatMessage | null>((resolve, reject) => {
        timer = setTimeout(() => resolve(null), waitMs);
        void orchestrator.handleLeadChat(text, chatAuthContext(req), [], {
          mode: 'queue',
          conversationId,
          source: 'voice',
          spoken: voice,
          onQuestion: resolve,
        }).then(({ leadMsg }) => resolve(leadMsg), (err: unknown) => {
          if (res.headersSent) logger.error({ err, conversationId }, 'Lead assistant reply failed');
          reject(err);
        });
      });
      res.json({
        reply: message?.content ?? '',
        spokenReply: message ? toSpokenReply(message) : 'Em vẫn đang xử lý, xong sẽ báo trong AgentHub.',
        messageId: message?.id ?? null,
        pending: !message || Boolean(message.questions?.length),
      });
    } catch (err: unknown) {
      res.status(db.getConversation(conversationId) ? 500 : 404)
        .json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      clearTimeout(timer);
    }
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

  app.post('/api/remote/devices/:id/revoke', (req: AuthenticatedRequest, res) => {
    const ok = auth.revokeDevice(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Không tìm thấy thiết bị.' });
      return;
    }
    db.recordAudit({
      action: 'device_revoked',
      actor: req.auth?.actor ?? 'local-admin',
      scope: req.auth?.scope ?? 'admin',
      deviceId: req.auth?.deviceId ?? null,
      targetId: req.params.id,
      details: { deviceId: req.params.id, message: `Thu hồi quyền thiết bị ${req.params.id}` },
    });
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

  wss.on('connection', (ws, req) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));

    // Replay missed events if client reconnected with ?lastSeq=<n>
    try {
      const url = new URL(req.url || '/ws', 'http://127.0.0.1');
      const lastSeqRaw = Number(url.searchParams.get('lastSeq') ?? 0);
      if (Number.isFinite(lastSeqRaw) && lastSeqRaw > 0 && lastSeqRaw < wsSeq) {
        const earliest = wsEventBuffer[0]?.seq ?? wsSeq + 1;
        if (lastSeqRaw >= earliest - 1) {
          for (const item of wsEventBuffer) {
            if (item.seq > lastSeqRaw && ws.readyState === WebSocket.OPEN) {
              ws.send(item.payload);
            }
          }
        } else if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'resync_required',
              seq: wsSeq,
              reason: 'Khoảng trống sự kiện quá lớn sau khi mất kết nối, cần đồng bộ lại /api/state.',
            }),
          );
        }
      }
    } catch {
      // ignore malformed URL
    }
  });

  const close = async (): Promise<void> => {
    closing = true;
    stopWorktreeCleanup();
    scheduler.stop();
    quota.stopWatcher();
    await mcp.close();
    await orchestrator.triggerKillSwitch();
    await cleanupRun?.catch(() => {});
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
