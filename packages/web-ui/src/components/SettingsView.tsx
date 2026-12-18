import React, { useEffect, useState } from 'react';
import { Activity, FlaskConical, Plus, RotateCcw, Save, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  AgentProfile,
  AgentProvider,
  AuditLogEntry,
  HubSettings,
  QuotaSnapshot,
  WorktreeCleanupResult,
} from '@agenthub/shared';
import { apiRequest } from '../api/client';

interface DiagnosticsInfo {
  pid: number;
  port: number;
  nodeVersion: string;
  platform: string;
  arch: string;
  uptimeSeconds: number;
  dataDir: string;
  worktreesDir: string;
  mcpEndpoint: string;
  wsSeq: number;
  wsClients: number;
  clis: Record<string, { installed: boolean; version: string | null; path: string | null }>;
}

interface SettingsViewProps {
  settings: HubSettings;
  canManageWorktrees: boolean;
  profiles: AgentProfile[];
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
  onProfilesChanged: () => Promise<void>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  canManageWorktrees,
  profiles,
  onUpdateSettings,
  onProfilesChanged,
}) => {
  const [probeResults, setProbeResults] = useState<Record<string, string>>({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newProvider, setNewProvider] = useState<AgentProvider>('custom');
  const [newCli, setNewCli] = useState('');
  const [newProbe, setNewProbe] = useState('');
  const [diagnostics, setDiagnostics] = useState<DiagnosticsInfo | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [cleaningWorktrees, setCleaningWorktrees] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState('');

  useEffect(() => {
    void apiRequest<DiagnosticsInfo>('/api/diagnostics')
      .then((d) => setDiagnostics(d))
      .catch(() => {});
    void apiRequest<{ entries: AuditLogEntry[] }>('/api/audit-log?limit=50')
      .then((r) => setAuditEntries(r.entries ?? []))
      .catch(() => {});
  }, []);

  const handleTestProbe = async (profileId: string) => {
    setTestingId(profileId);
    try {
      const res = await apiRequest<{ snapshot: QuotaSnapshot }>(
        `/api/profiles/${profileId}/test-probe`,
        { method: 'POST' },
      );
      setProbeResults((prev) => ({
        ...prev,
        [profileId]: `Status: ${res.snapshot.status} | Used: ${res.snapshot.primaryUsedPct != null ? `${res.snapshot.primaryUsedPct}%` : 'unknown'} | Source: ${res.snapshot.source}`,
      }));
    } catch (err: unknown) {
      setProbeResults((prev) => ({
        ...prev,
        [profileId]: `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
      }));
    } finally {
      setTestingId(null);
    }
  };

  const handleCleanupWorktrees = async () => {
    setCleaningWorktrees(true);
    setCleanupMessage('');
    try {
      const result = await apiRequest<WorktreeCleanupResult>('/api/maintenance/cleanup-worktrees', { method: 'POST' });
      const formatGb = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
      setCleanupMessage(
        `Đã dọn ${result.removedWorktrees} worktree, xóa ${result.deletedBranches} nhánh và giữ ${result.keptBranches} nhánh. ` +
        `Dung lượng trống trước và sau khi dọn là ${formatGb.format(result.freeGbBefore)} và ${formatGb.format(result.freeGbAfter)} GB.`,
      );
    } catch (err) {
      setCleanupMessage(err instanceof Error ? err.message : 'Không thể dọn worktree.');
    } finally {
      setCleaningWorktrees(false);
    }
  };

  const handleToggleProfile = async (p: AgentProfile) => {
    await apiRequest(`/api/profiles/${p.id}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled: !p.enabled }),
    });
    await onProfilesChanged();
  };

  const handleSaveProfileField = async (p: AgentProfile, patch: Partial<AgentProfile>) => {
    await apiRequest(`/api/profiles/${p.id}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    await onProfilesChanged();
  };

  const handleClearCooldown = async (id: string) => {
    await apiRequest(`/api/profiles/${id}/clear-cooldown`, { method: 'POST' });
    await onProfilesChanged();
  };

  const handleAddProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newId.trim() || !newName.trim() || !newCli.trim()) return;
    await apiRequest('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({
        id: newId.trim(),
        name: newName.trim(),
        provider: newProvider,
        cliCommand: newCli.trim(),
        quotaProbeCommand: newProbe.trim() || undefined,
        poolGroup: newProvider === 'codex' ? 'codex-pool' : null,
      }),
    });
    setNewId('');
    setNewName('');
    setNewCli('');
    setNewProbe('');
    await onProfilesChanged();
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-lg font-bold text-slate-100">Cài đặt Agent, Codex Pool & Quota</h1>
        <p className="text-xs text-slate-400">
          Quản lý 5 tài khoản Codex cô lập CODEX_HOME, AGY, Claude và thử nghiệm trực tiếp lệnh probe quota.
        </p>
      </div>

      <div
        className={`rounded-xl border px-3 py-2 flex items-center justify-between gap-2 text-xs ${
          settings.agentAdminMode
            ? 'bg-rose-600/15 border-rose-500/60 text-rose-100'
            : 'bg-hub-bg border-hub-border text-slate-300'
        }`}
      >
        <div className="min-w-0">
          <div className="font-semibold flex items-center gap-1.5">
            <ShieldAlert className={`w-3.5 h-3.5 ${settings.agentAdminMode ? 'text-rose-400' : 'text-slate-400'}`} />
            Chế độ Admin (Toàn quyền máy tính)
          </div>
          <div className="text-[10px] opacity-80">
            {settings.agentAdminMode
              ? 'Đang BẬT: Agent toàn quyền đọc/ghi/xóa/PowerShell/desktop trên toàn máy.'
              : 'Đang TẮT: Agent chỉ thao tác trong thư mục dự án.'}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            const next = !settings.agentAdminMode;
            if (
              next &&
              !window.confirm(
                'Bật Chế độ Admin toàn quyền máy tính? Agent sẽ được phép chạy PowerShell, sửa/xóa tệp và điều khiển toàn bộ máy tính ngoài thư mục dự án.',
              )
            ) {
              return;
            }
            void onUpdateSettings({ agentAdminMode: next });
          }}
          className={`min-h-11 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 transition focus-visible:outline-sky-400 ${
            settings.agentAdminMode
              ? 'bg-rose-600 hover:bg-rose-500 text-white'
              : 'bg-hub-card hover:bg-hub-border border border-hub-border text-slate-200'
          }`}
        >
          {settings.agentAdminMode ? 'Đang BẬT (Tắt)' : 'Bật Admin'}
        </button>
      </div>

      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3 text-xs">
        <h2 className="font-semibold text-slate-200">Dọn dẹp tự động</h2>
        <fieldset disabled={!canManageWorktrees} className="space-y-3 disabled:opacity-60">
          <label className="flex min-h-11 items-center gap-2 text-slate-200">
            <input
              type="checkbox"
              checked={settings.worktreeCleanupEnabled}
              onChange={(e) => void onUpdateSettings({ worktreeCleanupEnabled: e.currentTarget.checked })}
              className="size-4 accent-blue-500"
            />
            Dọn worktree của tác vụ đã kết thúc
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {([
              ['worktreeRetentionHours', 'Giữ worktree (giờ)'],
              ['worktreeMinFreeGb', 'Dung lượng trống tối thiểu (GB)'],
            ] as const).map(([key, label]) => (
              <label key={key} className="space-y-1">
                <span className="text-slate-400">{label}</span>
                <input
                  key={settings[key]}
                  type="number"
                  min={0}
                  step="any"
                  defaultValue={settings[key]}
                  onBlur={(e) => {
                    const input = e.currentTarget;
                    const value = input.valueAsNumber;
                    if (!Number.isFinite(value) || value < 0) input.value = String(settings[key]);
                    else if (value !== settings[key]) void onUpdateSettings({ [key]: value });
                  }}
                  className="w-full min-h-11 rounded-lg bg-hub-bg border border-hub-border px-2.5 text-base sm:text-sm text-slate-100 focus-visible:outline-sky-400"
                />
              </label>
            ))}
          </div>
          <button
            type="button"
            disabled={cleaningWorktrees}
            onClick={() => void handleCleanupWorktrees()}
            className="min-h-11 rounded-lg bg-blue-600 hover:bg-blue-500 px-3 text-white font-medium focus-visible:outline-sky-400 disabled:opacity-60"
          >
            {cleaningWorktrees ? 'Đang dọn…' : 'Dọn ngay'}
          </button>
        </fieldset>
        {!canManageWorktrees && <p className="text-slate-400">Cần quyền admin để đổi cài đặt hoặc dọn ngay.</p>}
        {cleanupMessage && <p role="status" className="text-slate-300">{cleanupMessage}</p>}
      </section>

      {/* Guardrails & Quota Engine Settings */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 grid grid-cols-1 sm:grid-cols-5 gap-3 text-xs">
        <label className="space-y-1">
          <span className="text-slate-400">Ngưỡng Cooldown Pool (%)</span>
          <input
            type="number"
            min={50}
            max={100}
            value={settings.codexPool.quotaThresholdPct}
            onChange={(e) =>
              void onUpdateSettings({
                codexPool: {
                  ...settings.codexPool,
                  quotaThresholdPct: Number(e.target.value),
                },
              })
            }
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </label>
        <label className="space-y-1">
          <span className="text-slate-400">Trần Quota Autonomous (%)</span>
          <input
            type="number"
            min={50}
            max={100}
            value={settings.quotaCeilingPct}
            onChange={(e) => void onUpdateSettings({ quotaCeilingPct: Number(e.target.value) })}
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </label>
        <label className="space-y-1">
          <span className="text-slate-400">Vòng lặp Critic tối đa</span>
          <input
            type="number"
            min={1}
            max={5}
            value={settings.maxHandoffLoops}
            onChange={(e) => void onUpdateSettings({ maxHandoffLoops: Number(e.target.value) })}
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </label>
        <label className="space-y-1" title="Số Executor chạy song song tối đa (Lead được tính riêng, không tính vào giới hạn này)">
          <span className="text-slate-400">Executor song song tối đa</span>
          <input
            type="number"
            min={1}
            max={10}
            value={settings.maxConcurrentTasks ?? 3}
            onChange={(e) => void onUpdateSettings({ maxConcurrentTasks: Number(e.target.value) })}
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </label>
        <label className="space-y-1">
          <span className="text-slate-400">Cache TTL Pre-check (giây)</span>
          <input
            type="number"
            min={5}
            max={600}
            value={settings.quotaCacheTtlSec}
            onChange={(e) => void onUpdateSettings({ quotaCacheTtlSec: Number(e.target.value) })}
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </label>
        <label className="flex items-center gap-2 sm:col-span-2 pt-2">
          <input
            type="checkbox"
            checked={Boolean(settings.codexPool.reserveBackupAccount)}
            onChange={(e) =>
              void onUpdateSettings({
                codexPool: {
                  ...settings.codexPool,
                  reserveBackupAccount: e.target.checked,
                },
              })
            }
          />
          <span className="text-slate-300">Giữ 1 tài khoản Codex dự phòng cho tác vụ khẩn cấp</span>
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:col-span-2">
          <input
            type="checkbox"
            aria-label="Bỏ qua Critic khi thay đổi nhỏ hoặc chỉ sửa tài liệu"
            checked={settings.criticSkipTrivial}
            onChange={(e) => void onUpdateSettings({ criticSkipTrivial: e.target.checked })}
          />
          <span className="text-slate-300">Bỏ qua Critic khi thay đổi nhỏ hoặc chỉ sửa tài liệu</span>
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:col-span-2">
          <input
            type="checkbox"
            aria-label="Cho phép chuyển sang Claude/AGY khi Codex Pool cạn"
            checked={settings.allowCrossProviderFallback}
            onChange={(e) => void onUpdateSettings({ allowCrossProviderFallback: e.target.checked })}
          />
          <span className="text-slate-300">Cho phép chuyển sang Claude/AGY khi Codex Pool cạn</span>
        </label>
        <label className="flex items-center gap-2 sm:col-span-2 pt-2">
          <input
            type="checkbox"
            checked={Boolean(settings.requirePinForRemoteApproval)}
            onChange={(e) =>
              void onUpdateSettings({ requirePinForRemoteApproval: e.target.checked })
            }
          />
          <span className="text-slate-300">Bắt buộc nhập Shell PIN mỗi khi duyệt từ xa (iPhone)</span>
        </label>
        <label className="flex items-center gap-2 sm:col-span-4 pt-1">
          <input
            type="checkbox"
            checked={Boolean(settings.agentAdminMode)}
            onChange={(e) => {
              const next = e.target.checked;
              if (
                next &&
                !window.confirm(
                  'Bật Chế độ Admin toàn quyền máy tính? Agent sẽ có quyền thao tác toàn máy ngoài thư mục dự án.',
                )
              ) {
                return;
              }
              void onUpdateSettings({ agentAdminMode: next });
            }}
          />
          <span className={settings.agentAdminMode ? 'text-rose-300 font-semibold' : 'text-slate-300'}>
            Chế độ Admin: cho phép Agent toàn quyền tiếp quản máy tính (đọc/ghi/xóa/PowerShell/agent-desktop toàn máy)
          </span>
        </label>
      </section>

      {/* Profiles List */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-200">
          Danh sách Hồ sơ Agent ({profiles.length})
        </h2>
        <div className="space-y-2.5">
          {profiles.map((p) => (
            <div
              key={p.id}
              className="rounded-xl bg-hub-panel border border-hub-border p-3.5 space-y-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    onChange={() => void handleToggleProfile(p)}
                    className="rounded border-hub-border"
                  />
                  <span className="font-semibold text-slate-100">{p.name}</span>
                  <span className="px-1.5 py-0.5 rounded bg-hub-card text-slate-400 font-mono text-[10px]">
                    {p.id}
                  </span>
                  {p.poolGroup && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px]">
                      {p.poolGroup}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {p.cooldownUntil && (
                    <button
                      type="button"
                      onClick={() => void handleClearCooldown(p.id)}
                      className="px-2 py-1 rounded-lg bg-amber-500/20 text-amber-300 flex items-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" /> Gỡ Cooldown
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleTestProbe(p.id)}
                    disabled={testingId === p.id}
                    className="px-2.5 py-1 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/40 text-blue-300 flex items-center gap-1"
                  >
                    <FlaskConical className="w-3 h-3" />
                    {testingId === p.id ? 'Đang test...' : 'Test Probe'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <label className="space-y-1">
                  <span className="text-[10px] text-slate-400">Lệnh CLI</span>
                  <input
                    defaultValue={p.cliCommand}
                    onBlur={(e) => {
                      if (e.target.value !== p.cliCommand) {
                        void handleSaveProfileField(p, { cliCommand: e.target.value });
                      }
                    }}
                    className="w-full rounded bg-hub-bg border border-hub-border px-2 py-1 font-mono text-[11px] text-slate-200"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10px] text-slate-400">Lệnh Probe Quota</span>
                  <input
                    defaultValue={p.quotaProbeCommand}
                    onBlur={(e) => {
                      if (e.target.value !== p.quotaProbeCommand) {
                        void handleSaveProfileField(p, { quotaProbeCommand: e.target.value });
                      }
                    }}
                    className="w-full rounded bg-hub-bg border border-hub-border px-2 py-1 font-mono text-[11px] text-slate-200"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10px] text-slate-400">CODEX_HOME (cô lập)</span>
                  <input
                    defaultValue={p.codexHome ?? ''}
                    placeholder="Không áp dụng"
                    onBlur={(e) => {
                      if (e.target.value !== (p.codexHome ?? '')) {
                        void handleSaveProfileField(p, { codexHome: e.target.value || undefined });
                      }
                    }}
                    className="w-full rounded bg-hub-bg border border-hub-border px-2 py-1 font-mono text-[11px] text-slate-200"
                  />
                </label>
              </div>

              {probeResults[p.id] && (
                <div className="rounded-lg bg-black/50 border border-hub-border px-2.5 py-1.5 font-mono text-[11px] text-emerald-300">
                  {probeResults[p.id]}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Add Custom Profile */}
      <form
        onSubmit={handleAddProfile}
        className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3 text-xs"
      >
        <div className="font-semibold text-slate-200 flex items-center gap-1.5">
          <Plus className="w-4 h-4 text-blue-400" /> Thêm hồ sơ Agent mới
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
          <input
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
            placeholder="ID (VD: codex-6)"
            className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
            required
          />
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Tên hiển thị"
            className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
            required
          />
          <select
            value={newProvider}
            onChange={(e) => setNewProvider(e.target.value as AgentProvider)}
            className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          >
            <option value="codex">Codex</option>
            <option value="agy">AGY</option>
            <option value="claude">Claude</option>
            <option value="custom">Custom</option>
          </select>
          <input
            value={newCli}
            onChange={(e) => setNewCli(e.target.value)}
            placeholder="Lệnh CLI (VD: codex)"
            className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
            required
          />
          <input
            value={newProbe}
            onChange={(e) => setNewProbe(e.target.value)}
            placeholder="Lệnh Probe Quota"
            className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-slate-100"
          />
        </div>
        <button
          type="submit"
          className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium flex items-center gap-1.5"
        >
          <Save className="w-3.5 h-3.5" /> Thêm Profile
        </button>
      </form>

      {/* Diagnostics */}
      {diagnostics && (
        <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-2.5 text-xs">
          <div className="font-semibold text-slate-200 flex items-center gap-1.5">
            <Activity className="w-4 h-4 text-emerald-400" /> Chẩn đoán Hệ thống
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px] text-slate-300">
            <div>PID: {diagnostics.pid} • Port: {diagnostics.port}</div>
            <div>Node: {diagnostics.nodeVersion} ({diagnostics.platform}/{diagnostics.arch})</div>
            <div>MCP: {diagnostics.mcpEndpoint}</div>
            <div className="sm:col-span-3 truncate">Data: {diagnostics.dataDir}</div>
            <div className="sm:col-span-3 truncate">Worktrees: {diagnostics.worktreesDir}</div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
            {Object.entries(diagnostics.clis).map(([name, info]) => (
              <div
                key={name}
                className="rounded-lg bg-hub-bg border border-hub-border px-2.5 py-1.5 text-[11px]"
              >
                <span className="font-semibold text-slate-100">{name}: </span>
                <span className={info.installed ? 'text-emerald-400' : 'text-amber-300'}>
                  {info.installed ? info.version : 'Chưa cài đặt'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Audit Log */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-2.5 text-xs">
        <div className="font-semibold text-slate-200 flex items-center gap-1.5">
          <ShieldCheck className="w-4 h-4 text-blue-400" /> Nhật ký Bảo mật (Audit Log)
        </div>
        {auditEntries.length === 0 ? (
          <p className="text-slate-500">Chưa có sự kiện audit nào.</p>
        ) : (
          <div className="max-h-56 overflow-y-auto space-y-1 font-mono text-[11px]">
            {auditEntries.map((entry) => (
              <div
                key={entry.id}
                className="rounded bg-hub-bg border border-hub-border px-2.5 py-1.5 flex flex-wrap justify-between gap-2"
              >
                <span className="text-blue-300">{entry.action}</span>
                <span className="text-slate-300">
                  {entry.actor} ({entry.scope})
                </span>
                <span className="text-slate-500">
                  {new Date(entry.createdAt).toLocaleString('vi-VN')}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
