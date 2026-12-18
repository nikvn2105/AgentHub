import {
  AgentProvider,
  ContextUsage,
  QuotaConfidence,
  QuotaDelta,
  QuotaSnapshot,
  QuotaSource,
  QuotaStatus,
  QuotaWindow,
  TokenUsage,
} from '@agenthub/shared';

export const DEFAULT_STALE_SNAPSHOT_MINUTES = 30;

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    cacheReadInputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
  };
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

function parseResetTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Unix epoch seconds vs milliseconds
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function parseWindowObj(
  raw: unknown,
  defaultLabel: string,
): QuotaWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  // camelCase forms (usedPercent, windowDurationMins) come from `codex app-server` account/rateLimits/read.
  const usedVal = obj.used_percent ?? obj.usedPercent ?? obj.usedPct ?? obj.used_pct;
  if (typeof usedVal !== 'number' || !Number.isFinite(usedVal)) return null;
  const usedPct = clampPct(usedVal);
  const minutesVal = obj.window_minutes ?? obj.windowMinutes ?? obj.windowDurationMins;
  const windowMinutes =
    typeof minutesVal === 'number' && Number.isFinite(minutesVal) ? Math.trunc(minutesVal) : null;
  const resetsAt = parseResetTimestamp(obj.resets_at ?? obj.resetsAt);
  const label =
    windowMinutes === 300
      ? '5h'
      : windowMinutes === 10080
        ? '7d'
        : defaultLabel;
  return {
    label,
    usedPct,
    remainingPct: clampPct(100 - usedPct),
    windowMinutes,
    resetsAt,
  };
}

export function createUnknownSnapshot(
  agentId: string,
  source: QuotaSource = 'none',
  now = new Date(),
): QuotaSnapshot {
  const ts = now.toISOString();
  return {
    agentId,
    source,
    confidence: 'none',
    observedAt: ts,
    capturedAt: ts,
    windows: [],
    primary: null,
    secondary: null,
    primaryUsedPct: null,
    primaryRemainingPct: null,
    secondaryUsedPct: null,
    secondaryRemainingPct: null,
    resetsAt: null,
    tokenUsage: emptyUsage(),
    status: 'unknown',
  };
}

export function evaluateSnapshotConfidence(
  snapshot: QuotaSnapshot | null,
  now = new Date(),
  staleMinutes = DEFAULT_STALE_SNAPSHOT_MINUTES,
): QuotaConfidence {
  if (!snapshot) return 'none';
  if (snapshot.status === 'unknown' || snapshot.status === 'error') return 'none';
  if (snapshot.primaryRemainingPct === null && snapshot.secondaryRemainingPct === null) {
    return 'none';
  }
  if (snapshot.source === 'none' || snapshot.confidence === 'none') return 'none';

  const observedMs = Date.parse(snapshot.observedAt || snapshot.capturedAt);
  if (Number.isNaN(observedMs)) return 'low';
  if (now.getTime() - observedMs > staleMinutes * 60_000) return 'low';

  // If an observed window has already passed its resetsAt, data is stale/low-confidence
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (w): w is QuotaWindow => w != null,
  );
  for (const w of windows) {
    if (w.resetsAt) {
      const resetMs = Date.parse(w.resetsAt);
      if (!Number.isNaN(resetMs) && resetMs <= now.getTime()) {
        return 'low';
      }
    }
  }
  return snapshot.confidence === 'low' ? 'low' : 'high';
}

