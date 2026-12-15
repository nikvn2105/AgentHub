import {
  AgentProvider,
  QuotaDelta,
  QuotaSnapshot,
  QuotaSource,
  QuotaStatus,
  QuotaWindow,
  TokenUsage,
} from '@agenthub/shared';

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

export function parseRelativeReset(text: string, now = new Date()): string | null {
  const isoMatch = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }

  const relMatch = text.match(/resets?\s+(?:in\s+)?(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?|s)?)?)?/i);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = Number(relMatch[1] || 0);
    const hours = Number(relMatch[2] || 0);
    const minutes = Number(relMatch[3] || 0);
    const ms = ((days * 24 + hours) * 60 + minutes) * 60_000;
    if (ms > 0) {
      return new Date(now.getTime() + ms).toISOString();
    }
  }
  return null;
}

function detectRateLimit(raw: string): boolean {
  return /\b429\b|rate[\s_-]?limit|too many requests|quota exceeded|limit reached/i.test(raw);
}

export function parseCodexUsageOutput(
  agentId: string,
  raw: string,
  source: QuotaSource = 'pre_check',
  now = new Date(),
): QuotaSnapshot {
  const capturedAt = now.toISOString();
  const trimmed = raw.trim();

  // JSON support if CLI emits JSON
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const usedPct = clampPct(
        Number(obj.used_pct ?? obj.usedPct ?? obj.primary_used_pct ?? (100 - Number(obj.remaining_pct ?? 100))),
      );
      const remainingPct = clampPct(100 - usedPct);
      const resetsAt = typeof obj.resets_at === 'string'
        ? obj.resets_at
        : typeof obj.resetsAt === 'string'
          ? obj.resetsAt
          : null;
      const windows: QuotaWindow[] = [
        { label: String(obj.window ?? '5h'), usedPct, remainingPct, resetsAt },
      ];
      return {
        agentId,
        source,
        capturedAt,
        windows,
        primaryUsedPct: usedPct,
        primaryRemainingPct: remainingPct,
        resetsAt,
        tokenUsage: {
          inputTokens: Number(obj.input_tokens ?? 0),
          cacheReadInputTokens: Number(obj.cache_read_input_tokens ?? 0),
          outputTokens: Number(obj.output_tokens ?? 0),
          totalCostUsd: Number(obj.total_cost_usd ?? 0),
        },
        rawOutput: raw,
        status: detectRateLimit(raw) || usedPct >= 100 ? 'rate_limited' : 'ok',
      };
    } catch {
      // Fall through to text parser
    }
  }

  const windows: QuotaWindow[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    // e.g. "5h limit: 35% used (65% left) resets in 2h 15m" or "Weekly limit: 42% used"
    const usedMatch = line.match(/([A-Za-z0-9\s_-]{2,24})[:\-]\s*(\d+(?:\.\d+)?)\s*%\s*(?:used|consumed)/i);
    const remMatch = line.match(/([A-Za-z0-9\s_-]{2,24})[:\-]\s*(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left)/i);

    if (usedMatch) {
      const label = usedMatch[1].trim();
      const usedPct = clampPct(Number(usedMatch[2]));
      const resetsAt = parseRelativeReset(line, now);
      windows.push({
        label,
        usedPct,
        remainingPct: clampPct(100 - usedPct),
        resetsAt,
      });
    } else if (remMatch) {
      const label = remMatch[1].trim();
      const remainingPct = clampPct(Number(remMatch[2]));
      const resetsAt = parseRelativeReset(line, now);
      windows.push({
        label,
        usedPct: clampPct(100 - remainingPct),
        remainingPct,
        resetsAt,
      });
    }
  }

  const globalReset = parseRelativeReset(raw, now);
  if (windows.length === 0) {
    const anyPct = raw.match(/(\d+(?:\.\d+)?)\s*%\s*(used|remaining|left)?/i);
    if (anyPct) {
      const val = clampPct(Number(anyPct[1]));
      const isRemaining = /remaining|left/i.test(anyPct[2] || '');
      const usedPct = isRemaining ? clampPct(100 - val) : val;
      windows.push({
        label: 'primary',
        usedPct,
        remainingPct: clampPct(100 - usedPct),
        resetsAt: globalReset,
      });
    }
  }

  const primary = windows[0];
  const primaryUsedPct = primary ? primary.usedPct : 0;
  const primaryRemainingPct = primary ? primary.remainingPct : 100;
  const resetsAt = primary?.resetsAt ?? globalReset;
  const status: QuotaStatus = detectRateLimit(raw)
    ? 'rate_limited'
    : windows.length > 0
      ? 'ok'
      : 'unknown';

  return {
    agentId,
    source,
    capturedAt,
    windows,
    primaryUsedPct,
    primaryRemainingPct,
    resetsAt,
    tokenUsage: emptyUsage(),
    rawOutput: raw,
    status,
  };
}

