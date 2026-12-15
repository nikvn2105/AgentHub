import React, { useState } from 'react';
import {
  Send,
  ShieldCheck,
  ShieldAlert,
  Zap,
  Check,
  X,
  Play,
  Bot,
  User,
} from 'lucide-react';
import {
  AgentProfile,
  ApprovalRequest,
  AutonomyMode,
  ChatMessage,
  HubSettings,
  TaskRecord,
} from '@agenthub/shared';

interface CenterChatProps {
  settings: HubSettings;
  profiles: AgentProfile[];
  messages: ChatMessage[];
  approvals: ApprovalRequest[];
  tasks: TaskRecord[];
  onSendChat: (content: string) => Promise<void>;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
  onResolveApproval: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  onSelectTask: (taskId: string) => void;
}

const AUTONOMY_MODES: Array<{
  id: AutonomyMode;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    id: 'advisory',
    label: 'Chỉ Tư vấn',
    desc: 'Chỉ đọc, chặn giao task',
    icon: <ShieldAlert className="w-3.5 h-3.5" />,
  },
  {
    id: 'supervised',
    label: 'Hỏi trước khi giao',
    desc: 'Tạo thẻ duyệt trước khi chạy',
    icon: <ShieldCheck className="w-3.5 h-3.5" />,
  },
  {
    id: 'autonomous',
    label: 'Tự lái có rào chắn',
    desc: 'Executor → Critic → Sửa',
    icon: <Zap className="w-3.5 h-3.5" />,
  },
];

export const CenterChat: React.FC<CenterChatProps> = ({
  settings,
  profiles,
  messages,
  approvals,
  tasks,
  onSendChat,
  onUpdateSettings,
  onResolveApproval,
  onSelectTask,
}) => {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || sending) return;
    setSending(true);
    try {
      await onSendChat(input.trim());
      setInput('');
    } finally {
      setSending(false);
    }
  };

  return (
    <main className="flex flex-col h-full bg-hub-bg overflow-hidden">
      {/* Top Role & Autonomy Controls */}
      <div className="border-b border-hub-border bg-hub-panel/90 px-4 py-2.5 space-y-2.5 shrink-0">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-slate-400">
              Lead Agent (Tư vấn + Điều phối)
            </span>
            <select
              value={settings.leadAgentId}
              onChange={(e) => void onUpdateSettings({ leadAgentId: e.target.value })}
              className="rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-slate-400">
              Executor (Thực thi)
            </span>
            <select
              value={settings.executorTarget}
              onChange={(e) => void onUpdateSettings({ executorTarget: e.target.value })}
              className="rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
            >
              <option value="codex-pool">Codex Pool (Tự xoay 5 tài khoản)</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-slate-400">
              Critic (Kiểm duyệt)
            </span>
            <select
              value={settings.criticAgentId}
              onChange={(e) => void onUpdateSettings({ criticAgentId: e.target.value })}
              className="rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* 3-Mode Autonomy Switch */}
        <div className="grid grid-cols-3 gap-1.5 bg-hub-bg p-1 rounded-xl border border-hub-border">
          {AUTONOMY_MODES.map((m) => {
            const active = settings.autonomyMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => void onUpdateSettings({ autonomyMode: m.id })}
                className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium transition ${
                  active
                    ? m.id === 'advisory'
                      ? 'bg-slate-700 text-white'
                      : m.id === 'supervised'
                        ? 'bg-blue-600 text-white'
                        : 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={m.desc}
              >
                {m.icon}
                <span className="truncate">{m.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Pending Approval Banner / Cards */}
      {pendingApprovals.length > 0 && (
        <div className="px-4 py-2.5 bg-amber-500/10 border-b border-amber-500/30 space-y-2 shrink-0">
          {pendingApprovals.map((apr) => (
            <div
              key={apr.id}
              className="rounded-xl bg-hub-card border border-amber-500/40 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="space-y-0.5 min-w-0">
                <div className="text-xs font-semibold text-amber-300">{apr.title}</div>
                <div className="text-xs text-slate-300">{apr.summary}</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void onResolveApproval(apr.id, 'approved')}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" /> Duyệt & Chạy
                </button>
                <button
                  type="button"
                  onClick={() => void onResolveApproval(apr.id, 'rejected')}
                  className="px-3 py-1.5 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 text-xs font-medium flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" /> Từ chối
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Chat Stream */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 && (
          <div className="rounded-2xl border border-dashed border-hub-border bg-hub-panel/40 p-6 text-center space-y-2 max-w-lg mx-auto mt-8">
            <Bot className="w-8 h-8 text-blue-400 mx-auto" />
            <h3 className="text-sm font-semibold text-slate-100">
              Trung tâm Tư vấn & Điều phối Lead Agent
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Trao đổi kiến trúc trực tiếp với Lead Agent, hoặc gõ{' '}
              <code className="px-1.5 py-0.5 rounded bg-hub-card text-blue-300">
                /dispatch &lt;mô tả công việc&gt;
              </code>{' '}
              để giao task vào Git Worktree cô lập.
            </p>
          </div>
        )}

        {messages.map((msg) => {
          const isUser = msg.role === 'user';
          const linkedTask = msg.taskId ? tasks.find((t) => t.id === msg.taskId) : null;
          return (
            <div
              key={msg.id}
              className={`flex gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
            >
              {!isUser && (
                <div className="w-7 h-7 rounded-lg bg-blue-600/20 border border-blue-500/30 flex items-center justify-center shrink-0 mt-0.5">
                  <Bot className="w-4 h-4 text-blue-400" />
                </div>
              )}
              <div
                className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm space-y-2 ${
                  isUser
                    ? 'bg-blue-600 text-white'
                    : 'bg-hub-card border border-hub-border text-slate-100'
                }`}
              >
                <div className="whitespace-pre-wrap text-xs sm:text-sm leading-relaxed">
                  {msg.content}
                </div>

                {/* Inline Live Sub-task Card */}
                {linkedTask && (
                  <button
                    type="button"
                    onClick={() => onSelectTask(linkedTask.id)}
                    className="w-full text-left rounded-xl bg-hub-bg/80 border border-hub-border hover:border-blue-500/50 p-2.5 flex items-center justify-between gap-2 transition"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-blue-300 truncate">
                        Task: {linkedTask.title}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Executor: {linkedTask.executorAgentId} • Trạng thái: {linkedTask.status}
                      </div>
                    </div>
                    <Play className="w-4 h-4 text-blue-400 shrink-0" />
                  </button>
                )}
              </div>
              {isUser && (
                <div className="w-7 h-7 rounded-lg bg-slate-700 flex items-center justify-center shrink-0 mt-0.5">
                  <User className="w-4 h-4 text-slate-200" />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Composer */}
      <form
        onSubmit={handleSubmit}
        className="p-3 border-t border-hub-border bg-hub-panel/90 flex items-center gap-2 shrink-0"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Nhắn với Lead Agent hoặc gõ /dispatch <yêu cầu>..."
          className="flex-1 rounded-xl bg-hub-bg border border-hub-border px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
        />
        <button
          type="submit"
          disabled={sending || !input.trim()}
          className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-sm font-medium flex items-center gap-1.5"
        >
          <Send className="w-4 h-4" />
          <span className="hidden sm:inline">Gửi</span>
        </button>
      </form>
    </main>
  );
};