export function withoutExpiredQuotaWindows(snapshot: QuotaSnapshot, now: Date): QuotaSnapshot {
  const expired = (resetsAt: string | null | undefined) => Date.parse(resetsAt ?? '') <= now.getTime();
  const primaryExpired = expired(snapshot.primary?.resetsAt);
  const secondaryExpired = expired(snapshot.secondary?.resetsAt);
  const rateLimitExpired = expired(snapshot.resetsAt);
  if (!primaryExpired && !secondaryExpired && !rateLimitExpired) return snapshot;

  const primary = primaryExpired ? null : snapshot.primary;
  const secondary = secondaryExpired ? null : snapshot.secondary;
  const primaryUsedPct = primaryExpired ? null : snapshot.primaryUsedPct;
  const secondaryUsedPct = secondaryExpired ? null : snapshot.secondaryUsedPct;
  let status = snapshot.status;
  if (status === 'ok' || (status === 'rate_limited' && rateLimitExpired)) {
    if ((primaryUsedPct ?? 0) >= 100 || (secondaryUsedPct ?? 0) >= 100) status = 'rate_limited';
    else status = primaryUsedPct !== null || secondaryUsedPct !== null ? 'ok' : 'unknown';
  }
  return {
    ...snapshot,
    windows: snapshot.windows.filter((window) => !expired(window.resetsAt)),
    primary,
    secondary,
    primaryUsedPct,
    primaryRemainingPct: primaryExpired ? null : snapshot.primaryRemainingPct,
    secondaryUsedPct,
    secondaryRemainingPct: secondaryExpired ? null : snapshot.secondaryRemainingPct,
    resetsAt: rateLimitExpired ? primary?.resetsAt ?? secondary?.resetsAt ?? null : snapshot.resetsAt,
    status,
  };
}

function buildSnapshotFromWindows(
  agentId: string,
  source: QuotaSource,
  observedAt: string,
  primary: QuotaWindow | null,
  secondary: QuotaWindow | null,
  tokenUsage: TokenUsage,
  status: QuotaStatus,
  rawOutput?: string,
): QuotaSnapshot {
  const windows: QuotaWindow[] = [];
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);

  const primaryUsedPct = primary ? primary.usedPct : null;
  const primaryRemainingPct = primary ? primary.remainingPct : null;
  const secondaryUsedPct = secondary ? secondary.usedPct : null;
  const secondaryRemainingPct = secondary ? secondary.remainingPct : null;

  const isExhausted =
    (primaryUsedPct !== null && primaryUsedPct >= 100) ||
    (secondaryUsedPct !== null && secondaryUsedPct >= 100);
  const finalStatus: QuotaStatus = isExhausted
    ? 'rate_limited'
    : status === 'rate_limited'
      ? 'rate_limited'
      : windows.length > 0
        ? 'ok'
        : status;

  const resetsAt =
    (primary && primary.usedPct >= 100 ? primary.resetsAt : null) ??
    (secondary && secondary.usedPct >= 100 ? secondary.resetsAt : null) ??
    primary?.resetsAt ??
    secondary?.resetsAt ??
    null;

  return {
    agentId,
    source,
    confidence: windows.length > 0 || finalStatus === 'rate_limited' ? 'high' : 'none',
    observedAt,
    capturedAt: observedAt,
    windows,
    primary,
    secondary,
    primaryUsedPct,
    primaryRemainingPct,
    secondaryUsedPct,
    secondaryRemainingPct,
    resetsAt,
    tokenUsage,
    rawOutput,
    status: finalStatus,
  };
}

function extractUsage(
  usageObj: Record<string, unknown> | undefined,
  previous: TokenUsage,
  cumulative: boolean,
): { usage: TokenUsage; matched: boolean } {
  if (!usageObj || typeof usageObj !== 'object') return { usage: previous, matched: false };
  const inTok = usageObj.input_tokens ?? usageObj.inputTokens;
  const cacheTok =
    usageObj.cached_input_tokens ??
    usageObj.cache_read_input_tokens ??
    usageObj.cacheReadInputTokens;
  const outTok = usageObj.output_tokens ?? usageObj.outputTokens;
  const costUsd = usageObj.total_cost_usd ?? usageObj.totalCostUsd;

  if (
    typeof inTok !== 'number' &&
    typeof cacheTok !== 'number' &&
    typeof outTok !== 'number' &&
    typeof costUsd !== 'number'
  ) {
    return { usage: previous, matched: false };
  }

  const next: TokenUsage = { ...previous };
  if (typeof inTok === 'number' && Number.isFinite(inTok)) {
    next.inputTokens = cumulative ? Math.max(next.inputTokens, inTok) : next.inputTokens + inTok;
  }
  if (typeof cacheTok === 'number' && Number.isFinite(cacheTok)) {
    next.cacheReadInputTokens = cumulative
      ? Math.max(next.cacheReadInputTokens, cacheTok)
      : next.cacheReadInputTokens + cacheTok;
  }
  if (typeof outTok === 'number' && Number.isFinite(outTok)) {
    next.outputTokens = cumulative ? Math.max(next.outputTokens, outTok) : next.outputTokens + outTok;
  }
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
    next.totalCostUsd =
      Math.round(Math.max(next.totalCostUsd, costUsd) * 1_000_000) / 1_000_000;
  }
  return { usage: next, matched: true };
}