export function parseAgyStatusOutput(
  agentId: string,
  raw: string,
  source: QuotaSource = 'pre_check',
  now = new Date(),
): QuotaSnapshot {
  const base = parseCodexUsageOutput(agentId, raw, source, now);
  const costMatch = raw.match(/\$\s*(\d+(?:\.\d+)?)/);
  if (costMatch) {
    base.tokenUsage.totalCostUsd = Number(costMatch[1]);
  }
  const tokensMatch = raw.match(/tokens?[:\s]+(\d[\d,]*)/i);
  if (tokensMatch) {
    base.tokenUsage.inputTokens = Number(tokensMatch[1].replace(/,/g, ''));
  }
  return base;
}

export function parseClaudeUsageOutput(
  agentId: string,
  raw: string,
  source: QuotaSource = 'pre_check',
  now = new Date(),
): QuotaSnapshot {
  // Strip ANSI escape codes from PTY output
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const base = parseCodexUsageOutput(agentId, clean, source, now);
  const costMatch = clean.match(/(?:total\s+cost|cost)[:\s]*\$\s*(\d+(?:\.\d+)?)/i);
  if (costMatch) {
    base.tokenUsage.totalCostUsd = Number(costMatch[1]);
  }
  return { ...base, rawOutput: clean };
}

export function parseProviderProbeOutput(
  provider: AgentProvider,
  agentId: string,
  raw: string,
  source: QuotaSource = 'pre_check',
  now = new Date(),
): QuotaSnapshot {
  switch (provider) {
    case 'codex':
      return parseCodexUsageOutput(agentId, raw, source, now);
    case 'agy':
      return parseAgyStatusOutput(agentId, raw, source, now);
    case 'claude':
      return parseClaudeUsageOutput(agentId, raw, source, now);
    default:
      return parseCodexUsageOutput(agentId, raw, source, now);
  }
}

