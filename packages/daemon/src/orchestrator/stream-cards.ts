import type { StructuredStreamCard } from '@agenthub/shared';

/**
 * Parses real `codex exec --json` and `claude -p --output-format stream-json --verbose` JSONL lines
 * into structured UI cards (thinking, shell, file_edit, usage, error, text).
 */
export function parseStructuredStreamCard(
  rawLine: string,
  timestamp = new Date().toISOString(),
): StructuredStreamCard | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith('{')) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  // 1. Codex rollout/exec event_msg -> token_count (usage)
  if (
    obj.type === 'event_msg' &&
    obj.payload &&
    typeof obj.payload === 'object' &&
    (obj.payload as Record<string, unknown>).type === 'token_count'
  ) {
    const payload = obj.payload as Record<string, unknown>;
    const info = payload.info as Record<string, unknown> | undefined;
    const total = info?.total_token_usage as Record<string, unknown> | undefined;
    const rl = payload.rate_limits as Record<string, unknown> | undefined;
    const p5h = (rl?.primary as Record<string, unknown> | undefined)?.used_percent;
    const p7d = (rl?.secondary as Record<string, unknown> | undefined)?.used_percent;
    const parts: string[] = [];
    if (typeof total?.input_tokens === 'number') parts.push(`in: ${total.input_tokens}`);
    if (typeof total?.output_tokens === 'number') parts.push(`out: ${total.output_tokens}`);
    if (typeof p5h === 'number') parts.push(`5h: ${p5h}%`);
    if (typeof p7d === 'number') parts.push(`7d: ${p7d}%`);
    return {
      kind: 'usage',
      title: 'Token & Quota Usage',
      body: parts.join(' • ') || 'Đã cập nhật token_count',
      timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : timestamp,
    };
  }

  // 2. Codex exec --json item.completed / item.started
  if (
    (obj.type === 'item.completed' || obj.type === 'item.started') &&
    obj.item &&
    typeof obj.item === 'object'
  ) {
    const item = obj.item as Record<string, unknown>;
    const itemType = String(item.type ?? '');
    if (itemType === 'reasoning' || itemType === 'thinking') {
      return {
        kind: 'thinking',
        title: 'Suy nghĩ',
        body: String(item.text ?? item.summary ?? ''),
        timestamp,
      };
    }
    if (itemType === 'command_execution' || itemType === 'shell') {
      const cmd = String(item.command ?? '');
      const out = String(item.aggregated_output ?? item.output ?? '').slice(0, 600);
      return {
        kind: 'shell',
        title: `Shell: ${cmd || 'command'}`,
        body: out || `(exit=${String(item.exit_code ?? 'running')})`,
        timestamp,
        meta: { command: cmd, exitCode: item.exit_code },
      };
    }
    if (itemType === 'file_change' || itemType === 'apply_patch') {
      const changes = Array.isArray(item.changes)
        ? (item.changes as Array<Record<string, unknown>>)
            .map((c) => `${String(c.kind ?? 'edit')}: ${String(c.path ?? '')}`)
            .join('\n')
        : String(item.path ?? '');
      return {
        kind: 'file_edit',
        title: 'Chỉnh sửa file',
        body: changes || 'Cập nhật file trong worktree',
        timestamp,
      };
    }
    if (itemType === 'agent_message' || typeof item.text === 'string') {
      return {
        kind: 'text',
        title: 'Phản hồi',
        body: String(item.text ?? ''),
        timestamp,
      };
    }
  }

  // 2b. Codex exec --json turn.completed usage
  if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
    const u = obj.usage as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof u.input_tokens === 'number') parts.push(`in: ${u.input_tokens}`);
    if (typeof u.cached_input_tokens === 'number') parts.push(`cached: ${u.cached_input_tokens}`);
    if (typeof u.output_tokens === 'number') parts.push(`out: ${u.output_tokens}`);
    return {
      kind: 'usage',
      title: 'Token Usage',
      body: parts.join(' • ') || JSON.stringify(u),
      timestamp,
    };
  }

  // 3. Claude stream-json assistant blocks (thinking, tool_use Bash/Edit/Write, text)
  if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
    const content = (obj.message as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking' && typeof b.thinking === 'string') {
          return { kind: 'thinking', title: 'Suy nghĩ', body: b.thinking, timestamp };
        }
        if (b.type === 'tool_use') {
          const name = String(b.name ?? '');
          const input = (b.input ?? {}) as Record<string, unknown>;
          if (/bash|shell|terminal/i.test(name)) {
            return {
              kind: 'shell',
              title: `Shell (${name})`,
              body: String(input.command ?? JSON.stringify(input)),
              timestamp,
            };
          }
          if (/edit|write|patch/i.test(name)) {
            return {
              kind: 'file_edit',
              title: `Sửa file (${name})`,
              body: String(input.file_path ?? input.path ?? JSON.stringify(input)),
              timestamp,
            };
          }
        }
        if (b.type === 'text' && typeof b.text === 'string') {
          return { kind: 'text', title: 'Phản hồi', body: b.text, timestamp };
        }
      }
    }
  }

  // 4. Claude stream-json result usage
  if (obj.type === 'result') {
    const usage = obj.usage as Record<string, unknown> | undefined;
    const parts: string[] = [];
    if (typeof usage?.input_tokens === 'number') parts.push(`in: ${usage.input_tokens}`);
    if (typeof usage?.output_tokens === 'number') parts.push(`out: ${usage.output_tokens}`);
    if (typeof obj.total_cost_usd === 'number') parts.push(`$${obj.total_cost_usd.toFixed(4)}`);
    if (parts.length > 0) {
      return { kind: 'usage', title: 'Kết quả & Usage', body: parts.join(' • '), timestamp };
    }
  }

  // 5. Errors (Codex error / turn.failed / Claude error)
  if (obj.type === 'error' || obj.type === 'turn.failed') {
    const errObj = (obj.error && typeof obj.error === 'object' ? obj.error : obj) as Record<
      string,
      unknown
    >;
    return {
      kind: 'error',
      title: `Lỗi (${String(errObj.code ?? obj.type)})`,
      body: String(errObj.message ?? trimmed),
      timestamp,
    };
  }

  return null;
}
