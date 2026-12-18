import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AgentProfile,
  QuotaDelta,
  QuotaSnapshot,
  QuotaSource,
  ReasoningEffort,
} from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';
import { buildIsolatedEnv, parseShellCommand } from '../agents/adapters.js';
import { resolveExecutable } from '../agents/executable.js';
import { CodexPoolManager } from '../agents/codex-pool.js';
import {
  computeQuotaDelta,
  createUnknownSnapshot,
  DEFAULT_STALE_SNAPSHOT_MINUTES,
  evaluateSnapshotConfidence,
  parseProviderProbeOutput,
  withoutExpiredQuotaWindows,
} from './parsers.js';
import { QuotaRealtimeWatcher } from './watcher.js';
import { probeCodexAppServerRateLimits } from './codex-app-server-probe.js';
import { estimateTaskCost, type TaskCostSample } from './task-cost.js';

export type CodexRateLimitProbe = (
  profile: AgentProfile,
  previous: QuotaSnapshot | null,
) => Promise<QuotaSnapshot | null>;

const execFileAsync = promisify(execFile);

export interface ProbeExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ProbeCommandExecutor = (
  profile: AgentProfile,
  command: string,
  args: string[],
  env: Record<string, string>,
) => Promise<ProbeExecResult>;

async function defaultProbeExecutor(
  _profile: AgentProfile,
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<ProbeExecResult> {
  try {
    let resolvedCmd = resolveExecutable(command) ?? command;
    if (resolvedCmd === 'agy' && process.platform === 'win32') {
      const localAgy = path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'agy',
        'bin',
        'agy.exe',
      );
      if (fs.existsSync(localAgy)) resolvedCmd = localAgy;
    }
    const { stdout, stderr } = await execFileAsync(resolvedCmd, args, {
      env,
      timeout: 12_000,
      windowsHide: true,
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? 'Probe failed',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

const lastClaudeRefreshAttemptMs = new Map<string, number>();

function readClaudeOAuthCreds(credPath: string): { accessToken: string; expiresAt: number } | null {
  if (!fs.existsSync(credPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(credPath, 'utf8')) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number };
    };
    const oauth = parsed.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    return {
      accessToken: oauth.accessToken,
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : 0,
    };
  } catch {
    return null;
  }
}

async function defaultRefreshClaudeToken(profile: AgentProfile, configDir: string): Promise<boolean> {
  const now = Date.now();
  const prev = lastClaudeRefreshAttemptMs.get(configDir) ?? 0;
  if (now - prev < 60_000) return false;
  lastClaudeRefreshAttemptMs.set(configDir, now);

  let cmd = resolveExecutable(profile.cliCommand || 'claude') ?? (profile.cliCommand || 'claude');
  if (cmd === 'claude' && process.platform === 'win32') {
    const nativeClaude = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
    if (fs.existsSync(nativeClaude)) cmd = nativeClaude;
  }
  const env = buildIsolatedEnv(profile);
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  try {
    await execFileAsync(cmd, ['doctor'], {
      env,
      timeout: 15_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function probeClaudeOAuthUsage(
  profile: AgentProfile,
  previous: QuotaSnapshot | null,
  deps?: {
    fetchFn?: typeof fetch;
    refreshFn?: (profile: AgentProfile, configDir: string) => Promise<boolean>;
    bypassVitestGuard?: boolean;
  },
): Promise<QuotaSnapshot | null> {
  if (process.env.VITEST && !deps?.bypassVitestGuard) return null;
  const fetchFn = deps?.fetchFn ?? fetch;
  const refreshFn = deps?.refreshFn ?? defaultRefreshClaudeToken;
  const configDir =
    profile.env?.CLAUDE_CONFIG_DIR?.trim() ||
    process.env.CLAUDE_CONFIG_DIR?.trim() ||
    path.join(os.homedir(), '.claude');
  const credPath = path.join(configDir, '.credentials.json');
  if (!fs.existsSync(credPath)) return null;

  let creds = readClaudeOAuthCreds(credPath);
  if (!creds) return null;

  let refreshed = false;
  if (creds.expiresAt > 0 && creds.expiresAt < Date.now() + 60_000) {
    refreshed = await refreshFn(profile, configDir);
    creds = readClaudeOAuthCreds(credPath);
    if (!creds) return null;
  }

  const fetchUsage = async (accessToken: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      return await fetchFn('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/2.1',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await fetchUsage(creds.accessToken);
    if (res.status === 401 && !refreshed) {
      await refreshFn(profile, configDir);
      const nextCreds = readClaudeOAuthCreds(credPath);
      if (!nextCreds) return null;
      res = await fetchUsage(nextCreds.accessToken);
    }
    if (!res.ok) return null;
    const data = (await res.json()) as {
      five_hour?: { utilization?: number | null; resets_at?: string | null } | null;
      seven_day?: { utilization?: number | null; resets_at?: string | null } | null;
    };

    const toWin = (
      raw: { utilization?: number | null; resets_at?: string | null } | null | undefined,
      label: '5h' | '7d',
      windowMinutes: number,
    ) => {
      if (!raw || typeof raw.utilization !== 'number' || !Number.isFinite(raw.utilization)) return null;
      const usedPct = Math.round(Math.max(0, Math.min(100, raw.utilization)) * 10) / 10;
      return {
        label,
        usedPct,
        remainingPct: Math.round((100 - usedPct) * 10) / 10,
        windowMinutes,
        resetsAt: typeof raw.resets_at === 'string' && raw.resets_at ? raw.resets_at : null,
      };
    };

    const primary = toWin(data.five_hour, '5h', 300);
    const secondary = toWin(data.seven_day, '7d', 10080);
    if (!primary && !secondary) return null;

    const nowIso = new Date().toISOString();
    const isLimited =
      (primary !== null && primary.usedPct >= 100) ||
      (secondary !== null && secondary.usedPct >= 100);
    const windows = [primary, secondary].filter((w): w is NonNullable<typeof w> => w !== null);
    return {
      agentId: profile.id,
      status: isLimited ? 'rate_limited' : 'ok',
      source: 'probe',
      confidence: 'high',
      observedAt: nowIso,
      capturedAt: nowIso,
      windows,
      primary,
      secondary,
      primaryUsedPct: primary ? primary.usedPct : null,
      primaryRemainingPct: primary ? primary.remainingPct : null,
      secondaryUsedPct: secondary ? secondary.usedPct : null,
      secondaryRemainingPct: secondary ? secondary.remainingPct : null,
      resetsAt: primary?.resetsAt ?? secondary?.resetsAt ?? null,
      tokenUsage: previous?.tokenUsage ?? {
        inputTokens: 0,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        totalCostUsd: 0,
      },
      contextUsage: previous?.contextUsage ?? null,
    };
  } catch {
    return null;
  }
}

export class HybridQuotaEngine {
  private cache = new Map<string, { snapshot: QuotaSnapshot; expiresAtMs: number }>();
  private taskCostCache: { samples: TaskCostSample[]; expiresAtMs: number; estimates: Map<string, number> } | null = null;
  public readonly watcher: QuotaRealtimeWatcher;
  private listeners = new Set<(snapshot: QuotaSnapshot) => void>();
  private deltaListeners = new Set<(delta: QuotaDelta) => void>();
  private codexInFlight = new Map<string, Promise<QuotaSnapshot | null>>();
  private codexPollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AgentHubDatabase,
    private readonly pool: CodexPoolManager,
    private readonly executor: ProbeCommandExecutor = defaultProbeExecutor,
    private readonly codexProbe: CodexRateLimitProbe = probeCodexAppServerRateLimits,
  ) {
    this.watcher = new QuotaRealtimeWatcher((snapshot) => {
      this.handleRealtimeSnapshot(snapshot);
    }, this.db);
  }

  onQuotaUpdate(listener: (snapshot: QuotaSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getEstimatedTaskCost(model: string | null, effort: ReasoningEffort | null): number {
    const now = Date.now();
    if (!this.taskCostCache || this.taskCostCache.expiresAtMs <= now) {
      this.taskCostCache = { samples: this.db.listTaskCostSamples(), expiresAtMs: now + 60_000, estimates: new Map() };
    }
    const { samples, estimates } = this.taskCostCache;
    const key = JSON.stringify([model?.toLowerCase() ?? null, effort ?? 'auto']);
    const cached = estimates.get(key);
    if (cached !== undefined) return cached;
    const estimate = estimateTaskCost(samples, model, effort);
    estimates.set(key, estimate);
    return estimate;
  }

  onQuotaDelta(listener: (delta: QuotaDelta) => void): () => void {
    this.deltaListeners.add(listener);
    return () => this.deltaListeners.delete(listener);
  }

  private emitSnapshot(snapshot: QuotaSnapshot): void {
    const existing = this.cache.get(snapshot.agentId)?.snapshot ?? this.db.getLatestQuotaSnapshot(snapshot.agentId);
    const merged: QuotaSnapshot =
      snapshot.contextUsage || !existing?.contextUsage
        ? snapshot
        : { ...snapshot, contextUsage: existing.contextUsage };
    const saved = this.db.saveQuotaSnapshot(merged);
    this.watcher.seedSnapshot(saved);
    const settings = this.db.getSettings();
    const profile = this.db.getProfile(saved.agentId);
    if (profile?.poolGroup === 'codex-pool') {
      const now = new Date();
      this.pool.evaluateQuotaForCooldown(saved.agentId, withoutExpiredQuotaWindows(saved, now), settings.codexPool, now);
    }
    for (const listener of this.listeners) {
      listener(saved);
    }
  }

  private handleRealtimeSnapshot(snapshot: QuotaSnapshot): void {
    const ttlMs = this.db.getSettings().quotaCacheTtlSec * 1000;
    this.cache.set(snapshot.agentId, {
      snapshot,
      expiresAtMs: Date.now() + ttlMs,
    });
    this.emitSnapshot(snapshot);
  }

  startWatcher(claudeLogDir?: string, pollIntervalMs = 2000): void {
    this.watcher.configureProfiles(this.db.listProfiles(), claudeLogDir);
    this.watcher.start(pollIntervalMs);
    // Rollout files only update while a task runs; poll app-server so idle slots stay live too.
    this.stopCodexPoll();
    const everyMs = Math.max(30, this.db.getSettings().quotaCacheTtlSec) * 1000;
    void this.refreshAllCodex();
    this.codexPollTimer = setInterval(() => void this.refreshAllCodex(), everyMs);
    this.codexPollTimer.unref?.();
  }

  stopWatcher(): void {
    this.watcher.stop();
    this.stopCodexPoll();
  }

  private stopCodexPoll(): void {
    if (this.codexPollTimer) {
      clearInterval(this.codexPollTimer);
      this.codexPollTimer = null;
    }
  }

  /** Sequential on purpose: one short-lived `codex app-server` process at a time, plus live Claude OAuth usage. */
  async refreshAllCodex(): Promise<void> {
    const profiles = this.db
      .listProfiles()
      .filter((p) => p.enabled && !(p.quotaProbeCommand ?? '').trim());
    for (const p of profiles) {
      if (p.provider === 'codex') {
        await this.refreshCodexRateLimits(p);
      } else if (p.provider === 'claude') {
        const previous = this.cache.get(p.id)?.snapshot ?? this.db.getLatestQuotaSnapshot(p.id);
        const liveClaude = await probeClaudeOAuthUsage(p, previous ?? null).catch(() => null);
        if (liveClaude) {
          try {
            this.handleRealtimeSnapshot(liveClaude);
          } catch {
            // DB closed during shutdown
          }
        }
      }
    }
  }

  /** Single-flight per agent; emits (and caches) the live snapshot when the probe succeeds. */
  private refreshCodexRateLimits(profile: AgentProfile): Promise<QuotaSnapshot | null> {
    const running = this.codexInFlight.get(profile.id);
    if (running) return running;
    const previous = this.cache.get(profile.id)?.snapshot ?? this.db.getLatestQuotaSnapshot(profile.id);
    const job = this.codexProbe(profile, previous ?? null)
      .catch(() => null)
      .then((snap) => {
        if (!snap) return null;
        try {
          this.handleRealtimeSnapshot(snap);
        } catch {
          return null; // DB closed (shutdown) while a background probe was in flight
        }
        return snap;
      })
      .finally(() => this.codexInFlight.delete(profile.id));
    this.codexInFlight.set(profile.id, job);
    return job;
  }

  refreshWatcherTargets(claudeLogDir?: string): void {
    this.watcher.configureProfiles(this.db.listProfiles(), claudeLogDir);
  }

  /**
   * Layer 1 (Pre-check): Reads the latest verified snapshot from rollout watcher/DB.
   * Only executes an external CLI probe when the profile explicitly configures a verified quotaProbeCommand.
   */
  async preCheck(
    agentId: string,
    options: { forceRefresh?: boolean; source?: QuotaSource; awaitLive?: boolean } = {},
  ): Promise<QuotaSnapshot> {
    const profile = this.db.getProfile(agentId);
    if (!profile) {
      throw new Error(`Agent profile not found: ${agentId}`);
    }

    const now = new Date();
    const nowMs = now.getTime();
    const settings = this.db.getSettings();
    const staleMinutes = settings.codexPool.staleSnapshotMinutes ?? DEFAULT_STALE_SNAPSHOT_MINUTES;
    const rawProbeCmd = (profile.quotaProbeCommand ?? '').trim();
    const probeCmd =
      !rawProbeCmd && profile.provider === 'agy' ? 'agy usage --json' : rawProbeCmd;

    if (!probeCmd) {
      if (options.forceRefresh) {
        await this.watcher.scanOnce();
      }
      if (profile.provider === 'codex') {
        const cached = this.cache.get(agentId);
        if (options.forceRefresh || !cached || cached.expiresAtMs <= nowMs) {
          // Dispatch/post-check must not block on a CLI spawn; only an explicit live read waits.
          const job = this.refreshCodexRateLimits(profile);
          if (options.awaitLive) await job;
        }
      } else if (profile.provider === 'claude') {
        const cached = this.cache.get(agentId);
        if (options.forceRefresh || !cached || cached.expiresAtMs <= nowMs) {
          const previous = cached?.snapshot ?? this.db.getLatestQuotaSnapshot(agentId);
          const liveClaude = await probeClaudeOAuthUsage(profile, previous ?? null);
          if (liveClaude) {
            this.handleRealtimeSnapshot(liveClaude);
            return liveClaude;
          }
        }
      }
      const existing = this.cache.get(agentId)?.snapshot ?? this.db.getLatestQuotaSnapshot(agentId);
      if (existing) {
        return {
          ...existing,
          confidence: evaluateSnapshotConfidence(existing, now, staleMinutes),
        };
      }
      return createUnknownSnapshot(agentId, 'none', now);
    }

    const cached = this.cache.get(agentId);
    if (!options.forceRefresh && cached && cached.expiresAtMs > nowMs) {
      return {
        ...cached.snapshot,
        confidence: evaluateSnapshotConfidence(cached.snapshot, now, staleMinutes),
      };
    }

    const { command, args } = parseShellCommand(probeCmd);
    const env = buildIsolatedEnv(profile);
    const result = await this.executor(profile, command, args, env);
    const combinedOutput = [result.stdout, result.stderr].filter(Boolean).join('\n');

    let snapshot = parseProviderProbeOutput(
      profile.provider,
      profile.id,
      combinedOutput,
      options.source ?? 'probe',
      now,
    );
    if (result.exitCode !== 0 && snapshot.status === 'unknown') {
      snapshot = {
        ...snapshot,
        status: 'error',
        confidence: 'none',
      };
    }

    const ttlMs = settings.quotaCacheTtlSec * 1000;
    this.cache.set(agentId, { snapshot, expiresAtMs: nowMs + ttlMs });
    this.emitSnapshot(snapshot);
    return snapshot;
  }

  async preCheckAll(forceRefresh = false): Promise<Map<string, QuotaSnapshot>> {
    const profiles = this.db.listProfiles().filter((p) => p.enabled);
    const map = new Map<string, QuotaSnapshot>();
    await Promise.all(
      profiles.map(async (p) => {
        const snap = await this.preCheck(p.id, { forceRefresh });
        map.set(p.id, snap);
      }),
    );
    return map;
  }

  /**
   * Layer 2 (Real-time live stream ingestion)
   */
  ingestLiveLine(agentId: string, line: string): QuotaSnapshot | null {
    return this.watcher.ingestLiveStreamLine(agentId, line);
  }

  /**
   * Layer 3 (Post-check & Delta): Computes task-scoped delta strictly from the task's
   * before/after rollout or live stream snapshot (never subtracting unrelated historical totals).
   */
  async postCheckAndComputeDelta(
    taskId: string,
    agentId: string,
    beforeSnapshot: QuotaSnapshot,
    taskLiveSnapshot?: QuotaSnapshot | null,
  ): Promise<{ after: QuotaSnapshot; delta: QuotaDelta }> {
    await this.watcher.scanOnce();
    const afterProbe = await this.preCheck(agentId, {
      forceRefresh: true,
      source: 'rollout_file',
    });

    // Prefer task-scoped live stream token usage when available; avoid merging unrelated cross-session totals
    const scopedUsage = taskLiveSnapshot?.tokenUsage ?? afterProbe.tokenUsage;
    const sameSession = Boolean(
      scopedUsage &&
        beforeSnapshot.tokenUsage &&
        afterProbe.observedAt >= beforeSnapshot.observedAt &&
        scopedUsage.inputTokens >= beforeSnapshot.tokenUsage.inputTokens,
    );

    const effectiveBefore: QuotaSnapshot = sameSession
      ? beforeSnapshot
      : {
          ...beforeSnapshot,
          tokenUsage: {
            inputTokens: 0,
            cacheReadInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0,
          },
        };

    const mergedAfter: QuotaSnapshot = {
      ...afterProbe,
      tokenUsage: { ...scopedUsage },
    };

    const delta = computeQuotaDelta(taskId, effectiveBefore, mergedAfter);
    this.db.saveQuotaDelta(delta);
    for (const listener of this.deltaListeners) {
      listener(delta);
    }
    return { after: mergedAfter, delta };
  }

  getLatestSnapshots(): Record<string, QuotaSnapshot> {
    const out: Record<string, QuotaSnapshot> = {};
    for (const p of this.db.listProfiles()) {
      const snap = this.cache.get(p.id)?.snapshot ?? this.db.getLatestQuotaSnapshot(p.id);
      if (snap) out[p.id] = snap;
    }
    return out;
  }

  clearCache(agentId?: string): void {
    if (agentId) this.cache.delete(agentId);
    else this.cache.clear();
  }
}
