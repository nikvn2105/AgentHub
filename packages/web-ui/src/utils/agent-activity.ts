import { useEffect, useState } from 'react';
import { TaskLogEntry, TaskRecord } from '@agenthub/shared';

export type AgentMood =
  | 'idle'
  | 'thinking'
  | 'working'
  | 'writing'
  | 'responding'
  | 'waiting'
  | 'done'
  | 'error';

export interface TaskLiveTelemetry {
  mood: AgentMood;
  label: string;
  detail: string;
  commandCount: number;
  fileEditCount: number;
  editedFiles: string[];
  elapsedMs: number;
  isActive: boolean;
}

export function isTaskActiveStatus(status: TaskRecord['status']): boolean {
  return (
    status === 'running' ||
    status === 'fixing' ||
    status === 'reviewing' ||
    status === 'queued' ||
    status === 'pending_approval'
  );
}

export function formatDurationCompact(ms: number, running = false): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (running) {
    if (hours > 0) {
      return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }
  if (hours > 0) return `${hours}g ${mins}p`;
  if (mins > 0) return `${mins}p ${secs}s`;
  return `${secs}s`;
}

function extractFilePathsFromChange(item: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (Array.isArray(item.changes)) {
    for (const c of item.changes) {
      if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).path === 'string') {
        paths.push(String((c as Record<string, unknown>).path));
      }
    }
  }
  if (typeof item.file_path === 'string') paths.push(item.file_path);
  if (typeof item.path === 'string') paths.push(item.path);
  return paths;
}

function shortBasename(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function classifyLogEntry(entry: TaskLogEntry): {
  mood?: AgentMood;
  detail?: string;
  isCommand?: boolean;
  editedPaths?: string[];
} {
  const trimmed = entry.text.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return {};
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');

    if (type === 'item.started' || type === 'item.completed') {
      const item = (obj.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'reasoning') {
        const snippet = String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
        return {
          mood: 'thinking',
          detail: snippet || 'Đang phân tích bài toán...',
        };
      }
      if (itemType === 'command_execution') {
        const cmd = String(item.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 56);
        return {
          mood: 'working',
          detail: cmd ? `Chạy: ${cmd}` : 'Đang chạy lệnh...',
          isCommand: type === 'item.completed' || item.status === 'in_progress',
        };
      }
      if (itemType === 'file_change') {
        const files = extractFilePathsFromChange(item);
        const first = files[0] ? shortBasename(files[0]) : '';
        return {
          mood: 'writing',
          detail: first ? `Viết: ${first}` : 'Đang sửa tệp...',
          editedPaths: files,
        };
      }
      if (itemType === 'mcp_tool_call') {
        const tool = String(item.tool ?? item.name ?? 'MCP');
        return {
          mood: 'working',
          detail: `Gọi tool: ${tool}`,
          isCommand: true,
        };
      }
      if (itemType === 'agent_message' && typeof item.text === 'string') {
        return {
          mood: 'responding',
          detail: item.text.replace(/\s+/g, ' ').trim().slice(0, 64),
        };
      }
    }

    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const blocks = Array.isArray((obj.message as { content?: unknown[] }).content)
        ? ((obj.message as { content?: Array<Record<string, unknown>> }).content ?? [])
        : [];
      const last = blocks[blocks.length - 1];
      if (last?.type === 'thinking') {
        return { mood: 'thinking', detail: 'Đang suy nghĩ...' };
      }
      if (last?.type === 'tool_use') {
        const name = String(last.name ?? 'tool');
        const input = (last.input ?? {}) as Record<string, unknown>;
        const lower = name.toLowerCase();
        if (lower.includes('edit') || lower.includes('write') || lower.includes('notebook')) {
          const files = extractFilePathsFromChange(input);
          const first = files[0] ? shortBasename(files[0]) : name;
          return {
            mood: 'writing',
            detail: `Viết: ${first}`,
            editedPaths: files.length > 0 ? files : [name],
          };
        }
        const cmd = typeof input.command === 'string' ? input.command.slice(0, 52) : name;
        return {
          mood: 'working',
          detail: `Chạy: ${cmd}`,
          isCommand: true,
        };
      }
      if (last?.type === 'text') {
        return {
          mood: 'responding',
          detail: String(last.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 64),
        };
      }
    }

    if (type === 'error' || type === 'turn.failed') {
      return {
        mood: 'error',
        detail: String(obj.message ?? 'Gặp lỗi thực thi').slice(0, 64),
      };
    }
  } catch {
    return {};
  }
  return {};
}