function calcContextPct(usedTokens: number, contextWindow: number | null): number | null {
  if (!contextWindow || contextWindow <= 0 || !Number.isFinite(usedTokens)) return null;
  return Math.max(0, Math.min(100, Math.round((usedTokens / contextWindow) * 100)));
}

/**
 * Parses real context-window & token usage from Codex rollout (`token_count`),
 * Codex stdout (`turn.completed`), and Claude stream-json (`assistant` / `result`).
 */
export function parseContextUsageLine(
  line: string,
  previous?: ContextUsage | null,
  now = new Date(),
): ContextUsage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const updatedAt =
    typeof obj.timestamp === 'string' && !Number.isNaN(Date.parse(obj.timestamp))
      ? new Date(obj.timestamp).toISOString()
      : now.toISOString();

  // 1. Codex rollout event_msg -> token_count
  let tokenPayload: Record<string, unknown> | null = null;
  if (
    obj.type === 'event_msg' &&
    obj.payload &&
    typeof obj.payload === 'object' &&
    (obj.payload as Record<string, unknown>).type === 'token_count'
  ) {
    tokenPayload = obj.payload as Record<string, unknown>;
  } else if (obj.type === 'token_count') {
    tokenPayload = obj;
  }
  if (tokenPayload) {
    const info = tokenPayload.info as Record<string, unknown> | undefined;
    if (info && typeof info === 'object') {
      const last = info.last_token_usage as Record<string, unknown> | undefined;
      const total = info.total_token_usage as Record<string, unknown> | undefined;
      const rawWin = info.model_context_window;
      const contextWindow =
        typeof rawWin === 'number' && Number.isFinite(rawWin) && rawWin > 0
          ? Math.round(rawWin)
          : previous?.contextWindow ?? null;
      const lastUsed =
        typeof last?.total_tokens === 'number' && Number.isFinite(last.total_tokens)
          ? Math.round(last.total_tokens)
          : typeof last?.input_tokens === 'number' && Number.isFinite(last.input_tokens)
            ? Math.round(
                last.input_tokens + (typeof last.output_tokens === 'number' ? last.output_tokens : 0),
              )
            : null;
      const totalTokens =
        typeof total?.total_tokens === 'number' && Number.isFinite(total.total_tokens)
          ? Math.round(total.total_tokens)
          : previous?.totalTokens ?? null;
      if (lastUsed !== null && lastUsed >= 0) {
        return {
          usedTokens: lastUsed,
          contextWindow,
          usedPct: calcContextPct(lastUsed, contextWindow),
          totalTokens,
          model: previous?.model ?? null,
          updatedAt,
        };
      }
    }
  }

  // 2. Codex stdout turn.completed usage is CUMULATIVE across the entire thread/turn
  // (e.g. 33M tokens summed over 100+ calls), NOT single-request context window size.
  // Only update totalTokens if we already have a real context window reading; never use it as usedTokens.
  if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const inTok = typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens) ? u.input_tokens : 0;
    const outTok = typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens) ? u.output_tokens : 0;
    const totalTokens = Math.round(inTok + outTok);
    if (totalTokens > 0 && previous && previous.usedTokens > 0 && previous.contextWindow) {
      return {
        ...previous,
        totalTokens: Math.max(previous.totalTokens ?? 0, totalTokens),
        updatedAt,
      };
    }
    return null;
  }

  // 3. Claude stream-json assistant message usage (single step context size)
  if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    const u = msg.usage as Record<string, unknown> | undefined;
    if (u && typeof u === 'object') {
      const inTok = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const cacheRead = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
      const cacheCreate = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
      const outTok = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
      const usedTokens = Math.round(inTok + cacheRead + cacheCreate);
      if (usedTokens > 0) {
        const model = typeof msg.model === 'string' ? msg.model : previous?.model ?? null;
        const contextWindow = previous?.contextWindow ?? null;
        return {
          usedTokens,
          contextWindow,
          usedPct: calcContextPct(usedTokens, contextWindow),
          totalTokens: Math.round(usedTokens + outTok),
          model,
          updatedAt,
        };
      }
    }
  }

  // 4. Claude stream-json result event (includes modelUsage[model].contextWindow & usage.iterations)
  if (obj.type === 'result' && (obj.usage || obj.modelUsage)) {
    let contextWindow = previous?.contextWindow ?? null;
    let model = previous?.model ?? null;
    if (obj.modelUsage && typeof obj.modelUsage === 'object') {
      for (const [mName, mVal] of Object.entries(obj.modelUsage as Record<string, unknown>)) {
        if (mVal && typeof mVal === 'object') {
          const cw = (mVal as Record<string, unknown>).contextWindow;
          if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
            contextWindow = Math.round(cw);
            model = mName;
            break;
          }
        }
      }
    }
    const u = (obj.usage as Record<string, unknown> | undefined) ?? {};
    const iterations = Array.isArray(u.iterations) ? (u.iterations as Array<Record<string, unknown>>) : [];
    const lastIter = iterations.length > 0 ? iterations[iterations.length - 1] : null;
    const src = lastIter ?? u;
    const inTok = typeof src.input_tokens === 'number' ? src.input_tokens : 0;
    const cacheRead = typeof src.cache_read_input_tokens === 'number' ? src.cache_read_input_tokens : 0;
    const cacheCreate = typeof src.cache_creation_input_tokens === 'number' ? src.cache_creation_input_tokens : 0;
    const usedTokens = Math.round(inTok + cacheRead + cacheCreate) || previous?.usedTokens || 0;
    const totalIn =
      (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
      (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0) +
      (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0) +
      (typeof u.output_tokens === 'number' ? u.output_tokens : 0);
    if (usedTokens > 0 || contextWindow !== null) {
      return {
        usedTokens,
        contextWindow,
        usedPct: calcContextPct(usedTokens, contextWindow),
        totalTokens: totalIn > 0 ? Math.round(totalIn) : previous?.totalTokens ?? null,
        model,
        updatedAt,
      };
    }
  }

  return null;
}

