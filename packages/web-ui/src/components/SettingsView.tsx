import React, { useState } from 'react';
import { FlaskConical, Plus, RotateCcw, Save } from 'lucide-react';
import { AgentProfile, AgentProvider, HubSettings, QuotaSnapshot } from '@agenthub/shared';
import { apiRequest } from '../api/client';

interface SettingsViewProps {
  settings: HubSettings;
  profiles: AgentProfile[];
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
  onProfilesChanged: () => Promise<void>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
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

      {/* Guardrails & Quota Engine Settings */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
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
            max={10}
            value={settings.maxHandoffLoops}
            onChange={(e) => void onUpdateSettings({ maxHandoffLoops: Number(e.target.value) })}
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
    </div>
  );
};
