import React from 'react';
import { Brain, Clock, FilePenLine, Terminal } from 'lucide-react';
import { QuotaSnapshot, TaskRecord } from '@agenthub/shared';
import {
  deriveTaskTelemetry,
  formatContextDisplay,
  formatDurationCompact,
  isTaskActiveStatus,
  useLiveClock,
} from '../utils/agent-activity';
import { AgentAvatar } from './AgentAvatar';

interface LiveAgentStripProps {
  tasks: TaskRecord[];
  snapshots?: Record<string, QuotaSnapshot>;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}

const MOOD_PILL_STYLE: Record<string, string> = {
  thinking: 'text-violet-300 bg-violet-500/15 border-violet-500/35',
  working: 'text-sky-300 bg-sky-500/15 border-sky-500/35',
  writing: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/35',
  responding: 'text-blue-300 bg-blue-500/15 border-blue-500/35',
  waiting: 'text-amber-300 bg-amber-500/15 border-amber-500/35',
  done: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30',
  error: 'text-rose-300 bg-rose-500/15 border-rose-500/35',
  idle: 'text-slate-300 bg-slate-500/15 border-slate-500/30',
};

export const LiveAgentStrip: React.FC<LiveAgentStripProps> = ({
  tasks,
  snapshots,
  selectedTaskId,
  onSelectTask,
}) => {
  const activeTasks = tasks.filter((t) => isTaskActiveStatus(t.status));
  const nowMs = useLiveClock(activeTasks.length > 0);

  // Show all currently active agents; if none are active, show up to 2 most recent finished tasks within 15 min
  const recentCutoff = nowMs - 15 * 60 * 1000;
  const visibleTasks =
    activeTasks.length > 0
      ? activeTasks.slice(0, 6)
      : tasks
          .filter((t) => {
            const ts = Date.parse(t.completedAt ?? t.updatedAt ?? t.createdAt);
            return Number.isFinite(ts) && ts >= recentCutoff;
          })
          .slice(0, 2);

  if (visibleTasks.length === 0) return null;

  return (
    <div className="px-3 py-1.5 border-b border-hub-border bg-hub-panel/95 flex items-center gap-2 overflow-x-auto shrink-0">
      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 shrink-0 hidden sm:inline">
        {activeTasks.length > 0 ? `Đang chạy (${activeTasks.length})` : 'Vừa xong'}
      </span>
      <div className="flex items-center gap-2 min-w-0">
        {visibleTasks.map((task) => {
          const tel = deriveTaskTelemetry(task, nowMs, snapshots);
          const ctxInfo = formatContextDisplay(tel.contextUsage);
          const isLead = task.id.startsWith('lead_chat_');
          const selected = task.id === selectedTaskId;
          const moodCls = MOOD_PILL_STYLE[tel.mood] ?? MOOD_PILL_STYLE.idle;

          return (
            <button
              key={task.id}
              type="button"
              onClick={() => onSelectTask(task.id)}
              className={`group flex items-center gap-2 px-2.5 py-1 rounded-xl border transition shrink-0 max-w-[260px] ${
                selected
                  ? 'bg-hub-card border-blue-500/60 shadow-sm shadow-blue-500/10'
                  : 'bg-hub-bg/75 border-hub-border hover:border-blue-500/40 hover:bg-hub-card/70'
              }`}
              title={`${task.title} — ${tel.detail || tel.label}`}
            >
              <AgentAvatar
                agentId={task.executorAgentId}
                mood={tel.mood}
                size="sm"
                role={isLead ? 'lead' : 'exec'}
              />
              <div className="min-w-0 text-left">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-100 truncate max-w-[92px]">
                    {task.executorAgentId}
                  </span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full border text-[9px] font-semibold shrink-0 ${moodCls}`}
                  >
                    {tel.label}
                  </span>
                  <span className="inline-flex items-center gap-0.5 text-[10px] font-mono text-slate-400 shrink-0">
                    <Clock className="w-2.5 h-2.5" />
                    {formatDurationCompact(tel.elapsedMs, tel.isActive)}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[10px] text-slate-400 truncate max-w-[190px]">
                  <span className="truncate">{tel.detail || task.title}</span>
                  {tel.commandCount > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-sky-300/90 shrink-0">
                      <Terminal className="w-2.5 h-2.5" />
                      {tel.commandCount}
                    </span>
                  )}
                  {tel.fileEditCount > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-emerald-300/90 shrink-0">
                      <FilePenLine className="w-2.5 h-2.5" />
                      {tel.fileEditCount}
                    </span>
                  )}
                  {ctxInfo && (
                    <span
                      className={`inline-flex items-center gap-0.5 font-mono shrink-0 ${ctxInfo.toneClass}`}
                      title={`Ngữ cảnh: ${ctxInfo.full}`}
                    >
                      <Brain className="w-2.5 h-2.5" />
                      {ctxInfo.short}
                    </span>
                  )}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};