/**
 * Parses a real Codex rollout JSONL line:
 *   {"timestamp":"...","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{...}},"rate_limits":{"primary":{...},"secondary":{...}}}}
 * Returns null for all non-quota / unrelated events.
 */
export function parseCodexRolloutLine(
  agentId: string,
  line: string,
  previous: QuotaSnapshot | null,
  source: QuotaSource = 'rollout_file',
  now = new Date(),
): QuotaSnapshot | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  let tokenPayload: Record<string, unknown> | null = null;
  if (
    obj.type === 'event_msg' &&
    obj.payload &&
    typeof obj.payload === 'object' &&
    (obj.payload as Record<string, unknown>).type === 'token_count'
  ) {
    tokenPayload = obj.payload as Record<string, unknown>;
  } else if (obj.type === 'token_count') {
    tokenPayload = obj;
  } else {
    return null;
  }

  const rateLimits = tokenPayload.rate_limits as Record<string, unknown> | undefined;
  const info = tokenPayload.info as Record<string, unknown> | undefined;
  const totalUsageObj = info?.total_token_usage as Record<string, unknown> | undefined;

  const primary =
    rateLimits && typeof rateLimits === 'object'
      ? parseWindowObj(rateLimits.primary, '5h')
      : null;
  const secondary =
    rateLimits && typeof rateLimits === 'object'
      ? parseWindowObj(rateLimits.secondary, '7d')
      : null;

  const prevUsage = previous ? { ...previous.tokenUsage } : emptyUsage();
  const { usage, matched: usageMatched } = extractUsage(totalUsageObj, prevUsage, true);
  const rawReached = rateLimits?.rate_limit_reached_type ?? rateLimits?.rateLimitReachedType;
  const reachedType = typeof rawReached === 'string' ? rawReached : null;

  const contextUsage = parseContextUsageLine(trimmed, previous?.contextUsage ?? null, now);
  if (!primary && !secondary && !usageMatched && !reachedType && !contextUsage) {
    return null;
  }

  const observedAt =
    typeof obj.timestamp === 'string' && !Number.isNaN(Date.parse(obj.timestamp))
      ? new Date(obj.timestamp).toISOString()
      : now.toISOString();

  const mergedPrimary = primary ?? previous?.primary ?? null;
  const mergedSecondary = secondary ?? previous?.secondary ?? null;
  const status: QuotaStatus = reachedType
    ? 'rate_limited'
    : mergedPrimary || mergedSecondary
      ? 'ok'
      : 'unknown';

  const snap = buildSnapshotFromWindows(
    agentId,
    source,
    observedAt,
    mergedPrimary,
    mergedSecondary,
    usage,
    status,
    trimmed,
  );
  snap.contextUsage = contextUsage ?? previous?.contextUsage ?? null;
  return snap;
}

