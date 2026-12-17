import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  CalendarClock,
  CheckCircle2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  AnalyticsSummary,
  HubSettings,
  ScheduledJob,
  ScheduleTriggerKind,
} from '@agenthub/shared';
import { apiRequest } from '../api/client';
import { formatTokensCompact } from '../utils/agent-activity';

interface InsightsViewProps {
  settings: HubSettings;
}

export const InsightsView: React.FC<InsightsViewProps> = ({ settings }) => {
  const [days, setDays] = useState(7);
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create schedule form
  const [jobName, setJobName] = useState('');
  const [jobPrompt, setJobPrompt] = useState('');
  const [jobRepoId, setJobRepoId] = useState(settings.activeRepoId ?? '');
  const [triggerKind, setTriggerKind] = useState<ScheduleTriggerKind>('interval');
  const [everyMinutes, setEveryMinutes] = useState(60);
  const [runAtLocal, setRunAtLocal] = useState(() => {
    const d = new Date(Date.now() + 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  });
  const [creating, setCreating] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [anRes, schRes] = await Promise.all([
        apiRequest<{ summary: AnalyticsSummary }>(`/api/analytics?days=${days}`),
        apiRequest<{ jobs: ScheduledJob[] }>('/api/schedules'),
      ]);
      setSummary(anRes.summary);
      setJobs(schRes.jobs);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Không thể tải dữ liệu thống kê & lịch chạy.');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!jobPrompt.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      await apiRequest('/api/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name: jobName.trim() || jobPrompt.trim().slice(0, 48),
          prompt: jobPrompt.trim(),
          repoId: jobRepoId || settings.activeRepoId || null,
          triggerKind,
          everyMinutes: triggerKind === 'interval' ? everyMinutes : null,
          runAt: triggerKind === 'once' ? new Date(runAtLocal).toISOString() : null,
        }),
      });
      setJobName('');
      setJobPrompt('');
      await loadAll();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Tạo lịch thất bại.');
    } finally {
      setCreating(false);
    }
  };

  const handleToggleJob = async (id: string) => {
    await apiRequest(`/api/schedules/${id}/toggle`, { method: 'POST' });
    await loadAll();
  };

  const handleDeleteJob = async (id: string) => {
    await apiRequest(`/api/schedules/${id}`, { method: 'DELETE' });
    await loadAll();
  };

  const maxDayTotal = summary
    ? Math.max(1, ...summary.byDay.map((d) => d.completed + d.failed + d.other))
    : 1;

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold text-slate-100 flex items-center gap-2">
            <BarChart3 className="w-5 h-5 text-blue-400" />
            Thống kê & Lịch chạy tự động
          </h1>
          <p className="text-xs text-slate-400">
            Theo dõi năng suất từng tài khoản, tỷ lệ pass Critic và đặt lịch chạy task tự động (kể cả đợi hồi Quota).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="rounded-lg bg-hub-panel border border-hub-border px-2.5 py-1.5 text-xs text-slate-100"
          >
            <option value={1}>Hôm nay (24h)</option>
            <option value={7}>7 ngày qua</option>
            <option value={30}>30 ngày qua</option>
          </select>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-2.5 py-1.5 rounded-lg bg-hub-panel border border-hub-border hover:border-blue-500/50 text-xs text-slate-200 flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-500/15 border border-rose-500/40 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Analytics KPIs */}
      {summary && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-2xl bg-hub-panel border border-hub-border p-3.5">
              <div className="text-[11px] text-slate-400">Hôm nay</div>
              <div className="text-xl font-bold text-emerald-300 mt-0.5">
                {summary.todayCompleted}{' '}
                <span className="text-xs font-normal text-slate-400">xong</span>
              </div>
              <div className="text-[10px] text-rose-300 mt-0.5">{summary.todayFailed} thất bại</div>
            </div>
            <div className="rounded-2xl bg-hub-panel border border-hub-border p-3.5">
              <div className="text-[11px] text-slate-400">{summary.days} ngày qua</div>
              <div className="text-xl font-bold text-blue-300 mt-0.5">
                {summary.periodTotal}{' '}
                <span className="text-xs font-normal text-slate-400">task</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                {summary.periodCompleted} xong • {summary.periodFailed} lỗi • {summary.periodKilled} dừng
              </div>
            </div>
            <div className="rounded-2xl bg-hub-panel border border-hub-border p-3.5">
              <div className="text-[11px] text-slate-400">Tỷ lệ Critic duyệt lần đầu</div>
              <div className="text-xl font-bold text-purple-300 mt-0.5">
                {summary.criticFirstPassRatePct !== null ? `${summary.criticFirstPassRatePct}%` : '—'}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                {summary.criticTotalReviewed} lượt đã review
              </div>
            </div>
            <div className="rounded-2xl bg-hub-panel border border-hub-border p-3.5">
              <div className="text-[11px] text-slate-400">Agent hoạt động nhiều nhất</div>
              <div className="text-base font-bold text-slate-100 mt-1 truncate">
                {summary.byAgent[0]?.agentId ?? '—'}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                {summary.byAgent[0] ? `${summary.byAgent[0].total} task` : 'Chưa có dữ liệu'}
              </div>
            </div>
          </div>

          {/* Daily Stacked Bar Chart */}
          <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Số task theo ngày ({summary.days} ngày gần nhất)
            </h2>
            <div className="flex items-end gap-2 h-32 pt-2">
              {summary.byDay.map((d) => {
                const total = d.completed + d.failed + d.other;
                const hPct = Math.round((total / maxDayTotal) * 100);
                const okPct = total > 0 ? Math.round((d.completed / total) * 100) : 0;
                const failPct = total > 0 ? Math.round((d.failed / total) * 100) : 0;
                return (
                  <div
                    key={d.date}
                    className="flex-1 flex flex-col items-center gap-1 h-full justify-end min-w-0"
                    title={`${d.date}: ${d.completed} xong, ${d.failed} lỗi, ${d.other} khác`}
                  >
                    <span className="text-[10px] font-mono text-slate-400">{total || ''}</span>
                    <div className="w-full max-w-[36px] bg-hub-bg rounded-t-md overflow-hidden flex flex-col justify-end h-20">
                      {total > 0 && (
                        <div className="w-full flex flex-col justify-end" style={{ height: `${Math.max(10, hPct)}%` }}>
                          {failPct > 0 && (
                            <div className="bg-rose-500/80 w-full" style={{ height: `${failPct}%` }} />
                          )}
                          {okPct > 0 && (
                            <div className="bg-emerald-500/85 w-full" style={{ height: `${okPct}%` }} />
                          )}
                          {100 - okPct - failPct > 0 && (
                            <div
                              className="bg-slate-500/70 w-full"
                              style={{ height: `${100 - okPct - failPct}%` }}
                            />
                          )}
                        </div>
                      )}
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 truncate">
                      {d.date.slice(5)}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Per-agent Breakdown */}
          {summary.byAgent.length > 0 && (
            <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Hiệu suất theo từng Agent
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-hub-border text-left text-[11px] text-slate-400">
                      <th className="py-1.5 pr-3">Agent</th>
                      <th className="py-1.5 px-2">Tổng</th>
                      <th className="py-1.5 px-2">Xong / Lỗi</th>
                      <th className="py-1.5 px-2">TB thời gian</th>
                      <th className="py-1.5 pl-2">Token (in/out)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.byAgent.map((a) => (
                      <tr key={a.agentId} className="border-b border-hub-border/50 last:border-0">
                        <td className="py-1.5 pr-3 font-mono font-semibold text-slate-200">{a.agentId}</td>
                        <td className="py-1.5 px-2 text-slate-300">{a.total}</td>
                        <td className="py-1.5 px-2">
                          <span className="text-emerald-300">{a.completed}</span> /{' '}
                          <span className="text-rose-300">{a.failed}</span>
                        </td>
                        <td className="py-1.5 px-2 font-mono text-slate-300">{a.avgDurationSec}s</td>
                        <td className="py-1.5 pl-2 font-mono text-slate-400">
                          {formatTokensCompact(a.totalInputTokens)} / {formatTokensCompact(a.totalOutputTokens)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      {/* Task Scheduler / Cron */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-1.5">
            <CalendarClock className="w-4 h-4 text-emerald-400" />
            Hẹn giờ & Lịch chạy tự động ({jobs.length})
          </h2>
        </div>

        <form onSubmit={handleCreateJob} className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs bg-hub-bg/60 border border-hub-border rounded-xl p-3">
          <input
            value={jobName}
            onChange={(e) => setJobName(e.target.value)}
            placeholder="Tên lịch (vd: Chạy test XCity mỗi đêm)"
            className="rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
          <select
            value={jobRepoId}
            onChange={(e) => setJobRepoId(e.target.value)}
            className="rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
          >
            <option value="">Dự án đang chọn ({settings.activeRepoId ?? 'mặc định'})</option>
            {settings.repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <textarea
            value={jobPrompt}
            onChange={(e) => setJobPrompt(e.target.value)}
            placeholder="Mô tả tác vụ cần giao tự động khi tới giờ..."
            rows={2}
            required
            className="sm:col-span-2 rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
          <select
            value={triggerKind}
            onChange={(e) => setTriggerKind(e.target.value as ScheduleTriggerKind)}
            className="rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
          >
            <option value="interval">Lặp định kỳ mỗi N phút</option>
            <option value="once">Chạy 1 lần vào giờ chỉ định</option>
            <option value="quota_reset">Chạy ngay khi hồi Quota Codex</option>
          </select>

          {triggerKind === 'interval' && (
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={5}
                max={10080}
                value={everyMinutes}
                onChange={(e) => setEveryMinutes(Number(e.target.value))}
                className="w-24 rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
              />
              <span className="text-slate-400">phút / lần (1440 = mỗi ngày)</span>
            </div>
          )}
          {triggerKind === 'once' && (
            <input
              type="datetime-local"
              value={runAtLocal}
              onChange={(e) => setRunAtLocal(e.target.value)}
              className="rounded-lg bg-hub-card border border-hub-border px-2.5 py-1.5 text-slate-100"
            />
          )}
          {triggerKind === 'quota_reset' && (
            <div className="text-[11px] text-emerald-300 flex items-center">
              Tự kích hoạt ngay sau mốc reset sớm nhất của Codex Pool.
            </div>
          )}

          <div className="sm:col-span-2 flex justify-end">
            <button
              type="submit"
              disabled={creating || !jobPrompt.trim()}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> {creating ? 'Đang tạo...' : 'Thêm lịch chạy'}
            </button>
          </div>
        </form>

        <div className="space-y-2">
          {jobs.length === 0 ? (
            <p className="text-xs text-slate-500">Chưa có lịch chạy tự động nào.</p>
          ) : (
            jobs.map((j) => (
              <div
                key={j.id}
                className="rounded-xl bg-hub-bg/70 border border-hub-border p-3 flex flex-wrap items-start justify-between gap-2 text-xs"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    {j.enabled ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    )}
                    <span className="font-semibold text-slate-100">{j.name}</span>
                    <span className="px-1.5 py-0.5 rounded bg-hub-card border border-hub-border text-[10px] text-blue-300">
                      {j.triggerKind === 'interval'
                        ? `Mỗi ${j.everyMinutes}p`
                        : j.triggerKind === 'quota_reset'
                          ? 'Khi hồi Quota'
                          : '1 lần'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-300 line-clamp-2">{j.prompt}</div>
                  <div className="text-[10px] text-slate-500">
                    {j.nextRunAt
                      ? `Lần kế: ${new Date(j.nextRunAt).toLocaleString('vi-VN')}`
                      : 'Chưa hẹn kế tiếp'}
                    {j.lastResult ? ` • Gần nhất: ${j.lastResult}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleToggleJob(j.id)}
                    className="px-2 py-1 rounded-lg bg-hub-card border border-hub-border hover:border-blue-500/40 text-slate-200 flex items-center gap-1"
                  >
                    {j.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                    {j.enabled ? 'Tạm dừng' : 'Bật lại'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteJob(j.id)}
                    className="p-1.5 rounded-lg bg-rose-600/15 border border-rose-500/30 text-rose-300 hover:bg-rose-600/30"
                    title="Xóa lịch"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