export function deriveTaskTelemetry(task: TaskRecord, nowMs: number): TaskLiveTelemetry {
  const logs = task.logs ?? [];
  const startIso = task.process?.startedAt ?? task.createdAt;
  const startMs = Date.parse(startIso) || nowMs;
  const endMs = task.completedAt ? Date.parse(task.completedAt) || nowMs : nowMs;
  const elapsedMs = Math.max(0, endMs - startMs);

  let commandCount = 0;
  let fileEditCount = 0;
  const editedFilesSet = new Set<string>();
  let latestMood: AgentMood | null = null;
  let latestDetail = '';

  // Deduplicate item.started + item.completed command counts cleanly by counting completed or unique steps
  let startedCmdPending = false;
  for (const entry of logs) {
    if (entry.stream !== 'stdout') continue;
    const trimmed = entry.text.trim();
    const isItemStarted = trimmed.includes('"item.started"');
    const isItemCompleted = trimmed.includes('"item.completed"');
    const info = classifyLogEntry(entry);
    if (info.mood) latestMood = info.mood;
    if (info.detail) latestDetail = info.detail;
    if (info.isCommand) {
      if (isItemStarted) {
        startedCmdPending = true;
      } else if (isItemCompleted && startedCmdPending) {
        startedCmdPending = false;
        commandCount += 1;
      } else {
        commandCount += 1;
      }
    }
    if (info.editedPaths && info.editedPaths.length > 0) {
      fileEditCount += 1;
      for (const p of info.editedPaths) {
        editedFilesSet.add(shortBasename(p));
      }
    }
  }
  if (startedCmdPending) commandCount += 1;

  const isActive = isTaskActiveStatus(task.status);
  let mood: AgentMood;
  let label: string;

  if (task.status === 'pending_approval') {
    mood = 'waiting';
    label = 'Chờ duyệt';
  } else if (task.status === 'queued') {
    mood = 'waiting';
    label = 'Đang xếp hàng';
  } else if (task.status === 'reviewing') {
    mood = 'thinking';
    label = 'Critic đang duyệt';
  } else if (task.status === 'running' || task.status === 'fixing') {
    mood = latestMood ?? 'thinking';
    const moodLabels: Record<AgentMood, string> = {
      idle: 'Sẵn sàng',
      thinking: 'Đang nghĩ',
      working: 'Đang làm',
      writing: 'Đang viết',
      responding: 'Đang trả lời',
      waiting: 'Đang chờ',
      done: 'Hoàn tất',
      error: 'Gặp lỗi',
    };
    label = task.status === 'fixing' && mood === 'thinking' ? 'Đang sửa lỗi' : moodLabels[mood];
  } else if (task.status === 'completed') {
    mood = 'done';
    label = 'Hoàn tất';
  } else if (task.status === 'killed' || task.status === 'interrupted') {
    mood = 'error';
    label = task.status === 'killed' ? 'Đã dừng' : 'Bị gián đoạn';
  } else if (task.status === 'failed') {
    mood = 'error';
    label = 'Thất bại';
  } else {
    mood = 'idle';
    label = 'Sẵn sàng';
  }

  return {
    mood,
    label,
    detail: latestDetail || (isActive ? 'Đang khởi chạy phiên làm việc...' : ''),
    commandCount,
    fileEditCount,
    editedFiles: [...editedFilesSet],
    elapsedMs,
    isActive,
  };
}

export function useLiveClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}