/**
 * Parses a structured Claude Code stream-json line (`rate_limit_event` or `result` usage).
 */
export function parseClaudeStreamLine(
  agentId: string,
  line: string,
  previous: QuotaSnapshot | null,
  source: QuotaSource = 'live_stream',
  now = new Date(),
): QuotaSnapshot | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const observedAt = now.toISOString();
  const prevUsage = previous ? { ...previous.tokenUsage } : emptyUsage();
  let primary = previous?.primary ? { ...previous.primary } : null;
  let secondary = previous?.secondary ? { ...previous.secondary } : null;

  if (obj.type === 'rate_limit_event' && obj.rate_limit_info && typeof obj.rate_limit_info === 'object') {
    const info = obj.rate_limit_info as Record<string, unknown>;
    const statusStr = typeof info.status === 'string' ? info.status : '';
    const resetsAt = parseResetTimestamp(info.resetsAt ?? info.resets_at);
    const utilization =
      typeof info.utilization === 'number' && Number.isFinite(info.utilization)
        ? clampPct(info.utilization <= 1 ? info.utilization * 100 : info.utilization)
        : statusStr === 'rejected'
          ? 100
          : null;
    const limitType = typeof info.rateLimitType === 'string' ? info.rateLimitType : '';

    // Parse unifiedWindows first when present — Claude Code reports BOTH five_hour and seven_day here
    const unified = info.unifiedWindows as Record<string, unknown> | undefined;
    const parseUnifiedWin = (
      rawWin: unknown,
      label: '5h' | '7d',
      windowMinutes: number,
    ): QuotaWindow | null => {
      if (!rawWin || typeof rawWin !== 'object') return null;
      const w = rawWin as Record<string, unknown>;
      const rawUtil = typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? w.utilization : null;
      const wStatus = typeof w.status === 'string' ? w.status : '';
      const pct =
        rawUtil !== null
          ? clampPct(rawUtil <= 1 ? rawUtil * 100 : rawUtil)
          : wStatus === 'rejected'
            ? 100
            : null;
      if (pct === null) return null;
      return {
        label,
        usedPct: pct,
        remainingPct: clampPct(100 - pct),
        windowMinutes,
        resetsAt: parseResetTimestamp(w.resetsAt ?? w.resets_at),
      };
    };

    if (unified && typeof unified === 'object') {
      const fiveHour = parseUnifiedWin(unified.five_hour ?? unified.fiveHour, '5h', 300);
      const sevenDay = parseUnifiedWin(unified.seven_day ?? unified.sevenDay, '7d', 10080);
      if (fiveHour) primary = fiveHour;
      if (sevenDay) secondary = sevenDay;
    }

    if (utilization !== null) {
      const isWeekly = limitType.startsWith('seven_day');
      const win: QuotaWindow = {
        label: isWeekly ? '7d' : '5h',
        usedPct: utilization,
        remainingPct: clampPct(100 - utilization),
        windowMinutes: isWeekly ? 10080 : 300,
        resetsAt,
      };
      if (isWeekly) secondary = win;
      else primary = win;
    }

    const status: QuotaStatus = statusStr === 'rejected' ? 'rate_limited' : 'ok';
    const snap = buildSnapshotFromWindows(
      agentId,
      source,
      observedAt,
      primary,
      secondary,
      prevUsage,
      status,
      trimmed,
    );
    snap.contextUsage = previous?.contextUsage ?? null;
    return snap;
  }

  if (obj.type === 'assistant') {
    const ctx = parseContextUsageLine(trimmed, previous?.contextUsage ?? null, now);
    if (!ctx) return null;
    const snap = buildSnapshotFromWindows(
      agentId,
      source,
      observedAt,
      primary,
      secondary,
      prevUsage,
      primary || secondary ? 'ok' : 'unknown',
      trimmed,
    );
    snap.contextUsage = ctx;
    return snap;
  }

  if (obj.type === 'result') {
    const usageObj = (obj.usage as Record<string, unknown> | undefined) ?? undefined;
    const mergedUsageInput = usageObj
      ? { ...usageObj, total_cost_usd: obj.total_cost_usd ?? usageObj.total_cost_usd }
      : typeof obj.total_cost_usd === 'number'
        ? { total_cost_usd: obj.total_cost_usd }
        : undefined;
    const { usage, matched } = extractUsage(mergedUsageInput, prevUsage, true);
    const ctx = parseContextUsageLine(trimmed, previous?.contextUsage ?? null, now);
    if (!matched && !ctx) return null;
    const snap = buildSnapshotFromWindows(
      agentId,
      source,
      observedAt,
      primary,
      secondary,
      usage,
      primary || secondary ? 'ok' : 'unknown',
      trimmed,
    );
    snap.contextUsage = ctx ?? previous?.contextUsage ?? null;
    return snap;
  }

  return null;
}