export function parseStreamOrJsonlLine(
  agentId: string,
  line: string,
  previous: QuotaSnapshot | null,
  source: QuotaSource = 'watcher_stream',
  now = new Date(),
): QuotaSnapshot | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const baseUsage: TokenUsage = previous
    ? { ...previous.tokenUsage }
    : emptyUsage();
  const baseWindows: QuotaWindow[] = previous
    ? previous.windows.map((w) => ({ ...w }))
    : [];
  let primaryUsedPct = previous?.primaryUsedPct ?? 0;
  let primaryRemainingPct = previous?.primaryRemainingPct ?? 100;
  let resetsAt = previous?.resetsAt ?? null;
  let status: QuotaStatus = previous?.status ?? 'ok';
  let matched = false;

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;

      // Codex JSONL: { type: "token_count", rate_limits: { primary: { used_percent, resets_at } }, info: { total_token_usage: ... } }
      const rateLimits = (obj.rate_limits ?? obj.rateLimits) as Record<string, unknown> | undefined;
      if (rateLimits && typeof rateLimits === 'object') {
        matched = true;
        const primary = (rateLimits.primary ?? rateLimits['5h'] ?? rateLimits) as Record<string, unknown>;
        const usedVal = primary.used_percent ?? primary.usedPct ?? primary.used_pct;
        if (typeof usedVal === 'number') {
          primaryUsedPct = clampPct(usedVal);
          primaryRemainingPct = clampPct(100 - primaryUsedPct);
        }
        if (typeof primary.resets_at === 'string') {
          resetsAt = primary.resets_at;
        } else if (typeof primary.resets_at === 'number') {
          resetsAt = new Date(primary.resets_at * 1000).toISOString();
        } else if (typeof primary.resetsAt === 'string') {
          resetsAt = primary.resetsAt;
        }
        const existingIdx = baseWindows.findIndex((w) => w.label === 'primary');
        const nextWin: QuotaWindow = {
          label: 'primary',
          usedPct: primaryUsedPct,
          remainingPct: primaryRemainingPct,
          resetsAt,
        };
        if (existingIdx >= 0) baseWindows[existingIdx] = nextWin;
        else baseWindows.unshift(nextWin);
      }

      // Claude stream-json or Codex token_count usage fields
      const usageObj = (
        obj.usage ??
        (obj.message && typeof obj.message === 'object'
          ? (obj.message as Record<string, unknown>).usage
          : undefined) ??
        (obj.info && typeof obj.info === 'object'
          ? (obj.info as Record<string, unknown>).total_token_usage
          : undefined) ??
        obj
      ) as Record<string, unknown>;

      const inTok = usageObj.input_tokens ?? usageObj.inputTokens;
      const cacheTok = usageObj.cache_read_input_tokens ?? usageObj.cacheReadInputTokens;
      const outTok = usageObj.output_tokens ?? usageObj.outputTokens;
      const costUsd = obj.total_cost_usd ?? usageObj.total_cost_usd ?? usageObj.totalCostUsd;

      if (
        typeof inTok === 'number' ||
        typeof cacheTok === 'number' ||
        typeof outTok === 'number' ||
        typeof costUsd === 'number'
      ) {
        matched = true;
        const isCumulative = obj.type === 'result' || obj.type === 'token_count' || Boolean(obj.total_cost_usd);
        if (typeof inTok === 'number') {
          baseUsage.inputTokens = isCumulative ? Math.max(baseUsage.inputTokens, inTok) : baseUsage.inputTokens + inTok;
        }
        if (typeof cacheTok === 'number') {
          baseUsage.cacheReadInputTokens = isCumulative
            ? Math.max(baseUsage.cacheReadInputTokens, cacheTok)
            : baseUsage.cacheReadInputTokens + cacheTok;
        }
        if (typeof outTok === 'number') {
          baseUsage.outputTokens = isCumulative ? Math.max(baseUsage.outputTokens, outTok) : baseUsage.outputTokens + outTok;
        }
        if (typeof costUsd === 'number') {
          baseUsage.totalCostUsd = Math.round(Math.max(baseUsage.totalCostUsd, costUsd) * 1_000_000) / 1_000_000;
        }
      }

      if (
        obj.type === 'rate_limit' ||
        obj.error === 'rate_limit_exceeded' ||
        obj.status === 429
      ) {
        matched = true;
        status = 'rate_limited';
      }
    } catch {
      // Not valid JSON
    }
  } else if (detectRateLimit(trimmed)) {
    matched = true;
    status = 'rate_limited';
    const parsedReset = parseRelativeReset(trimmed, now);
    if (parsedReset) resetsAt = parsedReset;
  }

  if (!matched) return null;

  return {
    agentId,
    source,
    capturedAt: now.toISOString(),
    windows: baseWindows,
    primaryUsedPct,
    primaryRemainingPct,
    resetsAt,
    tokenUsage: baseUsage,
    rawOutput: trimmed,
    status,
  };
}

export function computeQuotaDelta(
  taskId: string,
  before: QuotaSnapshot,
  after: QuotaSnapshot,
  now = new Date(),
): QuotaDelta {
  return {
    taskId,
    agentId: after.agentId,
    before,
    after,
    deltaUsedPct: Math.round((after.primaryUsedPct - before.primaryUsedPct) * 100) / 100,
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
