import React, { useEffect, useMemo, useState } from 'react';
import {
  Terminal,
  GitCompare,
  Gauge,
  MessageSquareCode,
  OctagonX,
  Lock,
  Send,
  RefreshCw,
} from 'lucide-react';
import { PaginatedTaskLogs, TaskLogEntry, TaskRecord } from '@agenthub/shared';
import { apiRequest, setShellToken } from '../api/client';

interface RightInspectorProps {
  task: TaskRecord | null;
  onKillTask: (taskId: string) => Promise<void>;
  onRefreshDiff: (taskId: string) => Promise<void>;
  onAskCritic: (taskId: string) => Promise<void>;
}

type InspectorTab = 'stream' | 'diff' | 'quota' | 'critic';

export const RightInspector: React.FC<RightInspectorProps> = ({
  task,
  onKillTask,
  onRefreshDiff,
  onAskCritic,
}) => {
  const [tab, setTab] = useState<InspectorTab>('stream');
  const [terminalInput, setTerminalInput] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [needsPin, setNeedsPin] = useState(false);
  const [pinValue, setPinValue] = useState('');
  const [pagedLogs, setPagedLogs] = useState<TaskLogEntry[]>([]);
  const [nextAfter, setNextAfter] = useState(0);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const taskId = task?.id ?? null;

  useEffect(() => {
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
  }, [taskId]);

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

  if (!task) {
    return (
      <aside className="flex flex-col items-center justify-center h-full bg-hub-panel border-l border-hub-border p-6 text-center text-slate-400">
        <Terminal className="w-8 h-8 mb-2 text-slate-600" />
        <p className="text-xs">Chọn một tác vụ bên trái hoặc trong Chat để kiểm tra chi tiết.</p>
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
      {/* Header */}
      <div className="p-3 border-b border-hub-border flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-100 truncate">{task.title}</div>
          <div className="text-[10px] text-slate-400 truncate">
            {task.executorAgentId} • {task.branchName ?? 'workspace'}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void onKillTask(task.id)}
          className="px-2.5 py-1.5 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 text-xs font-medium flex items-center gap-1 shrink-0"
          title="Dừng tiến trình ngay lập tức"
        >
          <OctagonX className="w-3.5 h-3.5" /> Dừng
        </button>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-4 border-b border-hub-border bg-hub-bg/60 text-[11px] shrink-0">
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
            className={`py-2 flex items-center justify-center gap-1 border-b-2 transition ${
              tab === item.id
                ? 'border-blue-500 text-blue-300 bg-hub-card/40'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3">
        {tab === 'stream' && (
          <div className="flex flex-col h-full space-y-2">
            <div className="flex-1 rounded-xl bg-black/70 border border-hub-border p-2.5 font-mono text-[11px] overflow-y-auto space-y-1">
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
          <div className="space-y-2">
            <div className="flex justify-between items-center">
              <span className="text-xs text-slate-400">Worktree Diff</span>
              <button
                type="button"
                onClick={() => void onRefreshDiff(task.id)}
                className="text-xs text-blue-400 hover:text-blue-300 flex items-center gap-1"
              >
                <RefreshCw className="w-3 h-3" /> Làm mới
              </button>
            </div>
            <pre className="rounded-xl bg-black/70 border border-hub-border p-3 font-mono text-[11px] overflow-x-auto whitespace-pre-wrap">
              {task.diffText ? (
                task.diffText.split('\n').map((line, idx) => (
                  <div
                    key={idx}
                    className={
                      line.startsWith('+') && !line.startsWith('+++')
                        ? 'text-emerald-400'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'text-rose-400'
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
            </pre>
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