/**
 * Unified structured JSONL/stream parser (zero broad regex on plain text).
 */
export function parseStreamOrJsonlLine(
  agentId: string,
  line: string,
  previous: QuotaSnapshot | null,
  source: QuotaSource = 'live_stream',
  now = new Date(),
): QuotaSnapshot | null {
  const codex = parseCodexRolloutLine(agentId, line, previous, source, now);
  if (codex) return codex;
  return parseClaudeStreamLine(agentId, line, previous, source, now);
}

const STRUCTURED_RATE_LIMIT_CODES = new Set([
  'rate_limit_exceeded',
  'turn_rate_limit_exceeded',
  'usage_limit_reached',
  'too_many_requests',
]);

/**
 * Strictly checks whether a single structured JSON event from a CLI reports rate limiting.
 * Never triggers on ordinary text / code / test output containing "rate limiter" or "429".
 */
export function detectStructuredRateLimit(
  provider: AgentProvider,
  line: string,
): { rateLimited: boolean; resetsAt: string | null; reason?: string } {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return { rateLimited: false, resetsAt: null };

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { rateLimited: false, resetsAt: null };
  }

  // Claude Code structured rate_limit_event
  if (
    (provider === 'claude' || provider === 'custom') &&
    obj.type === 'rate_limit_event' &&
    obj.rate_limit_info &&
    typeof obj.rate_limit_info === 'object'
  ) {
    const info = obj.rate_limit_info as Record<string, unknown>;
    if (info.status === 'rejected') {
      return {
        rateLimited: true,
        resetsAt: parseResetTimestamp(info.resetsAt ?? info.resets_at),
        reason: `Claude rate_limit_event rejected (${String(info.rateLimitType ?? 'unknown')})`,
      };
    }
  }

  // Codex rollout/stream token_count with rate_limit_reached_type or 100% used
  if (
    obj.type === 'event_msg' &&
    obj.payload &&
    typeof obj.payload === 'object' &&
    (obj.payload as Record<string, unknown>).type === 'token_count'
  ) {
    const payload = obj.payload as Record<string, unknown>;
    const rl = payload.rate_limits as Record<string, unknown> | undefined;
    if (rl && typeof rl === 'object') {
      const primary = parseWindowObj(rl.primary, '5h');
      const secondary = parseWindowObj(rl.secondary, '7d');
      if (
        typeof rl.rate_limit_reached_type === 'string' ||
        (primary && primary.usedPct >= 100) ||
        (secondary && secondary.usedPct >= 100)
      ) {
        const resetsAt =
          (primary && primary.usedPct >= 100 ? primary.resetsAt : null) ??
          (secondary && secondary.usedPct >= 100 ? secondary.resetsAt : null) ??
          primary?.resetsAt ??
          secondary?.resetsAt ??
          null;
        return {
          rateLimited: true,
          resetsAt,
          reason: `Codex token_count limit reached (${String(rl.rate_limit_reached_type ?? '100%')})`,
        };
      }
    }
  }

  // Structured CLI error events: { type: "error" | "turn.failed", code?, error?: { code?, message? }, message? }
  const isErrorEvent =
    obj.type === 'error' ||
    obj.type === 'turn.failed' ||
    (obj.type === 'event_msg' &&
      obj.payload &&
      typeof obj.payload === 'object' &&
      (obj.payload as Record<string, unknown>).type === 'error');

  if (isErrorEvent) {
    const nested =
      (obj.error && typeof obj.error === 'object'
        ? (obj.error as Record<string, unknown>)
        : obj.payload && typeof obj.payload === 'object'
          ? (obj.payload as Record<string, unknown>)
          : obj) as Record<string, unknown>;
    const code = String(nested.code ?? obj.code ?? '').toLowerCase();
    const message = String(nested.message ?? obj.message ?? '');
    if (
      STRUCTURED_RATE_LIMIT_CODES.has(code) ||
      /last status:\s*429\b|rate_limit_exceeded|usage_limit_reached|hit your usage limit/i.test(
        message,
      )
    ) {
      return {
        rateLimited: true,
        resetsAt: parseResetTimestamp(nested.resets_at ?? nested.resetsAt ?? obj.resets_at),
        reason: message || code,
      };
    }
  }

  return { rateLimited: false, resetsAt: null };
}

