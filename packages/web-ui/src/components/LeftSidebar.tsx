import React, { useState } from 'react';
import {
  FolderGit2,
  Plus,
  RefreshCw,
  Layers,
  Activity,
  Clock,
  CheckCircle2,
  AlertTriangle,
  XCircle,
} from 'lucide-react';
import {
  AgentProfile,
  HubSettings,
  PoolStrategy,
  QuotaSnapshot,
  TaskRecord,
} from '@agenthub/shared';

interface LeftSidebarProps {
  settings: HubSettings;
  profiles: AgentProfile[];
  snapshots: Record<string, QuotaSnapshot>;
  tasks: TaskRecord[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  onRefreshQuota: () => Promise<void>;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
}

function statusBadge(status: TaskRecord['status']) {
  switch (status) {
    case 'running':
    case 'fixing':
    case 'reviewing':
      return { text: 'Đang chạy', cls: 'bg-blue-500/20 text-blue-300 border-blue-500/30' };
    case 'pending_approval':
      return { text: 'Chờ duyệt', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/30' };
    case 'completed':
      return { text: 'Hoàn tất', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' };
    case 'killed':
      return { text: 'Đã ngắt', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/30' };
    case 'rejected':
      return { text: 'Từ chối', cls: 'bg-slate-600/30 text-slate-300 border-slate-500/30' };
    default:
      return { text: status, cls: 'bg-rose-500/20 text-rose-300 border-rose-500/30' };
  }
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  settings,
  profiles,
  snapshots,
  tasks,
  selectedTaskId,
  onSelectTask,
  onRefreshQuota,
  onUpdateSettings,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const [addingRepo, setAddingRepo] = useState(false);
  const [repoName, setRepoName] = useState('');
  const [repoPath, setRepoPath] = useState('');

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshQuota();
    } finally {
      setRefreshing(false);
    }
  };

  const handleAddRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoPath.trim()) return;
    const id = `repo_${Date.now()}`;
    const name = repoName.trim() || repoPath.trim().split(/[\\/]/).pop() || 'Repository';
    const nextRepos = [
      ...settings.repos,
      { id, name, path: repoPath.trim(), defaultBranch: 'main' },
    ];
    await onUpdateSettings({ repos: nextRepos, activeRepoId: id });
    setRepoName('');
    setRepoPath('');
    setAddingRepo(false);
  };

  const codexProfiles = profiles.filter((p) => p.poolGroup === 'codex-pool');
  const otherProfiles = profiles.filter((p) => p.poolGroup !== 'codex-pool');

