import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Cpu,
  Settings,
  Smartphone,
  OctagonAlert,
  BarChart3,
  Bell,
  PanelLeft,
  PanelRight,
  PanelLeftOpen,
  PanelRightOpen,
} from 'lucide-react';
import { ChatAttachment, ChatMessage, HubSettings, WsEvent } from '@agenthub/shared';
import {
  BootstrapState,
  apiRequest,
  connectWebSocket,
  isIosNativeBridgeAvailable,
  sendIosNativeNotification,
  setRefreshToken,
  setRemoteToken,
  setShellToken,
  subscribeToWebPush,
  syncIosNativeAuth,
} from './api/client';
import { LeftSidebar } from './components/LeftSidebar';
import { ApprovalCard, CenterChat } from './components/CenterChat';
import { RightInspector } from './components/RightInspector';
import { SettingsView } from './components/SettingsView';
import { RemotePairingView } from './components/RemotePairingView';
import { InsightsView } from './components/InsightsView';
import { MobileNav, MobileTab } from './components/MobileNav';
import { LiveAgentStrip } from './components/LiveAgentStrip';

type TopView = 'command' | 'insights' | 'settings' | 'remote';

export const App: React.FC = () => {
  const [state, setState] = useState<BootstrapState | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [view, setView] = useState<TopView>('command');
  const [mobileTab, setMobileTab] = useState<MobileTab>('chat');
  const [wsConnected, setWsConnected] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [infoToast, setInfoToast] = useState<string | null>(null);
  const [pushSubscribed, setPushSubscribed] = useState<boolean>(
    () => typeof Notification !== 'undefined' && Notification.permission === 'granted',
  );
  const [leftPanelOpen, setLeftPanelOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agenthub_left_open') !== '0';
    } catch {
      return true;
    }
  });
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agenthub_right_open') !== '0';
    } catch {
      return true;
    }
  });

  const toggleLeftPanel = () => {
    setLeftPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('agenthub_left_open', next ? '1' : '0');
      } catch {
        // ignore storage error
      }
      return next;
    });
  };

  const toggleRightPanel = () => {
    setRightPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('agenthub_right_open', next ? '1' : '0');
      } catch {
        // ignore storage error
      }
      return next;
    });
  };
  const [manualPairCode, setManualPairCode] = useState('');
  const [hasOlderChat, setHasOlderChat] = useState(true);
  const [loadingOlderChat, setLoadingOlderChat] = useState(false);
  const [killSwitchArmed, setKillSwitchArmed] = useState(false);
  const [killHoldProgress, setKillHoldProgress] = useState(0);
  const killHoldTimerRef = useRef<number | null>(null);
  const killArmTimerRef = useRef<number | null>(null);
  const knownTaskIdsRef = useRef<Set<string>>(new Set());
  const taskStatusMapRef = useRef<Map<string, string>>(new Map());

  const loadState = useCallback(async () => {
    try {
      const data = await apiRequest<BootstrapState>('/api/state');
      const sorted = [...data.tasks].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      knownTaskIdsRef.current = new Set(sorted.map((t) => t.id));
      taskStatusMapRef.current = new Map(sorted.map((t) => [t.id, t.status]));
      syncIosNativeAuth();
      setState({ ...data, tasks: sorted });
      setAuthError(null);
      if (sorted.length > 0) {
        const newest = sorted[0];
        const newestActive =
          newest.status === 'running' ||
          newest.status === 'fixing' ||
          newest.status === 'pending_approval';
        setSelectedTaskId((prev) => {
          if (!prev || !sorted.some((t) => t.id === prev) || newestActive) {
            return newest.id;
          }
          return prev;
        });
      }
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Không thể kết nối AgentHub daemon.');
    }
  }, []);

  // Handle ?pair=<code> automatically when scanned from iPhone QR
  useEffect(() => {
    const init = async () => {
      const params = new URLSearchParams(window.location.search);
      const pairCode = params.get('pair');
      if (pairCode) {
        try {
          const res = await apiRequest<{ token: string; refreshToken?: string }>('/api/remote/pair', {
            method: 'POST',
            body: JSON.stringify({
              code: pairCode,
              deviceName: navigator.userAgent.includes('iPhone') ? 'iPhone Safari' : 'Remote Browser',
            }),
          });
          setRemoteToken(res.token);
          if (res.refreshToken) setRefreshToken(res.refreshToken);
          window.history.replaceState({}, document.title, window.location.pathname);
        } catch (err: unknown) {
          setAuthError(err instanceof Error ? err.message : 'Ghép nối QR thất bại.');
        }
      }
      await loadState();
    };
    void init();
  }, [loadState]);

  // Real-time WebSocket stream
  useEffect(() => {
    const disconnect = connectWebSocket(
      (ev: WsEvent) => {
        if (ev.type === 'task_updated') {
          const isBrandNew = !knownTaskIdsRef.current.has(ev.task.id);
          const prevStatus = taskStatusMapRef.current.get(ev.task.id);
          knownTaskIdsRef.current.add(ev.task.id);
          taskStatusMapRef.current.set(ev.task.id, ev.task.status);
          if (isBrandNew || ev.task.status === 'running' || ev.task.status === 'fixing') {
            setSelectedTaskId(ev.task.id);
          }
          if (
            isIosNativeBridgeAvailable() &&
            !ev.task.id.startsWith('lead_chat_') &&
            prevStatus !== ev.task.status &&
            (ev.task.status === 'completed' || ev.task.status === 'failed')
          ) {
            const label = ev.task.status === 'completed' ? 'Hoàn tất' : 'Gặp lỗi';
            sendIosNativeNotification(
              `AgentHub — ${label} (${ev.task.executorAgentId})`,
              ev.task.title,
              `task:${ev.task.id}:${ev.task.status}`,
            );
          }
        }
        if (ev.type === 'approval_created' && isIosNativeBridgeAvailable()) {
          sendIosNativeNotification(
            'AgentHub — Cần phê duyệt',
            `${ev.approval.title}\n${ev.approval.summary}`.slice(0, 180),
            `apr:${ev.approval.id}`,
          );
        }
        setState((prev) => {
          if (!prev) return prev;
          switch (ev.type) {
            case 'quota_updated':
              return {
                ...prev,
                snapshots: { ...prev.snapshots, [ev.snapshot.agentId]: ev.snapshot },
              };
            case 'quota_delta':
              return {
                ...prev,
                deltas: [ev.delta, ...prev.deltas.filter((d) => d.taskId !== ev.delta.taskId)],
              };
            case 'task_updated': {
              const exists = prev.tasks.some((t) => t.id === ev.task.id);
              const nextTasks = exists
                ? prev.tasks.map((t) =>
                    t.id === ev.task.id ? { ...ev.task, logs: t.logs ?? [] } : t,
                  )
                : [{ ...ev.task, logs: [] }, ...prev.tasks];
              return { ...prev, tasks: nextTasks };
            }
            case 'task_log':
              return {
                ...prev,
                tasks: prev.tasks.map((t) => {
                  if (t.id !== ev.taskId) return t;
                  const prevLogs = t.logs ?? [];
                  if (
                    ev.entry.seq !== undefined &&
                    prevLogs.some((item) => item.seq === ev.entry.seq)
                  ) {
                    return t;
                  }
                  return { ...t, logs: [...prevLogs, ev.entry] };
                }),
              };
            case 'approval_created':
              return { ...prev, approvals: [ev.approval, ...prev.approvals] };
            case 'approval_resolved':
              return {
                ...prev,
                approvals: prev.approvals.map((a) =>
                  a.id === ev.approval.id ? ev.approval : a,
                ),
              };
            case 'chat_message':
              return {
                ...prev,
                chat: prev.chat.some((m) => m.id === ev.message.id)
                  ? prev.chat.map((m) => (m.id === ev.message.id ? ev.message : m))
                  : [...prev.chat, ev.message],
              };
            case 'chat_cleared':
              return { ...prev, chat: [] };
            case 'settings_updated':
              return { ...prev, settings: ev.settings };
            case 'profiles_updated':
              return { ...prev, profiles: ev.profiles };
            default:
              return prev;
          }
        });
      },
      (connected) => setWsConnected(connected),
      () => void loadState(),
    );
    return disconnect;
  }, [loadState]);

  const handleManualPair = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ token: string; refreshToken?: string }>('/api/remote/pair', {
        method: 'POST',
        body: JSON.stringify({ code: manualPairCode.trim(), deviceName: 'Remote Device' }),
      });
      setRemoteToken(res.token);
      if (res.refreshToken) setRefreshToken(res.refreshToken);
      setManualPairCode('');
      await loadState();
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Mã ghép nối không hợp lệ.');
    }
  };

  const handleUpdateSettings = async (patch: Partial<HubSettings>) => {
    const roleKeys = new Set([
      'leadAgentId',
      'executorTarget',
      'criticAgentId',
      'leadModel',
      'leadReasoningEffort',
      'executorModel',
      'executorReasoningEffort',
      'autonomyMode',
      'agentAdminMode',
    ]);
    const patchKeys = Object.keys(patch);
    const isRoleOnlyPatch = patchKeys.length > 0 && patchKeys.every((k) => roleKeys.has(k));
    const endpoint = isRoleOnlyPatch ? '/api/session/roles' : '/api/settings';
    try {
      setActionError(null);
      const res = await apiRequest<{ settings: HubSettings }>(endpoint, {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      setState((prev) => (prev ? { ...prev, settings: res.settings } : prev));
    } catch (err: unknown) {
      const e2 = err as Error & { requiresShellPin?: boolean };
      if (e2.requiresShellPin) {
        const pin = window.prompt('Nhập Shell PIN để bật Chế độ Admin toàn quyền máy tính:');
        if (!pin) return;
        try {
          const unlocked = await apiRequest<{ shellToken: string }>('/api/remote/shell-unlock', {
            method: 'POST',
            body: JSON.stringify({ pin }),
          });
          setShellToken(unlocked.shellToken);
          const res = await apiRequest<{ settings: HubSettings }>(endpoint, {
            method: 'PUT',
            body: JSON.stringify(patch),
          });
          setState((prev) => (prev ? { ...prev, settings: res.settings } : prev));
          return;
        } catch (pinErr: unknown) {
          const msg = pinErr instanceof Error ? pinErr.message : 'Xác thực Shell PIN thất bại.';
          setActionError(msg);
          window.setTimeout(() => setActionError((cur) => (cur === msg ? null : cur)), 5000);
          return;
        }
      }
      const msg = err instanceof Error ? err.message : 'Không thể cập nhật cài đặt.';
      setActionError(msg);
      window.setTimeout(() => setActionError((cur) => (cur === msg ? null : cur)), 5000);
    }
  };

  const handleQuickPushToggle = async () => {
    try {
      const msg = await subscribeToWebPush();
      setPushSubscribed(true);
      setInfoToast(msg);
      window.setTimeout(() => setInfoToast((cur) => (cur === msg ? null : cur)), 5000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Bật thông báo đẩy thất bại.';
      setActionError(msg);
      window.setTimeout(() => setActionError((cur) => (cur === msg ? null : cur)), 5000);
    }
  };

  const handleRefreshQuota = async () => {
    await apiRequest('/api/quota/refresh', { method: 'POST' });
    await loadState();
  };

  const handleSendChat = async (
    content: string,
    attachments?: ChatAttachment[],
    mode?: 'queue' | 'steer',
  ) => {
    await apiRequest('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        content,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(mode ? { mode } : {}),
      }),
    });
  };

  const handleCreateProject = async (name: string) => {
    try {
      setActionError(null);
      const res = await apiRequest<{ settings: HubSettings }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      setState((prev) => (prev ? { ...prev, settings: res.settings } : prev));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Không thể tạo dự án mới.';
      setActionError(msg);
    }
  };

  const handleSelectProject = async (repoId: string) => {
    try {
      setActionError(null);
      const res = await apiRequest<{ settings: HubSettings }>('/api/projects/select', {
        method: 'POST',
        body: JSON.stringify({ repoId }),
      });
      setState((prev) => (prev ? { ...prev, settings: res.settings } : prev));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Không thể chuyển dự án.';
      setActionError(msg);
    }
  };

  const handleLoadOlderChat = async () => {
    if (!state || state.chat.length === 0 || loadingOlderChat) return;
    setLoadingOlderChat(true);
    try {
      const oldestId = state.chat[0].id;
      const res = await apiRequest<{ messages: ChatMessage[] }>(
        `/api/chat?before=${encodeURIComponent(oldestId)}&limit=100`,
      );
      if (res.messages.length === 0) {
        setHasOlderChat(false);
      } else {
        setState((prev) => {
          if (!prev) return prev;
          const existingIds = new Set(prev.chat.map((m) => m.id));
          const older = res.messages.filter((m) => !existingIds.has(m.id));
          return { ...prev, chat: [...older, ...prev.chat] };
        });
        if (res.messages.length < 100) setHasOlderChat(false);
      }
    } finally {
      setLoadingOlderChat(false);
    }
  };

  const handleResolveApproval = async (id: string, decision: 'approved' | 'rejected') => {
    try {
      const res = await apiRequest<{ task?: { id: string } }>(`/api/approvals/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      if (decision === 'approved' && res.task?.id) {
        setSelectedTaskId(res.task.id);
      }
      await loadState();
    } catch (err: unknown) {
      const e2 = err as Error & { requiresShellPin?: boolean };
      if (e2.requiresShellPin) {
        const pin = window.prompt('Nhập Shell PIN để xác nhận duyệt từ xa:');
        if (!pin) return;
        const unlocked = await apiRequest<{ shellToken: string }>('/api/remote/shell-unlock', {
          method: 'POST',
          body: JSON.stringify({ pin }),
        });
        setShellToken(unlocked.shellToken);
        const res = await apiRequest<{ task?: { id: string } }>(`/api/approvals/${id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ decision }),
        });
        if (decision === 'approved' && res.task?.id) {
          setSelectedTaskId(res.task.id);
        }
        await loadState();
        return;
      }
      throw err;
    }
  };

  const handleKillTask = async (taskId: string) => {
    try {
      setActionError(null);
      await apiRequest(`/api/tasks/${taskId}/kill`, { method: 'POST' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Không thể dừng tác vụ.';
      setActionError(msg);
      window.setTimeout(() => setActionError((cur) => (cur === msg ? null : cur)), 5000);
      throw err;
    }
  };

  const handleKillSwitch = async () => {
    setKillSwitchArmed(false);
    setKillHoldProgress(0);
    await apiRequest('/api/kill-switch', { method: 'POST' });
  };

  const handleKillSwitchClick = () => {
    if (killSwitchArmed) {
      if (killArmTimerRef.current !== null) window.clearTimeout(killArmTimerRef.current);
      void handleKillSwitch();
      return;
    }
    setKillSwitchArmed(true);
    if (killArmTimerRef.current !== null) window.clearTimeout(killArmTimerRef.current);
    killArmTimerRef.current = window.setTimeout(() => setKillSwitchArmed(false), 5000);
  };

  const handleKillHoldStart = () => {
    const start = Date.now();
    if (killHoldTimerRef.current !== null) window.clearInterval(killHoldTimerRef.current);
    killHoldTimerRef.current = window.setInterval(() => {
      const pct = Math.min(100, Math.round(((Date.now() - start) / 1000) * 100));
      setKillHoldProgress(pct);
      if (pct >= 100) {
        if (killHoldTimerRef.current !== null) window.clearInterval(killHoldTimerRef.current);
        killHoldTimerRef.current = null;
        void handleKillSwitch();
      }
    }, 50);
  };

  const handleKillHoldCancel = () => {
    if (killHoldTimerRef.current !== null) {
      window.clearInterval(killHoldTimerRef.current);
      killHoldTimerRef.current = null;
    }
    setKillHoldProgress(0);
  };

  const handleRefreshDiff = async (taskId: string) => {
    const res = await apiRequest<{ diff: string }>(`/api/tasks/${taskId}/diff`);
    setState((prev) =>
      prev
        ? {
            ...prev,
            tasks: prev.tasks.map((t) => (t.id === taskId ? { ...t, diffText: res.diff } : t)),
          }
        : prev,
    );
  };

  const handleAskCritic = async (taskId: string) => {
    await apiRequest(`/api/tasks/${taskId}/critic`, { method: 'POST', body: '{}' });
  };

  if (!state) {
    return (
      <div className="h-full flex items-center justify-center bg-hub-bg p-6">
        <div className="max-w-sm w-full rounded-2xl bg-hub-panel border border-hub-border p-6 space-y-4 text-center">
          <Cpu className="w-10 h-10 text-blue-400 mx-auto" />
          <h1 className="text-base font-bold text-slate-100">AgentHub Command Center</h1>
          {authError ? (
            <>
              <p className="text-xs text-amber-300">{authError}</p>
              <form onSubmit={handleManualPair} className="space-y-2">
                <input
                  value={manualPairCode}
                  onChange={(e) => setManualPairCode(e.target.value)}
                  placeholder="Nhập mã ghép nối QR..."
                  className="w-full rounded-lg bg-hub-bg border border-hub-border px-3 py-2 text-xs text-slate-100"
                />
                <button
                  type="submit"
                  className="w-full py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold"
                >
                  Ghép nối thiết bị
                </button>
              </form>
            </>
          ) : (
            <p className="text-xs text-slate-400">Đang kết nối tới AgentHub Daemon...</p>
          )}
        </div>
      </div>
    );
  }

  const selectedTask = state.tasks.find((t) => t.id === selectedTaskId) ?? state.tasks[0] ?? null;
  const pendingApprovals = state.approvals.filter((a) => a.status === 'pending');
  const activeTaskCount = state.tasks.filter(
    (t) => t.status === 'running' || t.status === 'fixing' || t.status === 'reviewing' || t.status === 'queued',
  ).length;

  return (
    <div className="h-full flex flex-col bg-hub-bg text-zinc-100 overflow-hidden">
      {/* Slim Linear Top Bar with iOS Standalone Safe-Area Top Inset */}
      <header className="pwa-safe-top pt-[env(safe-area-inset-top)] border-b border-hub-border bg-hub-panel shrink-0">
        <div className="h-10 sm:h-11 px-2.5 sm:px-3.5 flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-2 min-w-0">
          {view === 'command' && (
            <button
              type="button"
              onClick={toggleLeftPanel}
              className={`hidden md:inline-flex p-1.5 rounded-lg transition ${
                leftPanelOpen
                  ? 'text-zinc-200 bg-hub-card hover:bg-zinc-800'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-hub-card'
              }`}
              title={leftPanelOpen ? 'Thu gọn bảng Quota bên trái' : 'Mở bảng Quota bên trái'}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
          )}
          <div className="w-6 h-6 rounded-lg bg-gradient-to-br from-sky-500 to-emerald-500 flex items-center justify-center shrink-0">
            <Cpu className="w-3.5 h-3.5 text-white" />
          </div>
          <span className="hidden sm:inline font-semibold text-sm tracking-tight truncate">AgentHub</span>
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              wsConnected ? 'bg-emerald-400' : 'bg-rose-500 animate-pulse'
            }`}
            title={wsConnected ? 'Trực tuyến (WebSocket đã kết nối)' : 'Mất kết nối daemon'}
          />
          {view === 'command' && activeTaskCount > 0 && (
            <button
              type="button"
              onClick={() => setMobileTab('tasks')}
              className="md:hidden inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/35 text-sky-300 text-[11px] font-medium shrink-0"
              title="Xem tác vụ đang chạy"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
              {activeTaskCount} chạy
            </button>
          )}
          <span className="hidden lg:inline text-[11px] text-zinc-400">
            {wsConnected ? 'Trực tuyến' : 'Mất kết nối'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <div className="inline-flex items-center rounded-lg bg-hub-bg/80 border border-hub-border p-0.5">
            <button
              type="button"
              onClick={() => setView('command')}
              className={`px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition ${
                view === 'command'
                  ? 'bg-hub-card text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              Điều phối
            </button>
            <button
              type="button"
              onClick={() => setView('insights')}
              className={`px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1 transition ${
                view === 'insights'
                  ? 'bg-hub-card text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
              title="Lịch hẹn tự động & Thống kê hiệu suất"
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lịch & TK</span>
            </button>
            <button
              type="button"
              onClick={() => setView('settings')}
              className={`px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1 transition ${
                view === 'settings'
                  ? 'bg-hub-card text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
              title="Cài đặt Agent & Hệ thống"
            >
              <Settings className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cài đặt</span>
            </button>
            <button
              type="button"
              onClick={() => setView('remote')}
              className={`px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1 transition ${
                view === 'remote'
                  ? 'bg-hub-card text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-100'
              }`}
              title="Ghép nối iPhone QR & Shell PIN"
            >
              <Smartphone className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">iPhone</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleQuickPushToggle()}
            className={`p-1.5 rounded-lg border transition ${
              pushSubscribed
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                : 'bg-hub-bg/80 border-hub-border text-zinc-400 hover:text-sky-300 hover:border-sky-500/40'
            }`}
            title={
              pushSubscribed
                ? 'Thông báo đẩy đang bật (bấm để đăng ký lại trên thiết bị này)'
                : 'Bật thông báo đẩy về iPhone / trình duyệt'
            }
          >
            <Bell className="w-3.5 h-3.5" />
          </button>

          {/* Contextual Safe Kill Switch: hidden on mobile when idle; prominent when tasks are running */}
          <button
            type="button"
            onClick={handleKillSwitchClick}
            onPointerDown={handleKillHoldStart}
            onPointerUp={handleKillHoldCancel}
            onPointerLeave={handleKillHoldCancel}
            onPointerCancel={handleKillHoldCancel}
            className={`${
              activeTaskCount === 0 && !killSwitchArmed && killHoldProgress === 0
                ? 'hidden md:flex'
                : 'flex'
            } px-2 py-1 rounded-lg text-xs font-semibold items-center gap-1 select-none transition border ${
              killSwitchArmed
                ? 'bg-rose-600 border-amber-300 text-white ring-2 ring-amber-300/60 animate-pulse'
                : activeTaskCount > 0
                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-300 hover:bg-rose-600 hover:text-white'
                  : 'bg-hub-bg/80 border-hub-border text-zinc-400 hover:text-rose-300 hover:border-rose-500/40'
            }`}
            title="Kill Switch: Giữ 1 giây hoặc bấm 2 lần để ngắt khẩn cấp toàn bộ tiến trình"
          >
            <OctagonAlert className="w-3.5 h-3.5 shrink-0" />
            {killHoldProgress > 0 ? (
              <span>Giữ {killHoldProgress}%</span>
            ) : killSwitchArmed ? (
              <span>Bấm lại DỪNG</span>
            ) : activeTaskCount > 0 ? (
              <span>{activeTaskCount} · Dừng</span>
            ) : (
              <span className="hidden lg:inline">Dừng tất cả</span>
            )}
          </button>

          {view === 'command' && (
            <button
              type="button"
              onClick={toggleRightPanel}
              className={`hidden md:inline-flex p-1.5 rounded-lg transition ${
                rightPanelOpen
                  ? 'text-zinc-200 bg-hub-card hover:bg-zinc-800'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-hub-card'
              }`}
              title={rightPanelOpen ? 'Thu gọn bảng Inspector bên phải' : 'Mở bảng Inspector bên phải'}
            >
              <PanelRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        </div>
      </header>

      {/* Action Error / Info Toast */}
      {actionError && (
        <div className="px-4 py-2 bg-rose-600/20 border-b border-rose-500/40 text-xs text-rose-200 flex items-center justify-between gap-2 shrink-0">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-rose-300 hover:text-white text-[11px] font-semibold"
          >
            Đóng
          </button>
        </div>
      )}
      {infoToast && (
        <div className="px-4 py-2 bg-emerald-600/20 border-b border-emerald-500/40 text-xs text-emerald-200 flex items-center justify-between gap-2 shrink-0">
          <span>{infoToast}</span>
          <button
            type="button"
            onClick={() => setInfoToast(null)}
            className="text-emerald-300 hover:text-white text-[11px] font-semibold"
          >
            Đóng
          </button>
        </div>
      )}

      {/* Live Running Agents Strip (Spot #1) */}
      {view === 'command' && (
        <LiveAgentStrip
          tasks={state.tasks}
          snapshots={state.snapshots}
          selectedTaskId={selectedTask?.id ?? null}
          onSelectTask={(id) => {
            setSelectedTaskId(id);
            if (window.innerWidth < 768) {
              setMobileTab('tasks');
            }
          }}
        />
      )}

      {/* Main Content */}
      <div className="flex-1 overflow-hidden">
        {view === 'insights' && <InsightsView settings={state.settings} />}

        {view === 'settings' && (
          <SettingsView
            settings={state.settings}
            profiles={state.profiles}
            onUpdateSettings={handleUpdateSettings}
            onProfilesChanged={loadState}
          />
        )}

        {view === 'remote' && (
          <RemotePairingView
            settings={state.settings}
            devices={state.devices}
            hasShellPin={state.hasShellPin}
            onUpdateSettings={handleUpdateSettings}
            onRefreshState={loadState}
          />
        )}

        {view === 'command' && (
          <>
            {/* Desktop Collapsible 3-column Command Center */}
            <div
              className="hidden md:grid h-full overflow-hidden"
              style={{
                gridTemplateColumns: `${leftPanelOpen ? '265px' : '40px'} minmax(0, 1fr) ${rightPanelOpen ? '350px' : '40px'}`,
              }}
            >
              {leftPanelOpen ? (
                <LeftSidebar
                  settings={state.settings}
                  profiles={state.profiles}
                  snapshots={state.snapshots}
                  tasks={state.tasks}
                  selectedTaskId={selectedTask?.id ?? null}
                  onSelectTask={setSelectedTaskId}
                  onRefreshQuota={handleRefreshQuota}
                  onUpdateSettings={handleUpdateSettings}
                  onCollapse={toggleLeftPanel}
                />
              ) : (
                <aside className="h-full bg-hub-panel border-r border-hub-border flex flex-col items-center py-2.5 gap-3 select-none">
                  <button
                    type="button"
                    onClick={toggleLeftPanel}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-hub-card transition"
                    title="Mở bảng Repos & Quota bên trái"
                  >
                    <PanelLeftOpen className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={toggleLeftPanel}
                    className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500 hover:text-zinc-200 transition"
                    style={{ writingMode: 'vertical-rl' }}
                    title="Mở bảng Repos & Quota"
                  >
                    Quota · Repo
                  </button>
                </aside>
              )}

              <CenterChat
                settings={state.settings}
                profiles={state.profiles}
                snapshots={state.snapshots}
                skills={state.skills ?? []}
                messages={state.chat}
                approvals={state.approvals}
                tasks={state.tasks}
                hasOlderChat={hasOlderChat}
                loadingOlderChat={loadingOlderChat}
                onLoadOlderChat={handleLoadOlderChat}
                onSendChat={handleSendChat}
                onCreateProject={handleCreateProject}
                onSelectProject={handleSelectProject}
                onUpdateSettings={handleUpdateSettings}
                onResolveApproval={handleResolveApproval}
                onSelectTask={(id) => {
                  setSelectedTaskId(id);
                  if (!rightPanelOpen) setRightPanelOpen(true);
                }}
              />

              {rightPanelOpen ? (
                <RightInspector
                  task={selectedTask}
                  tasks={state.tasks}
                  snapshots={state.snapshots}
                  onSelectTask={setSelectedTaskId}
                  onKillTask={handleKillTask}
                  onRefreshDiff={handleRefreshDiff}
                  onAskCritic={handleAskCritic}
                  onCollapse={toggleRightPanel}
                />
              ) : (
                <aside className="h-full bg-hub-panel border-l border-hub-border flex flex-col items-center py-2.5 gap-3 select-none">
                  <button
                    type="button"
                    onClick={toggleRightPanel}
                    className="relative p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-hub-card transition"
                    title="Mở bảng Terminal / Git Diff bên phải"
                  >
                    <PanelRightOpen className="w-4 h-4" />
                    {activeTaskCount > 0 && (
                      <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-sky-500 text-white text-[9px] font-bold flex items-center justify-center">
                        {activeTaskCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={toggleRightPanel}
                    className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500 hover:text-zinc-200 transition"
                    style={{ writingMode: 'vertical-rl' }}
                    title="Mở bảng Terminal / Git Diff"
                  >
                    Tác vụ · Diff
                  </button>
                </aside>
              )}
            </div>

            {/* Mobile-first PWA Layout */}
            <div className="md:hidden h-full overflow-hidden">
              {mobileTab === 'chat' && (
                <CenterChat
                  settings={state.settings}
                  profiles={state.profiles}
                  snapshots={state.snapshots}
                  skills={state.skills ?? []}
                  messages={state.chat}
                  approvals={state.approvals}
                  tasks={state.tasks}
                  hasOlderChat={hasOlderChat}
                  loadingOlderChat={loadingOlderChat}
                  onLoadOlderChat={handleLoadOlderChat}
                  onSendChat={handleSendChat}
                  onCreateProject={handleCreateProject}
                  onSelectProject={handleSelectProject}
                  onUpdateSettings={handleUpdateSettings}
                  onResolveApproval={handleResolveApproval}
                  onSelectTask={(id) => {
                    setSelectedTaskId(id);
                    setMobileTab('tasks');
                  }}
                />
              )}

              {mobileTab === 'tasks' && (
                <RightInspector
                  task={selectedTask}
                  tasks={state.tasks}
                  snapshots={state.snapshots}
                  onSelectTask={setSelectedTaskId}
                  onKillTask={handleKillTask}
                  onRefreshDiff={handleRefreshDiff}
                  onAskCritic={handleAskCritic}
                />
              )}

              {mobileTab === 'quota' && (
                <LeftSidebar
                  settings={state.settings}
                  profiles={state.profiles}
                  snapshots={state.snapshots}
                  tasks={state.tasks}
                  selectedTaskId={selectedTask?.id ?? null}
                  onSelectTask={(id) => {
                    setSelectedTaskId(id);
                    setMobileTab('tasks');
                  }}
                  onRefreshQuota={handleRefreshQuota}
                  onUpdateSettings={handleUpdateSettings}
                  hideTasks
                />
              )}

              {mobileTab === 'approvals' && (
                <div className="h-full overflow-y-auto p-4 space-y-3">
                  <h2 className="text-sm font-bold text-slate-100">
                    Yêu cầu phê duyệt ({pendingApprovals.length})
                  </h2>
                  {pendingApprovals.length === 0 ? (
                    <p className="text-xs text-slate-500">Không có yêu cầu nào đang chờ duyệt.</p>
                  ) : (
                    pendingApprovals.map((apr) => (
                      <ApprovalCard key={apr.id} approval={apr} onResolve={handleResolveApproval} />
                    ))
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {view === 'command' && (
        <MobileNav
          activeTab={mobileTab}
          pendingApprovalCount={pendingApprovals.length}
          activeTaskCount={activeTaskCount}
          onSelect={setMobileTab}
        />
      )}
    </div>
  );
};