/**
 * Checks rate limit on process exit using ONLY:
 *  (a) snapshot already showing used_percent >= 100 or status === 'rate_limited', OR
 *  (b) non-zero exit code + verified provider CLI fatal error line at the tail of stderr.
 */
export function detectRateLimitOnExit(
  provider: AgentProvider,
  exitCode: number | null,
  tailErrorLines: string[],
  snapshot: QuotaSnapshot | null,
): { rateLimited: boolean; resetsAt: string | null; reason?: string } {
  if (snapshot) {
    if (
      snapshot.status === 'rate_limited' ||
      (snapshot.primaryUsedPct !== null && snapshot.primaryUsedPct >= 100) ||
      (snapshot.secondaryUsedPct !== null && snapshot.secondaryUsedPct >= 100)
    ) {
      return {
        rateLimited: true,
        resetsAt: snapshot.resetsAt,
        reason: 'Snapshot quota đã đạt 100%',
      };
    }
  }

  if (exitCode === null || exitCode === 0) {
    return { rateLimited: false, resetsAt: null };
  }

  const lastLines = tailErrorLines.slice(-5);
  for (const raw of lastLines) {
    const structured = detectStructuredRateLimit(provider, raw);
    if (structured.rateLimited) return structured;

    // Verified Codex CLI fatal stderr format: "ERROR: exceeded retry limit, last status: 429 Too Many Requests"
    if (
      provider === 'codex' &&
      /^(?:ERROR:\s*)?exceeded retry limit,\s*last status:\s*429\b/i.test(raw.trim())
    ) {
      return { rateLimited: true, resetsAt: null, reason: raw.trim() };
    }
  }

  return { rateLimited: false, resetsAt: null };
}