  const renderQuotaBar = (profile: AgentProfile) => {
    const snap = snapshots[profile.id];
    const used = snap?.primaryUsedPct ?? 0;
    const inCooldown = Boolean(
      profile.cooldownUntil && Date.parse(profile.cooldownUntil) > Date.now(),
    );
    const barColor = inCooldown
      ? 'bg-rose-500'
      : used >= settings.codexPool.quotaThresholdPct
        ? 'bg-rose-500'
        : used >= 70
          ? 'bg-amber-400'
          : 'bg-emerald-400';

    return (
      <div
        key={profile.id}
        className="rounded-lg bg-hub-card/70 border border-hub-border/70 p-2.5 space-y-1.5"
      >
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                !profile.enabled
                  ? 'bg-slate-600'
                  : inCooldown
                    ? 'bg-rose-500'
                    : 'bg-emerald-400'
              }`}
            />
            <span className="font-medium text-slate-200 truncate">{profile.name}</span>
          </div>
          <span className="text-[11px] font-mono text-slate-300">
            {inCooldown ? 'Cooldown' : `${used.toFixed(0)}%`}
          </span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${barColor}`}
            style={{ width: `${Math.min(100, Math.max(2, used))}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span>{snap ? `Còn ${(100 - used).toFixed(0)}%` : 'Chưa probe'}</span>
          {snap?.resetsAt && (
            <span className="flex items-center gap-0.5">
              <Clock className="w-2.5 h-2.5" />
              {new Date(snap.resetsAt).toLocaleTimeString('vi-VN', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside className="flex flex-col h-full bg-hub-panel border-r border-hub-border overflow-y-auto p-3 space-y-4">
      {/* Repositories */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <FolderGit2 className="w-3.5 h-3.5 text-blue-400" />
            Kho mã nguồn (Repos)
          </h2>
          <button
            type="button"
            onClick={() => setAddingRepo((v) => !v)}
            className="text-xs text-blue-400 hover:text-blue-300 flex items-center gap-0.5"
          >
            <Plus className="w-3.5 h-3.5" /> Thêm
          </button>
        </div>

        {addingRepo && (
          <form
            onSubmit={handleAddRepo}
            className="p-2.5 rounded-lg bg-hub-card border border-hub-border space-y-2"
          >
            <input
              value={repoName}
              onChange={(e) => setRepoName(e.target.value)}
              placeholder="Tên dự án (VD: XCity)"
              className="w-full rounded bg-hub-bg border border-hub-border px-2 py-1 text-xs text-slate-100"
            />
            <input
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="Đường dẫn tuyệt đối (VD: D:\\Projects\\App)"
              className="w-full rounded bg-hub-bg border border-hub-border px-2 py-1 text-xs text-slate-100"
              required
            />
            <button
              type="submit"
              className="w-full rounded bg-blue-600 hover:bg-blue-500 py-1 text-xs font-medium text-white"
            >
              Lưu Repo
            </button>
          </form>
        )}

        <div className="space-y-1">
          {settings.repos.length === 0 ? (
            <p className="text-xs text-slate-500 italic px-1">
              Chưa thêm repo nào (mặc định thư mục daemon).
            </p>
          ) : (
            settings.repos.map((r) => {
              const active = settings.activeRepoId === r.id;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => void onUpdateSettings({ activeRepoId: r.id })}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs border transition ${
                    active
                      ? 'bg-blue-600/20 border-blue-500/40 text-blue-200'
                      : 'bg-hub-card/40 border-transparent text-slate-300 hover:bg-hub-card'
                  }`}
                >
                  <div className="font-medium truncate">{r.name}</div>
                  <div className="text-[10px] text-slate-400 truncate">{r.path}</div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* Real-time Quota & Codex Pool */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-emerald-400" />
            Codex Pool & Quota
          </h2>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="text-xs text-slate-300 hover:text-white flex items-center gap-1"
            title="Probe lại toàn bộ Quota"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <select
          value={settings.codexPool.strategy}
          onChange={(e) =>
            void onUpdateSettings({
              codexPool: {
                ...settings.codexPool,
                strategy: e.target.value as PoolStrategy,
              },
            })
          }
          className="w-full rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-xs text-slate-200"
        >
          <option value="highest_remaining">Chiến lược: Còn nhiều quota nhất</option>
          <option value="soonest_reset">Chiến lược: Reset sớm nhất</option>
          <option value="round_robin">Chiến lược: Xoay vòng (Round-robin)</option>
        </select>

        <div className="space-y-1.5">{codexProfiles.map(renderQuotaBar)}</div>
        <div className="pt-1 space-y-1.5">{otherProfiles.map(renderQuotaBar)}</div>
      </section>

      {/* Active & Recent Tasks */}
      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <Activity className="w-3.5 h-3.5 text-amber-400" />
          Tác vụ ({tasks.length})
        </h2>

        <div className="space-y-1.5">
          {tasks.length === 0 ? (
            <p className="text-xs text-slate-500 italic px-1">Chưa có tác vụ nào được giao.</p>
          ) : (
            tasks.map((t) => {
              const badge = statusBadge(t.status);
              const selected = t.id === selectedTaskId;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelectTask(t.id)}
                  className={`w-full text-left p-2.5 rounded-lg border transition space-y-1 ${
                    selected
                      ? 'bg-hub-card border-blue-500/60'
                      : 'bg-hub-card/40 border-hub-border/60 hover:bg-hub-card'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-100 truncate">{t.title}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${badge.cls}`}
                    >
                      {badge.text}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <span>Exec: {t.executorAgentId}</span>
                    <span className="flex items-center gap-1">
                      {t.status === 'completed' && <CheckCircle2 className="w-3 h-3 text-emerald-400" />}
                      {t.status === 'pending_approval' && <AlertTriangle className="w-3 h-3 text-amber-400" />}
                      {t.status === 'failed' && <XCircle className="w-3 h-3 text-rose-400" />}
                      Vòng {t.handoffLoop}/{t.maxHandoffLoops}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>
    </aside>
  );
};
