import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Terminal,
  GitCompare,
  Gauge,
  MessageSquareCode,
  OctagonX,
  Lock,
  Send,
  RefreshCw,
  Layers,
  FileCode2,
  GitMerge,
  ChevronDown,
  ChevronUp,
  Search,
  Clock,
  FilePenLine,
  Brain,
  ArrowDown,
  AlertTriangle,
  CheckSquare,
  Square,
  PanelRightClose,
} from 'lucide-react';
import {
  ApplyResultMode,
  BatchApplyItemResult,
  BatchApplyPreview,
  PaginatedTaskLogs,
  QuotaSnapshot,
  StructuredStreamCard,
  TaskLogEntry,
  TaskRecord,
} from '@agenthub/shared';
import { apiRequest, loadTaskDiffFiles, setShellToken } from '../api/client';
import { AgentAvatar } from './AgentAvatar';
import { MarkdownMessage } from './MarkdownMessage';
import {
  deriveTaskTelemetry,
  formatContextDisplay,
  formatDurationCompact,
  formatTokensCompact,
  isTaskActiveStatus,
  useLiveClock,
} from '../utils/agent-activity';

function parseStreamCardClient(entry: TaskLogEntry): StructuredStreamCard | null {
  const trimmed = entry.text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'item.completed' || type === 'item.started') {
      const item = (obj.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'reasoning') {
        return {
          kind: 'thinking',
          title: 'Suy nghĩ',
          body: String(item.text ?? ''),
          timestamp: entry.timestamp,
        };
      }
      if (itemType === 'command_execution') {
        return {
          kind: 'shell',
          title: `Lệnh: ${String(item.command ?? '')}`,
          body: String(item.aggregated_output ?? item.status ?? ''),
          timestamp: entry.timestamp,
        };
      }
      if (itemType === 'file_change') {
        return {
          kind: 'file_edit',
          title: 'Sửa file',
          body: JSON.stringify(item.changes ?? item, null, 2),
          timestamp: entry.timestamp,
        };
      }
      if (itemType === 'agent_message' && typeof item.text === 'string') {
        return {
          kind: 'text',
          title: 'Phản hồi Agent',
          body: item.text,
          timestamp: entry.timestamp,
        };
      }
    }
    if (type === 'turn.completed' && obj.usage) {
      return {
        kind: 'usage',
        title: 'Token Usage',
        body: JSON.stringify(obj.usage),
        timestamp: entry.timestamp,
      };
    }
    if (type === 'error' || type === 'turn.failed') {
      return {
        kind: 'error',
        title: 'Lỗi CLI',
        body: String(obj.message ?? JSON.stringify(obj.error ?? obj)),
        timestamp: entry.timestamp,
      };
    }
    // Claude stream-json assistant/tool_use/result
    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as { content?: Array<Record<string, unknown>> };
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const first = blocks[0];
      if (first?.type === 'thinking') {
        return {
          kind: 'thinking',
          title: 'Claude Thinking',
          body: String(first.thinking ?? ''),
          timestamp: entry.timestamp,
        };
      }
      if (first?.type === 'tool_use') {
        const name = String(first.name ?? 'tool');
        return {
          kind: name.toLowerCase().includes('bash') ? 'shell' : 'file_edit',
          title: `Tool: ${name}`,
          body: JSON.stringify(first.input ?? {}, null, 2),
          timestamp: entry.timestamp,
        };
      }
      if (first?.type === 'text') {
        return {
          kind: 'text',
          title: 'Claude',
          body: String(first.text ?? ''),
          timestamp: entry.timestamp,
        };
      }
    }
    if (type === 'result') {
      return {
        kind: obj.is_error ? 'error' : 'usage',
        title: obj.is_error ? 'Claude Error' : 'Claude Result',
        body: String(obj.result ?? JSON.stringify(obj.usage ?? {})),
        timestamp: entry.timestamp,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function detectLangLabel(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TSX',
    js: 'JavaScript',
    jsx: 'JSX',
    rs: 'Rust',
    json: 'JSON',
    md: 'Markdown',
    css: 'CSS',
    html: 'HTML',
    yml: 'YAML',
    yaml: 'YAML',
    toml: 'TOML',
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : 'TEXT');
}

interface RightInspectorProps {
  task: TaskRecord | null;
  requestedTask?: { taskId: string; tab: 'stream' | 'diff' };
  taskListRequest?: number;
  diffOnly?: boolean;
  tasks?: TaskRecord[];
  snapshots?: Record<string, QuotaSnapshot>;
  onSelectTask?: (taskId: string) => void;
  onKillTask: (taskId: string) => Promise<void>;
  onRefreshDiff: (taskId: string) => Promise<void>;
  onAskCritic: (taskId: string) => Promise<void>;
  onCollapse?: () => void;
}

function taskStatusBadge(status: TaskRecord['status']) {
  switch (status) {
    case 'running':
    case 'fixing':
      return { text: 'Đang chạy', cls: 'bg-blue-500/20 text-blue-300 border-blue-500/40' };
    case 'reviewing':
      return { text: 'Critic duyệt', cls: 'bg-purple-500/20 text-purple-300 border-purple-500/40' };
    case 'review_needed':
      return { text: 'Cần xem lại', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
    case 'pending_approval':
      return { text: 'Chờ duyệt', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
    case 'completed':
      return { text: 'Hoàn tất', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
    case 'failed':
    case 'killed':
    case 'rejected':
      return { text: status, cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
    default:
      return { text: status, cls: 'bg-slate-700/40 text-slate-300 border-slate-600/40' };
  }
}

type InspectorTab = 'stream' | 'diff' | 'quota' | 'critic';

export const RightInspector: React.FC<RightInspectorProps> = ({
  task,
  requestedTask,
  taskListRequest = 0,
  diffOnly = false,
  tasks = [],
  snapshots,
  onSelectTask,
  onKillTask,
  onRefreshDiff,
  onAskCritic,
  onCollapse,
}) => {
  const [selectedTab, setTab] = useState<InspectorTab>(() => requestedTask && requestedTask.taskId === task?.id ? requestedTask.tab : 'stream');
  const tab = diffOnly ? 'diff' : selectedTab;
  const [tasksExpanded, setTasksExpanded] = useState(taskListRequest > 0);
  const [taskSearch, setTaskSearch] = useState('');
  const [streamMode, setStreamMode] = useState<'cards' | 'raw'>('cards');
  const [confirmKill, setConfirmKill] = useState(false);
  const [killingTask, setKillingTask] = useState(false);
  const confirmKillTimerRef = useRef<number | null>(null);
  const [terminalInput, setTerminalInput] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [needsPin, setNeedsPin] = useState(false);
  const [pinValue, setPinValue] = useState('');
  const [pagedLogs, setPagedLogs] = useState<TaskLogEntry[]>([]);
  const [nextAfter, setNextAfter] = useState(0);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [diffInfo, setDiffInfo] = useState<Awaited<ReturnType<typeof loadTaskDiffFiles>>>();
  const diffFiles = diffInfo?.files ?? [];
  const diffFilesRequest = useRef<AbortController>();
  const [diffFilter, setDiffFilter] = useState('');
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [selectedFileDiffText, setSelectedFileDiffText] = useState<string>('');
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [applyMode, setApplyMode] = useState<ApplyResultMode>('merge');
  const [applyFeedback, setApplyFeedback] = useState<string | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
  const [batchMode, setBatchMode] = useState<'merge' | 'cherry-pick'>('merge');
  const [batchPreview, setBatchPreview] = useState<BatchApplyPreview | null>(null);
  const [batchLoadingPreview, setBatchLoadingPreview] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchResults, setBatchResults] = useState<BatchApplyItemResult[] | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [stickToBottom, setStickToBottom] = useState(true);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);

  const taskId = task?.id ?? null;

  useEffect(() => {
    setConfirmKill(false);
    setKillingTask(false);
    if (confirmKillTimerRef.current !== null) {
      window.clearTimeout(confirmKillTimerRef.current);
      confirmKillTimerRef.current = null;
    }
  }, [taskId]);

  useEffect(() => {
    if (diffOnly) return;
    if (!taskId) {
      setPagedLogs([]);
      setNextAfter(0);
      setHasMoreLogs(false);
      return;
    }
    let cancelled = false;
    setLoadingLogs(true);
    void apiRequest<PaginatedTaskLogs>(`/api/tasks/${taskId}/logs?after=0&limit=200`)
      .then((page) => {
        if (cancelled) return;
        setPagedLogs(page.logs);
        setNextAfter(page.nextAfter);
        setHasMoreLogs(page.hasMore);
      })
      .catch(() => {
        if (!cancelled) {
          setPagedLogs([]);
          setHasMoreLogs(false);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingLogs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [diffOnly, taskId]);

  const handleLoadMoreLogs = async () => {
    if (!taskId || loadingLogs) return;
    setLoadingLogs(true);
    try {
      const page = await apiRequest<PaginatedTaskLogs>(
        `/api/tasks/${taskId}/logs?after=${nextAfter}&limit=200`,
      );
      setPagedLogs((prev) => {
        const seen = new Set(prev.map((e) => e.seq).filter((s): s is number => s !== undefined));
        const fresh = page.logs.filter((e) => e.seq === undefined || !seen.has(e.seq));
        return [...prev, ...fresh];
      });
      setNextAfter(page.nextAfter);
      setHasMoreLogs(page.hasMore);
    } finally {
      setLoadingLogs(false);
    }
  };

  const mergedLogs = useMemo(() => {
    const liveLogs = task?.logs ?? [];
    if (liveLogs.length === 0) return pagedLogs;
    const seen = new Set(pagedLogs.map((e) => e.seq).filter((s): s is number => s !== undefined));
    const tail = liveLogs.filter((e) => e.seq === undefined || !seen.has(e.seq));
    return [...pagedLogs, ...tail];
  }, [pagedLogs, task?.logs]);

  const structuredCards = useMemo(
    () =>
      mergedLogs
        .map((entry) => parseStreamCardClient(entry))
        .filter((c): c is StructuredStreamCard => c !== null),
    [mergedLogs],
  );

  // Auto-scroll task stream/logs to newest running line unless user scrolled up
  useLayoutEffect(() => {
    if (!stickToBottom || tab !== 'stream') return;
    const scroll = () => {
      const el = streamScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    scroll();
    const raf = window.requestAnimationFrame(scroll);
    return () => window.cancelAnimationFrame(raf);
  }, [mergedLogs.length, structuredCards.length, streamMode, stickToBottom, tab, taskId]);

  const handleStreamScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStickToBottom(distanceFromBottom < 60);
  };

  const loadDiffFiles = async (id: string) => {
    diffFilesRequest.current?.abort();
    const controller = new AbortController();
    diffFilesRequest.current = controller;
    try {
      const info = await loadTaskDiffFiles(id, controller.signal);
      if (!controller.signal.aborted) {
        setDiffInfo(info);
        if (info.worktreeCleaned && !info.message) await onRefreshDiff(id);
      }
    } catch {
      if (!controller.signal.aborted) setDiffInfo(undefined);
    }
  };

  useEffect(() => {
    if (taskId && requestedTask?.taskId === taskId) {
      setTab(requestedTask.tab);
      setTasksExpanded(false);
    }
  }, [requestedTask, taskId]);

  useEffect(() => {
    if (!taskListRequest) return;
    setTab('stream');
    setTaskSearch('');
    setTasksExpanded(true);
  }, [taskListRequest]);

  useEffect(() => {
    setConfirmKill(false);
    setDiffInfo(undefined);
    setSelectedDiffFile(null);
    setSelectedFileDiffText('');
    setApplyFeedback(null);
    if (taskId && tab === 'diff') {
      void loadDiffFiles(taskId);
    }
    return () => diffFilesRequest.current?.abort();
  }, [taskId, tab]);

  const handleOpenDiffFile = async (filePath: string) => {
    if (!taskId) return;
    setSelectedDiffFile(filePath);
    setLoadingFileDiff(true);
    try {
      const res = await apiRequest<{ diff: string; oversized?: boolean }>(
        `/api/tasks/${taskId}/diff/file?path=${encodeURIComponent(filePath)}`,
      );
      setSelectedFileDiffText(res.diff);
    } catch (err: unknown) {
      setSelectedFileDiffText(err instanceof Error ? err.message : 'Không thể tải diff file.');
    } finally {
      setLoadingFileDiff(false);
    }
  };

  const handleApplyResult = async () => {
    if (!taskId) return;
    setApplyFeedback(null);
    try {
      const res = await apiRequest<{ ok?: boolean; message?: string; conflicts?: string[]; approval?: { id: string } }>(
        `/api/tasks/${taskId}/apply`,
        {
          method: 'POST',
          body: JSON.stringify({ mode: applyMode, requireApproval: true }),
        },
      );
      if (res.approval) {
        setApplyFeedback('Đã tạo thẻ phê duyệt áp dụng kết quả. Vui lòng duyệt trong khung Chat.');
      } else {
        const conflictNote = res.conflicts?.length ? ` Conflict: ${res.conflicts.join(', ')}` : '';
        setApplyFeedback(`${res.message ?? 'Hoàn tất'}${conflictNote}`);
      }
    } catch (err: unknown) {
      setApplyFeedback(err instanceof Error ? err.message : 'Lỗi áp dụng kết quả.');
    }
  };

  const sortedTasks = useMemo(() => {
    return [...tasks].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }, [tasks]);

  const completedBranchTasks = useMemo(
    () => sortedTasks.filter((t) => t.status === 'completed' && Boolean(t.branchName)),
    [sortedTasks],
  );

  // Auto-preview file overlaps whenever selected batch branches change
  useEffect(() => {
    if (!batchOpen || batchSelectedIds.length === 0) {
      setBatchPreview(null);
      return;
    }
    let cancelled = false;
    setBatchLoadingPreview(true);
    setBatchError(null);
    void apiRequest<BatchApplyPreview>('/api/tasks/batch-apply/preview', {
      method: 'POST',
      body: JSON.stringify({ taskIds: batchSelectedIds }),
    })
      .then((res) => {
        if (!cancelled) setBatchPreview(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setBatchError(err instanceof Error ? err.message : 'Không thể phân tích trùng lặp nhánh.');
        }
      })
      .finally(() => {
        if (!cancelled) setBatchLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
  }, [batchOpen, batchSelectedIds]);

  const toggleBatchTask = (id: string) => {
    setBatchResults(null);
    setBatchSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleRunBatchApply = async () => {
    if (batchSelectedIds.length === 0 || batchRunning) return;
    setBatchRunning(true);
    setBatchError(null);
    setBatchResults(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        results: BatchApplyItemResult[];
      }>('/api/tasks/batch-apply', {
        method: 'POST',
        body: JSON.stringify({ taskIds: batchSelectedIds, mode: batchMode }),
      });
      setBatchResults(res.results);
      if (taskId) {
        void onRefreshDiff(taskId);
      }
    } catch (err: unknown) {
      setBatchError(err instanceof Error ? err.message : 'Gộp hàng loạt thất bại.');
    } finally {
      setBatchRunning(false);
    }
  };

  const anyActiveTask = useMemo(
    () => Boolean((task && isTaskActiveStatus(task.status)) || tasks.some((t) => isTaskActiveStatus(t.status))),
    [task, tasks],
  );
  const nowMs = useLiveClock(anyActiveTask);

  const visibleTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return q
      ? sortedTasks.filter(
          (t) =>
            t.title.toLowerCase().includes(q) ||
            t.id.toLowerCase().includes(q) ||
            t.executorAgentId.toLowerCase().includes(q) ||
            t.status.toLowerCase().includes(q),
        )
      : sortedTasks;
  }, [sortedTasks, taskSearch]);

  if (!task) {
    return (
      <aside className="flex flex-col h-full bg-hub-panel border-l border-hub-border overflow-hidden">
        {onCollapse && (
          <div className="px-3 py-2 border-b border-hub-border flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Inspector
            </span>
            <button
              type="button"
              onClick={onCollapse}
              className="hidden md:inline-flex p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-hub-card transition focus-visible:outline-sky-400"
              aria-label="Đóng bảng Terminal / Git Diff"
              title="Đóng bảng Terminal / Git Diff"
            >
              <PanelRightClose className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-zinc-400">
          <Terminal className="w-8 h-8 mb-2 text-zinc-600" />
          <p className="text-xs">Chưa có tác vụ nào. Hãy giao việc từ khung Chat.</p>
        </div>
      </aside>
    );
  }

  const handleSendInput = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!terminalInput.trim()) return;
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ sent: boolean; message: string }>(
        `/api/tasks/${task.id}/input`,
        {
          method: 'POST',
          body: JSON.stringify({ input: terminalInput }),
        },
      );
      setStatusMsg(res.message);
      setTerminalInput('');
    } catch (err: unknown) {
      const e2 = err as Error & { requiresShellPin?: boolean };
      if (e2.requiresShellPin) {
        setNeedsPin(true);
      }
      setStatusMsg(e2.message);
    }
  };

  const handleUnlockPin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ shellToken: string }>('/api/remote/shell-unlock', {
        method: 'POST',
        body: JSON.stringify({ pin: pinValue }),
      });
      setShellToken(res.shellToken);
      setNeedsPin(false);
      setPinValue('');
      setStatusMsg('Đã mở khóa Shell PIN. Bạn có thể gửi lệnh vào Terminal.');
    } catch (err: unknown) {
      setStatusMsg(err instanceof Error ? err.message : 'Mở khóa thất bại');
    }
  };

  return (
    <aside className="flex flex-col h-full bg-hub-panel border-l border-hub-border overflow-hidden">
      {/* Unified Compact Task Header + Collapsible Task Switcher (~68px total) */}
      {!diffOnly && (() => {
        const activeTaskForTelemetry: TaskRecord = { ...task, logs: mergedLogs };
        const tel = deriveTaskTelemetry(activeTaskForTelemetry, nowMs, snapshots);
        const ctxInfo = formatContextDisplay(tel.contextUsage);
        const isLead = task.id.startsWith('lead_chat_');
        return (
          <div className="border-b border-hub-border bg-hub-panel shrink-0">
            <div className="px-2.5 py-2 space-y-1.5">
              {/* Row 1: Avatar + Clickable Task Dropdown + Stop + Collapse */}
              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (!onSelectTask || sortedTasks.length === 0) return;
                    setTasksExpanded((v) => !v);
                    if (tasksExpanded) setTaskSearch('');
                  }}
                  className="flex items-center gap-2 min-w-0 flex-1 text-left rounded-lg max-md:min-h-11 focus-visible:outline-sky-400 hover:bg-hub-card/70 px-1 py-0.5 -mx-1 transition"
                  aria-expanded={onSelectTask ? tasksExpanded : undefined}
                  title="Bấm để chuyển đổi hoặc tìm tác vụ khác"
                >
                  <AgentAvatar
                    agentId={task.executorAgentId}
                    mood={tel.mood}
                    size="sm"
                    role={isLead ? 'lead' : 'exec'}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="text-xs font-semibold text-zinc-100 truncate">
                        {task.title}
                      </span>
                      {onSelectTask && sortedTasks.length > 1 && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-hub-bg border border-hub-border text-[10px] font-mono text-zinc-400 shrink-0">
                          {sortedTasks.length}
                          {tasksExpanded ? (
                            <ChevronUp className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                        </span>
                      )}
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  {tel.isActive && (
                    <button
                      type="button"
                      disabled={killingTask}
                      onClick={() => {
                        if (killingTask) return;
                        if (confirmKill) {
                          if (confirmKillTimerRef.current !== null) {
                            window.clearTimeout(confirmKillTimerRef.current);
                            confirmKillTimerRef.current = null;
                          }
                          setConfirmKill(false);
                          setKillingTask(true);
                          void onKillTask(task.id)
                            .catch((err: unknown) => {
                              setStatusMsg(err instanceof Error ? err.message : 'Không thể dừng tác vụ.');
                            })
                            .finally(() => setKillingTask(false));
                        } else {
                          setConfirmKill(true);
                          if (confirmKillTimerRef.current !== null) {
                            window.clearTimeout(confirmKillTimerRef.current);
                          }
                          confirmKillTimerRef.current = window.setTimeout(() => {
                            setConfirmKill(false);
                            confirmKillTimerRef.current = null;
                          }, 4000);
                        }
                      }}
                      className={`px-2 py-1 rounded-lg border text-[11px] font-medium flex items-center gap-1 shrink-0 disabled:opacity-50 ${
                        killingTask
                          ? 'bg-amber-600/30 border-amber-400/50 text-amber-200'
                          : confirmKill
                            ? 'bg-rose-600 border-amber-300 text-white animate-pulse'
                            : 'bg-rose-600/15 hover:bg-rose-600/30 border-rose-500/40 text-rose-300'
                      }`}
                      title="Bấm 2 lần để xác nhận dừng tiến trình"
                    >
                      <OctagonX className="w-3 h-3" />
                      {killingTask ? '...' : confirmKill ? 'Dừng?' : 'Dừng'}
                    </button>
                  )}
                  {onCollapse && (
                    <button
                      type="button"
                      onClick={onCollapse}
                      className="hidden md:inline-flex p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-hub-card transition focus-visible:outline-sky-400"
                      aria-label="Đóng bảng Terminal / Git Diff"
                      title="Đóng bảng Terminal / Git Diff"
                    >
                      <PanelRightClose className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Row 2: Compact single-line telemetry */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-zinc-400">
                <span className="text-zinc-200 font-medium">{task.executorAgentId}</span>
                <span
                  className={`px-1.5 py-0.2 rounded-full font-semibold ${
                    tel.isActive
                      ? 'bg-sky-500/20 text-sky-300'
                      : tel.mood === 'error'
                        ? 'bg-rose-500/20 text-rose-300'
                        : 'bg-emerald-500/15 text-emerald-300'
                  }`}
                >
                  {tel.label}
                </span>
                <span className="inline-flex items-center gap-0.5 font-mono text-zinc-300">
                  <Clock className="w-2.5 h-2.5 text-zinc-400" />
                  {formatDurationCompact(tel.elapsedMs, tel.isActive)}
                </span>
                {task.model && task.model !== 'auto' && (
                  <span
                    className="px-1.5 py-0.2 rounded bg-purple-500/15 border border-purple-500/30 font-mono text-purple-200"
                    title={task.modelReason ?? `Model: ${task.model}`}
                  >
                    {task.model}
                    {task.reasoningEffort && task.reasoningEffort !== 'auto'
                      ? ` · ${task.reasoningEffort}`
                      : ''}
                  </span>
                )}
                {ctxInfo && (
                  <span
                    className={`inline-flex items-center gap-0.5 font-mono font-semibold ${ctxInfo.toneClass}`}
                    title={`Ngữ cảnh: ${ctxInfo.full}${tel.contextUsage?.totalTokens ? ` • Tổng phiên: ${formatTokensCompact(tel.contextUsage.totalTokens)}` : ''}`}
                  >
                    <Brain className="w-2.5 h-2.5" />
                    {ctxInfo.short}
                  </span>
                )}
                <span className="inline-flex items-center gap-0.5 font-mono text-sky-300" title="Số lệnh đã chạy">
                  <Terminal className="w-2.5 h-2.5" /> {tel.commandCount}
                </span>
                <span
                  className="inline-flex items-center gap-0.5 font-mono text-emerald-300"
                  title={tel.editedFiles.length > 0 ? `Đã viết: ${tel.editedFiles.join(', ')}` : 'Số tệp đã sửa'}
                >
                  <FilePenLine className="w-2.5 h-2.5" /> {tel.fileEditCount}
                </span>
              </div>
            </div>

            {/* Ultra-slim 2px context progress bar */}
            {ctxInfo && ctxInfo.pct !== null && (
              <div className="h-[2px] w-full bg-hub-bg">
                <div
                  className={`h-full transition-all duration-300 ${ctxInfo.barClass}`}
                  style={{ width: `${Math.max(2, ctxInfo.pct)}%` }}
                />
              </div>
            )}

            {/* Expandable Task Switcher Drawer (hidden by default to maximize Terminal/Diff space) */}
            {tasksExpanded && onSelectTask && sortedTasks.length > 0 && (
              <div className="px-2.5 py-2 border-t border-hub-border bg-hub-bg/90 space-y-1.5">
                <div className="relative">
                  <Search className="w-3 h-3 text-zinc-500 absolute left-2 top-1/2 -translate-y-1/2" />
                  <input
                    value={taskSearch}
                    onChange={(e) => setTaskSearch(e.target.value)}
                    placeholder={`Tìm trong ${sortedTasks.length} tác vụ theo tên, ID, agent...`}
                    className="w-full rounded-lg bg-hub-panel border border-hub-border pl-7 pr-2.5 py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500"
                    aria-label="Tìm tác vụ"
                    autoFocus={!taskListRequest || window.matchMedia('(min-width: 768px)').matches}
                  />
                </div>
                <div className="max-h-52 overflow-y-auto space-y-1 pr-0.5">
                  {visibleTasks.map((t) => {
                    const badge = taskStatusBadge(t.status);
                    const tTel = deriveTaskTelemetry(t, nowMs, snapshots);
                    const tCtx = formatContextDisplay(tTel.contextUsage);
                    const selected = t.id === task.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => {
                          onSelectTask(t.id);
                          setTasksExpanded(false);
                          setTaskSearch('');
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg border transition flex items-center justify-between gap-2 max-md:min-h-11 focus-visible:outline-sky-400 ${
                          selected
                            ? 'bg-hub-card border-sky-500/50'
                            : 'bg-hub-card/40 border-hub-border/60 hover:bg-hub-card'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <AgentAvatar
                            agentId={t.executorAgentId}
                            mood={tTel.mood}
                            size="xs"
                            role={t.id.startsWith('lead_chat_') ? 'lead' : 'exec'}
                          />
                          <div className="min-w-0">
                            <div className="text-[11px] font-medium text-zinc-100 truncate">{t.title}</div>
                            <div className="text-[10px] text-zinc-400 truncate flex items-center gap-1.5">
                              <span>{t.executorAgentId}</span>
                              <span>·</span>
                              <span className="font-mono">{formatDurationCompact(tTel.elapsedMs, tTel.isActive)}</span>
                              {tCtx && <span className={`font-mono ${tCtx.toneClass}`}>· {tCtx.short}</span>}
                            </div>
                          </div>
                        </div>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${badge.cls}`}>
                          {tTel.isActive ? tTel.label : badge.text}
                        </span>
                      </button>
                    );
                  })}
                  {visibleTasks.length === 0 && (
                    <p className="text-[11px] text-zinc-500 italic px-1">Không tìm thấy task khớp.</p>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* Tabs */}
      {!diffOnly && <div className="grid grid-cols-4 border-b border-hub-border bg-hub-bg/60 text-[11px] shrink-0">
        {[
          { id: 'stream', label: 'Terminal', icon: <Terminal className="w-3.5 h-3.5" /> },
          { id: 'diff', label: 'Git Diff', icon: <GitCompare className="w-3.5 h-3.5" /> },
          { id: 'quota', label: 'Quota', icon: <Gauge className="w-3.5 h-3.5" /> },
          { id: 'critic', label: 'Critic', icon: <MessageSquareCode className="w-3.5 h-3.5" /> },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id as InspectorTab)}
            className={`py-2 flex items-center justify-center gap-1 border-b-2 transition max-md:min-h-11 focus-visible:outline-sky-400 ${
              tab === item.id
                ? 'border-blue-500 text-blue-300 bg-hub-card/40'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>}

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3 max-md:min-w-0 max-md:overflow-x-hidden">
        {tab === 'stream' && (
          <div className="flex flex-col h-full space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <div className="inline-flex rounded-lg bg-hub-bg border border-hub-border p-0.5">
                <button
                  type="button"
                  onClick={() => setStreamMode('cards')}
                  className={`px-2 py-0.5 rounded flex items-center gap-1 ${
                    streamMode === 'cards' ? 'bg-blue-600 text-white' : 'text-slate-400'
                  }`}
                >
                  <Layers className="w-3 h-3" /> Thẻ ({structuredCards.length})
                </button>
                <button
                  type="button"
                  onClick={() => setStreamMode('raw')}
                  className={`px-2 py-0.5 rounded ${
                    streamMode === 'raw' ? 'bg-blue-600 text-white' : 'text-slate-400'
                  }`}
                >
                  Log thô ({mergedLogs.length})
                </button>
              </div>
            </div>

            <div className="relative flex-1 flex flex-col min-h-0">
              {streamMode === 'cards' && structuredCards.length > 0 ? (
                <div
                  ref={streamScrollRef}
                  onScroll={handleStreamScroll}
                  className="flex-1 overflow-y-auto space-y-2 pr-0.5"
                >
                  {structuredCards.map((card, idx) => (
                    <div
                      key={idx}
                      className={`rounded-xl border p-2.5 text-[11px] space-y-1 ${
                        card.kind === 'error'
                          ? 'bg-rose-500/10 border-rose-500/40 text-rose-200'
                          : card.kind === 'shell'
                            ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-100'
                            : card.kind === 'file_edit'
                              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-100'
                              : card.kind === 'thinking'
                                ? 'bg-purple-500/10 border-purple-500/30 text-purple-200'
                                : 'bg-hub-card border-hub-border text-slate-200'
                      }`}
                    >
                      <div className="font-semibold text-[10px] uppercase tracking-wider opacity-80">
                        {card.title}
                      </div>
                      {card.kind === 'text' ? (
                        <div className="max-h-60 overflow-y-auto">
                          <MarkdownMessage content={card.body} collapsible={false} />
                        </div>
                      ) : (
                        <pre className="whitespace-pre-wrap font-mono text-[11px] max-h-40 overflow-y-auto">
                          {card.body}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  ref={streamScrollRef}
                  onScroll={handleStreamScroll}
                  className="flex-1 rounded-xl bg-black/70 border border-hub-border p-2.5 font-mono text-[11px] overflow-y-auto space-y-1"
                >
                  {mergedLogs.map((entry, idx) => (
                    <div
                      key={entry.seq ?? idx}
                      className={
                        entry.stream === 'stderr'
                          ? 'text-rose-400'
                          : entry.stream === 'system'
                            ? 'text-amber-300'
                            : entry.stream === 'stdin'
                              ? 'text-cyan-300'
                              : 'text-slate-200'
                      }
                    >
                      <span className="text-slate-500 mr-1.5">
                        [{new Date(entry.timestamp).toLocaleTimeString('vi-VN')}]
                      </span>
                      {entry.stream === 'stdin' ? '> ' : ''}
                      {entry.text}
                    </div>
                  ))}
                  {hasMoreLogs && (
                    <button
                      type="button"
                      disabled={loadingLogs}
                      onClick={() => void handleLoadMoreLogs()}
                      className="mt-2 px-2.5 py-1 rounded bg-hub-card border border-hub-border text-blue-300 hover:bg-blue-500/20 text-[11px]"
                    >
                      {loadingLogs ? 'Đang tải...' : 'Tải thêm log'}
                    </button>
                  )}
                </div>
              )}

              {!stickToBottom && (
                <button
                  type="button"
                  onClick={() => {
                    setStickToBottom(true);
                    const el = streamScrollRef.current;
                    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
                  }}
                  className="absolute bottom-2.5 right-2.5 z-20 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-blue-600/95 hover:bg-blue-500 text-white text-[11px] font-medium shadow-lg shadow-black/50 border border-blue-400/50 transition"
                  title="Kéo xuống dòng log mới nhất"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  <span>Xuống cuối</span>
                </button>
              )}
            </div>

            {needsPin && (
              <form
                onSubmit={handleUnlockPin}
                className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/40 flex items-center gap-2"
              >
                <Lock className="w-4 h-4 text-amber-300 shrink-0" />
                <input
                  type="password"
                  value={pinValue}
                  onChange={(e) => setPinValue(e.target.value)}
                  placeholder="Nhập Shell PIN để mở khóa PTY..."
                  className="flex-1 rounded bg-hub-bg border border-hub-border px-2 py-1 text-xs text-slate-100"
                />
                <button
                  type="submit"
                  className="px-2.5 py-1 rounded bg-amber-500 text-black text-xs font-semibold"
                >
                  Mở
                </button>
              </form>
            )}

            <form onSubmit={handleSendInput} className="flex items-center gap-1.5">
              <input
                value={terminalInput}
                onChange={(e) => setTerminalInput(e.target.value)}
                placeholder="Takeover: gửi lệnh trực tiếp vào PTY..."
                className="flex-1 rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 font-mono text-xs text-slate-100"
              />
              <button
                type="submit"
                className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
            {statusMsg && <p className="text-[11px] text-amber-300">{statusMsg}</p>}
          </div>
        )}

        {tab === 'diff' && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap justify-between items-center gap-2">
              <span className="text-xs text-slate-400">
                Worktree Diff ({diffFiles.length} file)
              </span>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Cách áp dụng thay đổi"
                  value={applyMode}
                  onChange={(e) => setApplyMode(e.target.value as ApplyResultMode)}
                  className="rounded bg-hub-bg border border-hub-border px-1.5 py-1 text-[11px] text-slate-200 max-md:min-h-11 focus-visible:outline-sky-400"
                >
                  <option value="merge">Merge --no-ff</option>
                  <option value="cherry-pick">Cherry-pick</option>
                  <option value="push-pr">Tạo lệnh PR</option>
                </select>
                <button
                  type="button"
                  disabled={Boolean(diffInfo?.message)}
                  onClick={() => void handleApplyResult()}
                  className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium flex items-center gap-1 max-md:min-h-11 focus-visible:outline-sky-400 disabled:opacity-50"
                >
                  <GitMerge className="w-3 h-3" /> Áp dụng
                </button>
                <button
                  type="button"
                  aria-label="Tải lại Diff"
                  onClick={() => {
                    void onRefreshDiff(task.id);
                    void loadDiffFiles(task.id);
                  }}
                  className="text-xs text-blue-400 hover:text-blue-300 flex items-center justify-center gap-1 max-md:size-11 focus-visible:outline-sky-400"
                >
                  <RefreshCw className="w-3 h-3" />
                </button>
              </div>
            </div>

            {diffInfo?.worktreeCleaned && (
              <p className="text-xs text-slate-400" role="status">
                {diffInfo.message ?? 'Worktree đã được dọn. Diff lấy từ nhánh Git.'}
              </p>
            )}

            {applyFeedback && (
              <div className="rounded-lg bg-blue-500/10 border border-blue-500/30 p-2 text-[11px] text-blue-200">
                {applyFeedback}
              </div>
            )}

            {/* Batch Multi-Branch Apply Panel */}
            {completedBranchTasks.length >= 2 && (
              <div className="rounded-xl bg-hub-card/70 border border-hub-border overflow-hidden">
                <button
                  type="button"
                  onClick={() => setBatchOpen((v) => !v)}
                  className="w-full px-2.5 py-2 flex items-center justify-between text-left text-[11px] font-semibold text-slate-200 hover:bg-hub-card max-md:min-h-11 focus-visible:outline-sky-400"
                >
                  <span className="flex items-center gap-1.5">
                    <GitMerge className="w-3.5 h-3.5 text-emerald-400" />
                    Gộp nhiều nhánh ({completedBranchTasks.length} nhánh hoàn tất)
                  </span>
                  {batchOpen ? (
                    <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  )}
                </button>
                {batchOpen && (
                  <div className="p-2.5 border-t border-hub-border space-y-2 text-[11px]">
                    <div className="max-h-36 overflow-y-auto space-y-1">
                      {completedBranchTasks.slice(0, 15).map((bt) => {
                        const checked = batchSelectedIds.includes(bt.id);
                        return (
                          <button
                            key={bt.id}
                            type="button"
                            onClick={() => toggleBatchTask(bt.id)}
                            className={`w-full px-2 py-1 rounded-lg border text-left flex items-center justify-between gap-2 max-md:min-h-11 focus-visible:outline-sky-400 ${
                              checked
                                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-100'
                                : 'bg-hub-bg/60 border-hub-border text-slate-300 hover:bg-hub-card'
                            }`}
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              {checked ? (
                                <CheckSquare className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              ) : (
                                <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                              )}
                              <span className="truncate">{bt.title}</span>
                            </span>
                            <span className="font-mono text-[10px] text-slate-400 shrink-0 max-md:max-w-[40%] max-md:truncate">
                              {bt.branchName?.replace(/^agenthub\//, '')}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {batchLoadingPreview && (
                      <div className="text-[11px] text-slate-400">Đang kiểm tra file trùng lặp...</div>
                    )}

                    {batchPreview && batchPreview.overlaps.length > 0 && (
                      <div className="rounded-lg bg-amber-500/10 border border-amber-500/40 p-2 space-y-1 text-amber-200">
                        <div className="font-semibold flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          Cảnh báo trùng file ({batchPreview.overlaps.length} file sửa ở ≥2 nhánh)
                        </div>
                        <div className="max-h-24 overflow-y-auto space-y-0.5 font-mono text-[10px]">
                          {batchPreview.overlaps.map((ov) => (
                            <div key={ov.path} className="truncate">
                              • {ov.path} ({ov.taskIds.length} nhánh)
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {batchPreview &&
                      batchPreview.overlaps.length === 0 &&
                      batchSelectedIds.length >= 2 && (
                        <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-2 py-1 text-emerald-300">
                          Không có file trùng lặp giữa {batchSelectedIds.length} nhánh đã chọn.
                        </div>
                      )}

                    <div className="flex items-center justify-between gap-2 pt-0.5 max-md:flex-wrap">
                      <select
                        aria-label="Cách gộp nhánh"
                        value={batchMode}
                        onChange={(e) => setBatchMode(e.target.value as 'merge' | 'cherry-pick')}
                        className="rounded bg-hub-bg border border-hub-border px-2 py-1 text-[11px] text-slate-200 max-md:min-h-11 focus-visible:outline-sky-400"
                      >
                        <option value="merge">Merge --no-ff tuần tự</option>
                        <option value="cherry-pick">Cherry-pick tuần tự</option>
                      </select>
                      <button
                        type="button"
                        disabled={batchSelectedIds.length === 0 || batchRunning}
                        onClick={() => void handleRunBatchApply()}
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-semibold flex items-center gap-1 max-md:min-h-11 focus-visible:outline-sky-400"
                      >
                        <GitMerge className="w-3 h-3" />
                        {batchRunning
                          ? 'Đang gộp...'
                          : `Gộp tuần tự (${batchSelectedIds.length})`}
                      </button>
                    </div>

                    {batchError && <div className="text-rose-300">{batchError}</div>}

                    {batchResults && (
                      <div className="space-y-1 pt-1 border-t border-hub-border">
                        {batchResults.map((r) => (
                          <div
                            key={r.taskId}
                            className={`px-2 py-1 rounded text-[10px] ${
                              r.ok
                                ? 'bg-emerald-500/15 text-emerald-200'
                                : 'bg-rose-500/15 text-rose-200'
                            }`}
                          >
                            <strong>{r.branchName || r.taskId}:</strong> {r.message}
                            {r.conflicts?.length ? ` (Conflict: ${r.conflicts.join(', ')})` : ''}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {diffFiles.length > 0 && (
              <div className="space-y-1.5">
                {diffFiles.length > 8 && (
                  <input
                    aria-label="Lọc tên file"
                    value={diffFilter}
                    onChange={(e) => setDiffFilter(e.target.value)}
                    placeholder="Lọc tên file..."
                    className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1 text-[11px] text-slate-200 max-md:min-h-11 focus-visible:outline-sky-400"
                  />
                )}
                <div className="max-h-40 overflow-y-auto space-y-1">
                  {diffFiles
                    .filter((f) => !diffFilter || f.path.toLowerCase().includes(diffFilter.toLowerCase()))
                    .map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        onClick={() => void handleOpenDiffFile(f.path)}
                        className={`w-full px-2 py-1.5 rounded-lg border text-left text-[11px] flex items-center justify-between gap-2 max-md:min-h-11 focus-visible:outline-sky-400 ${
                          selectedDiffFile === f.path
                            ? 'bg-blue-600/20 border-blue-500/50 text-blue-200'
                            : 'bg-hub-bg/60 border-hub-border text-slate-300 hover:bg-hub-card'
                        }`}
                      >
                        <span className="font-mono truncate flex items-center gap-1.5" title={f.path}>
                          <FileCode2 className="w-3 h-3 text-blue-400 shrink-0" />
                          {f.path}
                        </span>
                        <span className="shrink-0 flex items-center gap-1.5 text-[10px]">
                          <span className="px-1 rounded bg-hub-card text-slate-400">
                            {detectLangLabel(f.path)}
                          </span>
                          <span className="text-emerald-400">+{f.additions}</span>
                          <span className="text-rose-400">-{f.deletions}</span>
                        </span>
                      </button>
                    ))}
                </div>
              </div>
            )}

            {!diffInfo?.message && <pre
              tabIndex={diffOnly ? 0 : undefined}
              aria-label={diffOnly ? 'Nội dung Git Diff' : undefined}
              className="max-w-full rounded-xl bg-black/70 border border-hub-border p-3 font-mono text-[11px] overflow-x-auto whitespace-pre-wrap max-md:whitespace-pre focus-visible:outline-sky-400"
            >
              {loadingFileDiff ? (
                <span className="text-slate-400">Đang tải diff...</span>
              ) : (selectedFileDiffText || task.diffText) ? (
                (selectedFileDiffText || task.diffText || '').split('\n').map((line, idx) => (
                  <div
                    key={idx}
                    className={
                      line.startsWith('+') && !line.startsWith('+++')
                        ? 'text-emerald-400 bg-emerald-500/10'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'text-rose-400 bg-rose-500/10'
                          : line.startsWith('@@')
                            ? 'text-cyan-400'
                            : 'text-slate-300'
                    }
                  >
                    {line}
                  </div>
                ))
              ) : (
                <span className="text-slate-500">Chưa có thay đổi git diff.</span>
              )}
            </pre>}
          </div>
        )}

        {tab === 'quota' && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-hub-card border border-hub-border p-2.5">
                <div className="text-[10px] text-slate-400">Trước (Layer 1)</div>
                <div className="text-base font-bold text-slate-100">
                  {task.quotaBefore?.primaryUsedPct != null
                    ? `${task.quotaBefore.primaryUsedPct}%`
                    : 'Chưa đo được'}
                </div>
              </div>
              <div className="rounded-xl bg-hub-card border border-hub-border p-2.5">
                <div className="text-[10px] text-slate-400">Trực tiếp (Layer 2)</div>
                <div className="text-base font-bold text-blue-300">
                  {task.quotaLive?.primaryUsedPct != null
                    ? `${task.quotaLive.primaryUsedPct}%`
                    : 'Chưa đo được'}
                </div>
              </div>
              <div className="rounded-xl bg-hub-card border border-hub-border p-2.5">
                <div className="text-[10px] text-slate-400">Sau (Layer 3)</div>
                <div className="text-base font-bold text-emerald-300">
                  {task.quotaAfter?.primaryUsedPct != null
                    ? `${task.quotaAfter.primaryUsedPct}%`
                    : 'Chưa đo được'}
                </div>
              </div>
            </div>

            {task.quotaDelta && (
              <div className="rounded-xl bg-hub-card border border-emerald-500/30 p-3 space-y-1.5">
                <div className="text-xs font-semibold text-emerald-300">
                  Chênh lệch chính xác (After - Before)
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Quota tiêu thụ:</span>
                  <span className="font-mono text-slate-100">
                    {task.quotaDelta.deltaUsedPct != null
                      ? `+${task.quotaDelta.deltaUsedPct}%`
                      : '—'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Input / Cache / Output tokens:</span>
                  <span className="font-mono text-slate-100">
                    {task.quotaDelta.deltaInputTokens} / {task.quotaDelta.deltaCacheReadTokens} /{' '}
                    {task.quotaDelta.deltaOutputTokens}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Chi phí ước tính:</span>
                  <span className="font-mono text-emerald-300">
                    ${task.quotaDelta.deltaCostUsd.toFixed(4)}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'critic' && (
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => void onAskCritic(task.id)}
              className="w-full py-2 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/40 text-blue-300 text-xs font-medium"
            >
              Gọi Critic kiểm duyệt ngay
            </button>
            {task.criticReviews.length === 0 ? (
              <p className="text-xs text-slate-500 italic">Chưa có đánh giá nào từ Critic.</p>
            ) : (
              task.criticReviews.map((rev, i) => (
                <div
                  key={i}
                  className="rounded-xl bg-hub-card border border-hub-border p-3 space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-100">
                      {rev.criticAgentId} • Vòng {rev.loopNumber}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                        rev.verdict === 'approve'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-amber-500/20 text-amber-300'
                      }`}
                    >
                      {rev.verdict}
                    </span>
                  </div>
                  <p className="text-slate-300">{rev.summary}</p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