function parseAgyUsageJson(
  agentId: string,
  raw: string,
  source: QuotaSource,
  now: Date,
): QuotaSnapshot | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const command = obj.command as Record<string, unknown> | undefined;
  const data = command?.data as Record<string, unknown> | undefined;
  const groups = Array.isArray(data?.groups) ? (data.groups as Array<Record<string, unknown>>) : null;
  if (!groups || groups.length === 0) return null;

  // Prefer native Gemini Models group for AGY so third-party (Claude/GPT) buckets never overwrite AGY's Gemini quota.
  const geminiGroups = groups.filter((g) => {
    const gName = typeof g.name === 'string' ? g.name : '';
    const buckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
    return (
      /gemini/i.test(gName) ||
      buckets.some((b) => typeof b.id === 'string' && /^gemini[-_]/i.test(b.id))
    );
  });
  const targetGroups = geminiGroups.length > 0 ? geminiGroups : groups;

  let min5hRem: number | null = null;
  let min5hReset: string | null = null;
  let minWeeklyRem: number | null = null;
  let minWeeklyReset: string | null = null;

  for (const g of targetGroups) {
    const buckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];

    for (const b of buckets) {
      if (b.disabled === true) continue;
      const win = String(b.window ?? '').toLowerCase();
      const frac = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null;
      if (frac === null || !Number.isFinite(frac)) continue;
      const clampedFrac = Math.max(0, Math.min(1, frac));
      const remPct = Math.round(clampedFrac * 1000) / 10;
      const resetTime = typeof b.reset_time === 'string' && b.reset_time ? b.reset_time : null;

      if (win === '5h') {
        if (min5hRem === null || remPct < min5hRem) {
          min5hRem = remPct;
          min5hReset = resetTime;
        }
      } else if (win === 'weekly' || win === '7d') {
        if (minWeeklyRem === null || remPct < minWeeklyRem) {
          minWeeklyRem = remPct;
          minWeeklyReset = resetTime;
        }
      }
    }
  }

  if (min5hRem === null && minWeeklyRem === null) return null;

  const primary: QuotaWindow | null =
    min5hRem !== null
      ? {
          label: '5h',
          usedPct: Math.round((100 - min5hRem) * 10) / 10,
          remainingPct: min5hRem,
          windowMinutes: 300,
          resetsAt: min5hReset,
        }
      : null;

  const secondary: QuotaWindow | null =
    minWeeklyRem !== null
      ? {
          label: '7d',
          usedPct: Math.round((100 - minWeeklyRem) * 10) / 10,
          remainingPct: minWeeklyRem,
          windowMinutes: 10080,
          resetsAt: minWeeklyReset,
        }
      : null;

  const iso = now.toISOString();
  const isLimited =
    (primary !== null && primary.usedPct >= 100) ||
    (secondary !== null && secondary.usedPct >= 100);

  const windows: QuotaWindow[] = [primary, secondary].filter(
    (w): w is QuotaWindow => w !== null,
  );

  return {
    agentId,
    status: isLimited ? 'rate_limited' : 'ok',
    source,
    confidence: 'high',
    observedAt: iso,
    capturedAt: iso,
    windows,
    primary,
    secondary,
    primaryUsedPct: primary ? primary.usedPct : null,
    primaryRemainingPct: primary ? primary.remainingPct : null,
    secondaryUsedPct: secondary ? secondary.usedPct : null,
    secondaryRemainingPct: secondary ? secondary.remainingPct : null,
    resetsAt: primary?.resetsAt ?? secondary?.resetsAt ?? null,
    tokenUsage: {
      inputTokens: 0,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
    },
  };
}

/**
 * Explicit probe output parser: only parses valid structured JSON.
 * Never uses loose "any NN%" regex that misclassifies errors as 0% used.
 */
export function parseProviderProbeOutput(
  provider: AgentProvider,
  agentId: string,
  raw: string,
  source: QuotaSource = 'probe',
  now = new Date(),
): QuotaSnapshot {
  if (provider === 'agy') {
    const agySnap = parseAgyUsageJson(agentId, raw, source, now);
    if (agySnap) return agySnap;
  }
  const lines = raw.split(/\r?\n/);
  let latest: QuotaSnapshot | null = null;
  for (const line of lines) {
    const parsed = parseStreamOrJsonlLine(agentId, line, latest, source, now);
    if (parsed) latest = parsed;
  }
  return latest ?? createUnknownSnapshot(agentId, source, now);
}

export function computeQuotaDelta(
  taskId: string,
  before: QuotaSnapshot,
  after: QuotaSnapshot,
  now = new Date(),
): QuotaDelta {
  const deltaUsedPct =
    before.primaryUsedPct !== null && after.primaryUsedPct !== null
      ? Math.round((after.primaryUsedPct - before.primaryUsedPct) * 100) / 100
      : null;

  return {
    taskId,
    agentId: after.agentId,
    before,
    after,
    deltaUsedPct,
    deltaInputTokens: Math.max(0, after.tokenUsage.inputTokens - before.tokenUsage.inputTokens),
    deltaCacheReadTokens: Math.max(
      0,
      after.tokenUsage.cacheReadInputTokens - before.tokenUsage.cacheReadInputTokens,
    ),
    deltaOutputTokens: Math.max(0, after.tokenUsage.outputTokens - before.tokenUsage.outputTokens),
    deltaCostUsd:
      Math.round(Math.max(0, after.tokenUsage.totalCostUsd - before.tokenUsage.totalCostUsd) * 1_000_000) /
      1_000_000,
    computedAt: now.toISOString(),
  };
}
