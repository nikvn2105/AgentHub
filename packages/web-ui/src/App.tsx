import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowLeft,
  ChevronRight,
  Cpu,
  Menu,
  Settings,
  Smartphone,
  OctagonAlert,
  BarChart3,
  Bell,
  Keyboard,
  PanelLeft,
  PanelRight,
  PanelLeftOpen,
  PanelRightOpen,
  X,
} from 'lucide-react';
import { ChatAttachment, ChatMessage, ChatSearchMatch, Conversation, DEFAULT_CONVERSATION_ID, HubSettings, TaskRecord, WsEvent } from '@agenthub/shared';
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
import { ChatSearchDialog } from './components/ChatSearchDialog';
import { ConversationList, formatRelativeTime } from './components/ConversationList';
import { RightInspector } from './components/RightInspector';
import { SettingsView } from './components/SettingsView';
import { RemotePairingView } from './components/RemotePairingView';
import { InsightsView } from './components/InsightsView';
import { MobileNav, MobileTab } from './components/MobileNav';
import { LiveAgentStrip } from './components/LiveAgentStrip';
import { AgentAvatar } from './components/AgentAvatar';
import { deriveTaskTelemetry } from './utils/agent-activity';

type TopView = 'command' | 'insights' | 'settings' | 'remote';
type MobileView = MobileTab | 'task-diff' | 'all-tasks';

const CONVERSATION_STORAGE_KEY = 'agenthub:conversation-id';
const CHAT_PAGE_SIZE = 100;
const shortcutModifier = navigator.userAgent.includes('Macintosh') ? 'Cmd' : 'Ctrl';

function upsertConversation(conversations: Conversation[], conversation: Conversation): Conversation[] {
  const previous = conversations.find((item) => item.id === conversation.id);
  if (previous && previous.updatedAt > conversation.updatedAt) return conversations;
  return [conversation, ...conversations.filter((item) => item.id !== conversation.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function loadChatPage(conversationId: string, signal: AbortSignal, before?: string) {
  const params = new URLSearchParams({ conversationId, limit: String(CHAT_PAGE_SIZE) });
  if (before) params.set('before', before);
  return apiRequest<{ messages: ChatMessage[] }>(`/api/chat?${params}`, { signal });
}

export const App: React.FC = () => {
  const [state, setState] = useState<BootstrapState | null>(null);
  const [savedConversationId, setSavedConversationId] = useState(() => {
    try {
      return localStorage.getItem(CONVERSATION_STORAGE_KEY) ?? DEFAULT_CONVERSATION_ID;
    } catch {
      return DEFAULT_CONVERSATION_ID;
    }
  });
  const conversations = state?.conversations ?? [];
  const conversationId = (conversations.find((item) => item.id === savedConversationId) ?? conversations[0])?.id;
  const [chat, setChat] = useState<{ id: string; messages: ChatMessage[]; hasOlder: boolean; loadingOlder: boolean }>();
  const chatRequest = useRef<{ id: string; controller: AbortController }>();
  const [chatReload, setChatReload] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<ChatSearchMatch>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [requestedDiff, setRequestedDiff] = useState<{ taskId: string }>();
  const [view, setView] = useState<TopView>('command');
  const [mobileView, setMobileView] = useState<MobileView>('chat');
  const [conversationsOpen, setConversationsOpen] = useState(false);
  const conversationsDrawerRef = useRef<HTMLDialogElement>(null);
  const mobileDiffOpen = view === 'command' && mobileView === 'task-diff';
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

  const quotaHeadingRef = useRef<HTMLHeadingElement>(null);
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

  const openDesktopQuota = () => {
    if (!leftPanelOpen) flushSync(toggleLeftPanel);
    quotaHeadingRef.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
    quotaHeadingRef.current?.focus({ preventScroll: true });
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
  const [killSwitchArmed, setKillSwitchArmed] = useState(false);
  const [killHoldProgress, setKillHoldProgress] = useState(0);
  const killHoldTimerRef = useRef<number | null>(null);
  const killArmTimerRef = useRef<number | null>(null);
  const knownTaskIdsRef = useRef<Set<string>>(new Set());
  const taskStatusMapRef = useRef<Map<string, string>>(new Map());

  useLayoutEffect(() => {
    if (!conversationsOpen) return;
    const drawer = conversationsDrawerRef.current!;
    const previousFocus = document.activeElement;
    const desktop = window.matchMedia('(min-width: 768px)');
    const closeOnDesktop = () => {
      if (desktop.matches) setConversationsOpen(false);
    };
    desktop.addEventListener('change', closeOnDesktop);
    drawer.showModal();
    return () => {
      desktop.removeEventListener('change', closeOnDesktop);
      drawer.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [conversationsOpen]);

  const requestedTaskId = mobileDiffOpen ? requestedDiff?.taskId :
    requestedDiff?.taskId === selectedTaskId ? selectedTaskId : null;
  const hasRequestedTask = state?.tasks.some((task) => task.id === requestedTaskId);
  useEffect(() => {
    if (!requestedTaskId || hasRequestedTask) return;
    const controller = new AbortController();
    void apiRequest<{ task: TaskRecord }>(`/api/tasks/${encodeURIComponent(requestedTaskId)}`, {
      signal: controller.signal,
    }).then(({ task }) => {
      if (controller.signal.aborted) return;
      setState((previous) => previous && !previous.tasks.some((item) => item.id === task.id)
        ? { ...previous, tasks: [...previous.tasks, task] }
        : previous);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setActionError(error instanceof Error ? error.message : 'Không thể tải tác vụ.');
      }
    });
    return () => controller.abort();
  }, [hasRequestedTask, requestedDiff, requestedTaskId]);

  const loadState = useCallback(async () => {
    try {
      const data = await apiRequest<BootstrapState>('/api/state');
      const sorted = [...data.tasks].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      knownTaskIdsRef.current = new Set(sorted.map((t) => t.id));
      taskStatusMapRef.current = new Map(sorted.map((t) => [t.id, t.status]));
      syncIosNativeAuth();
      setState({ ...data, tasks: sorted });
      setChatReload((previous) => previous + 1);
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

  useEffect(() => {
    if (!conversationId) return;
    setSavedConversationId(conversationId);
    try {
      localStorage.setItem(CONVERSATION_STORAGE_KEY, conversationId);
    } catch {
      // Storage is optional.
    }
    const controller = new AbortController();
    chatRequest.current = { id: conversationId, controller };
    setChat({ id: conversationId, messages: [], hasOlder: false, loadingOlder: false });
    void loadChatPage(conversationId, controller.signal).then(({ messages }) => {
      if (controller.signal.aborted) return;
      setChat((previous) => {
        if (previous?.id !== conversationId) return previous;
        const byId = new Map([...messages, ...previous.messages].map((message) => [message.id, message]));
        return { ...previous, messages: [...byId.values()], hasOlder: messages.length === CHAT_PAGE_SIZE };
      });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setActionError(error instanceof Error ? error.message : 'Không thể tải lịch sử chat.');
      }
    });
    return () => controller.abort();
  }, [conversationId, chatReload]);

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
        if (ev.type === 'chat_message') {
          setChat((previous) => {
            if (previous?.id !== ev.conversationId) return previous;
            const exists = previous.messages.some((message) => message.id === ev.message.id);
            const messages = exists
              ? previous.messages.map((message) => message.id === ev.message.id ? ev.message : message)
              : [...previous.messages, ev.message];
            return { ...previous, messages };
          });
        }
        if (ev.type === 'chat_cleared' && chatRequest.current?.id === ev.conversationId) {
          chatRequest.current.controller.abort();
          setChat({ id: ev.conversationId, messages: [], hasOlder: false, loadingOlder: false });
          setChatReload((previous) => previous + 1);
        }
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
            case 'chat_message': {
              const conversation = prev.conversations.find((item) => item.id === ev.conversationId);
              const updated = ev.conversation ?? (
                conversation && ev.message.createdAt > conversation.updatedAt
                  ? { ...conversation, updatedAt: ev.message.createdAt }
                  : undefined
              );
              return updated ? { ...prev, conversations: upsertConversation(prev.conversations, updated) } : prev;
            }
            case 'conversation_updated':
              return { ...prev, conversations: upsertConversation(prev.conversations, ev.conversation) };
            case 'conversation_deleted':
              return { ...prev, conversations: prev.conversations.filter((item) => item.id !== ev.conversationId) };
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
    if (!conversationId) return;
    try {
      await apiRequest('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ content, conversationId, attachments, mode }),
      });
    } catch (error: unknown) {
      if ((error as { status?: number })?.status !== 404) {
        setActionError(error instanceof Error ? error.message : 'Không thể gửi tin nhắn.');
      }
      throw error;
    }
  };

  const selectConversation = useCallback((id: string) => {
    setSavedConversationId(id);
    setSearchTarget(undefined);
    setConversationsOpen(false);
    setMobileView('chat');
    setActionError(null);
  }, []);

  const openMobileDiff = (id: string) => {
    setActionError(null);
    setSelectedTaskId(id);
    setRequestedDiff({ taskId: id });
    setMobileView('task-diff');
  };

  const openMobileTasks = (id?: string) => {
    if (id) setSelectedTaskId(id);
    setRequestedDiff(undefined);
    setMobileView('all-tasks');
  };

  const selectSearchMatch = (match: ChatSearchMatch) => {
    selectConversation(match.conversationId);
    setSearchTarget(match);
    setView('command');
    setSearchOpen(false);
  };

  const handleCreateConversation = useCallback(async () => {
    try {
      const { conversation } = await apiRequest<{ conversation: Conversation }>('/api/conversations', { method: 'POST' });
      setState((previous) => previous && { ...previous, conversations: upsertConversation(previous.conversations, conversation) });
      selectConversation(conversation.id);
      setView('command');
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Không thể tạo cuộc trò chuyện.');
    }
  }, [selectConversation]);

  const handleRenameConversation = async (item: Conversation) => {
    const title = window.prompt('Tên cuộc trò chuyện', item.title)?.trim();
    if (!title || title === item.title) return;
    try {
      const { conversation } = await apiRequest<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      });
      setState((previous) => previous && { ...previous, conversations: upsertConversation(previous.conversations, conversation) });
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Không thể đổi tên cuộc trò chuyện.');
    }
  };

  const handleDeleteConversation = async (item: Conversation) => {
    if (!window.confirm(`Xóa cuộc trò chuyện "${item.title}" và toàn bộ tin nhắn trong đó?`)) return;
    try {
      await apiRequest(`/api/conversations/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      setState((previous) => previous && {
        ...previous,
        conversations: previous.conversations.filter((conversation) => conversation.id !== item.id),
      });
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Không thể xóa cuộc trò chuyện.');
    }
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

  const handleLoadOlderChat = useCallback(async () => {
    const request = chatRequest.current;
    if (!conversationId || chat?.id !== conversationId || !chat.messages.length ||
        chat.loadingOlder || request?.id !== conversationId || request.controller.signal.aborted) return;
    const { signal } = request.controller;
    setChat((previous) => previous && { ...previous, loadingOlder: true });
    try {
      const oldestId = chat.messages[0].id;
      const res = await loadChatPage(conversationId, signal, oldestId);
      if (signal.aborted) return;
      setChat((previous) => {
        if (previous?.id !== conversationId) return previous;
        const existingIds = new Set(previous.messages.map((message) => message.id));
        const older = res.messages.filter((message) => !existingIds.has(message.id));
        return { ...previous, messages: [...older, ...previous.messages], hasOlder: res.messages.length === CHAT_PAGE_SIZE };
      });
    } catch (error: unknown) {
      if (!signal.aborted) {
        setActionError(error instanceof Error ? error.message : 'Không thể tải tin nhắn cũ.');
      }
    } finally {
      if (!signal.aborted) setChat((previous) => previous?.id === conversationId ? { ...previous, loadingOlder: false } : previous);
    }
  }, [chat, conversationId]);

  const handleFindOlderUserMessage = async (before: string) => {
    const request = chatRequest.current;
    if (!conversationId || request?.id !== conversationId) return;
    const { signal } = request.controller;
    try {
      while (!signal.aborted) {
        const { messages } = await loadChatPage(conversationId, signal, before);
        if (signal.aborted) return;
        const latestUser = messages.reverse().find((message) => message.role === 'user');
        if (latestUser || messages.length < CHAT_PAGE_SIZE) return latestUser;
        before = messages[messages.length - 1].id;
      }
    } catch (error: unknown) {
      if (!signal.aborted) setActionError(error instanceof Error ? error.message : 'Không thể tải tin nhắn cũ.');
    }
  };

  useEffect(() => {
    if (!searchTarget || searchTarget.conversationId !== conversationId || chat?.id !== conversationId ||
        !chat?.hasOlder || chat.loadingOlder || actionError || chat.messages.length >= CHAT_PAGE_SIZE * 5 ||
        chat.messages[0]?.createdAt < searchTarget.createdAt ||
        chat.messages.some((message) => message.id === searchTarget.messageId)) return;
    void handleLoadOlderChat();
  }, [actionError, chat, conversationId, handleLoadOlderChat, searchTarget]);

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

  const handleKillTask = useCallback(async (taskId: string) => {
    try {
      setActionError(null);
      await apiRequest(`/api/tasks/${taskId}/kill`, { method: 'POST' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Không thể dừng tác vụ.';
      setActionError(msg);
      window.setTimeout(() => setActionError((cur) => (cur === msg ? null : cur)), 5000);
      throw err;
    }
  }, []);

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

  const ready = Boolean(state);
  const runningLeadId = state?.tasks.find((task) =>
    task.id.startsWith('lead_chat_') && task.status === 'running' &&
    (task.conversationId ?? DEFAULT_CONVERSATION_ID) === conversationId,
  )?.id;

  useEffect(() => {
    if (!ready) return;
    const handleShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      if (target instanceof HTMLElement && !target.matches('[data-chat-composer]') &&
          (target.matches('input, textarea, select') || target.isContentEditable)) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;

      const key = event.key.toLowerCase();
      if (key === 'escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (shortcutsOpen) {
          event.preventDefault();
          setShortcutsOpen(false);
        } else if (runningLeadId) {
          event.preventDefault();
          void handleKillTask(runningLeadId).catch(() => {});
        }
        return;
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (key === 'o' && event.shiftKey) {
        event.preventDefault();
        setShortcutsOpen(false);
        void handleCreateConversation();
      } else if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        setShortcutsOpen(false);
        setSearchOpen(true);
      } else if (key === '/' && !event.shiftKey) {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [ready, handleCreateConversation, handleKillTask, runningLeadId, shortcutsOpen]);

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

  const selectedTask = state.tasks.find((t) => t.id === selectedTaskId) ??
    (requestedDiff?.taskId === selectedTaskId ? null : state.tasks[0] ?? null);
  const pendingApprovals = state.approvals.filter((a) => a.status === 'pending');
  const mobileDiffTask = mobileDiffOpen ? state.tasks.find((task) => task.id === requestedDiff?.taskId) : undefined;
  const diffTasks = mobileView === 'diff' ? state.tasks
    .filter((task) => !task.id.startsWith('lead_chat_') && (task.worktreePath || task.branchName || task.diffText.trim()))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) : [];
  const activeTaskCount = state.tasks.filter(
    (t) => t.status === 'running' || t.status === 'fixing' || t.status === 'reviewing' || t.status === 'queued',
  ).length;
  const activeChat = chat?.id === conversationId ? chat : undefined;
  const chatSearchTarget = searchTarget?.conversationId === conversationId ? searchTarget : undefined;
  const chatTasks = state.tasks.filter((task) => (task.conversationId ?? DEFAULT_CONVERSATION_ID) === conversationId);
  const chatApprovals = state.approvals.filter((approval) => (approval.conversationId ?? DEFAULT_CONVERSATION_ID) === conversationId);
  const conversationList = conversationId && (
    <ConversationList
      conversations={conversations}
      selectedId={conversationId}
      onSelect={selectConversation}
      onCreate={handleCreateConversation}
      onSearch={() => {
        setConversationsOpen(false);
        setSearchOpen(true);
      }}
      onRename={handleRenameConversation}
      onDelete={handleDeleteConversation}
    />
  );

  return (
    <div className="h-full flex flex-col bg-hub-bg text-zinc-100 overflow-hidden">
      {searchOpen && <ChatSearchDialog onClose={() => setSearchOpen(false)} onSelect={selectSearchMatch} />}
      {conversationsOpen && (
        <dialog
          id="mobile-conversations"
          ref={conversationsDrawerRef}
          aria-label="Cuộc trò chuyện"
          onCancel={(event) => {
            event.preventDefault();
            setConversationsOpen(false);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setConversationsOpen(false);
          }}
          className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent p-0 text-slate-100 backdrop:bg-black/60"
        >
          <div className="conversation-drawer flex h-full w-[calc(100%-3rem)] max-w-xs flex-col border-r border-hub-border bg-hub-panel shadow-xl">
            <div className="pwa-safe-top flex shrink-0 justify-end border-b border-hub-border px-2 pt-[env(safe-area-inset-top)]">
              <button type="button" aria-label="Đóng danh sách cuộc trò chuyện" onClick={() => setConversationsOpen(false)} className="grid size-11 place-items-center rounded-lg text-slate-400 hover:text-white focus-visible:outline-sky-400">
                <X aria-hidden="true" className="size-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {actionError && <p role="alert" className="mb-2 break-words text-xs text-rose-300">{actionError}</p>}
              {conversationList}
            </div>
          </div>
        </dialog>
      )}
      {/* Slim Linear Top Bar with iOS Standalone Safe-Area Top Inset */}
      <header className={`pwa-safe-top pt-[env(safe-area-inset-top)] border-b border-hub-border bg-hub-panel shrink-0 ${mobileDiffOpen ? 'max-md:border-0' : ''}`}>
        <div className={`h-11 px-2.5 sm:px-3.5 items-center justify-between gap-1.5 ${mobileDiffOpen ? 'hidden md:flex' : 'flex'}`}>
        <div className="flex items-center gap-2 min-w-0">
          {view === 'command' && mobileView === 'chat' && (
            <button
              type="button"
              aria-label="Mở danh sách cuộc trò chuyện"
              aria-haspopup="dialog"
              aria-expanded={conversationsOpen}
              aria-controls={conversationsOpen ? 'mobile-conversations' : undefined}
              onClick={() => setConversationsOpen(true)}
              className="-ml-1.5 grid size-11 shrink-0 place-items-center rounded-lg text-slate-300 hover:bg-hub-card focus-visible:outline-sky-400 md:hidden"
            >
              <Menu aria-hidden="true" className="size-5" />
            </button>
          )}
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
          <div className={`w-6 h-6 rounded-lg bg-gradient-to-br from-sky-500 to-emerald-500 items-center justify-center shrink-0 ${view === 'command' && mobileView === 'chat' ? 'hidden md:flex' : 'flex'}`}>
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
              onClick={() => openMobileTasks()}
              className="md:hidden inline-flex min-h-11 items-center text-sky-300 text-[11px] font-medium shrink-0 rounded focus-visible:outline-sky-400"
              title="Xem tác vụ đang chạy"
            >
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                {activeTaskCount} chạy
              </span>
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

          <div className={`relative ${shortcutsOpen ? '' : 'hidden md:block'}`}>
            <button
              type="button"
              onClick={() => setShortcutsOpen((open) => !open)}
              aria-expanded={shortcutsOpen}
              aria-controls={shortcutsOpen ? 'keyboard-shortcuts' : undefined}
              aria-label="Phím tắt"
              title={`Phím tắt (${shortcutModifier}+/)`}
              className="p-1.5 rounded-lg border border-hub-border bg-hub-bg/80 text-zinc-400 hover:text-sky-300"
            >
              <Keyboard aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
            {shortcutsOpen && (
              <div id="keyboard-shortcuts" className="absolute right-0 top-full z-40 mt-2 w-max rounded-xl border border-hub-border bg-hub-panel p-3 text-xs text-zinc-300 shadow-xl">
                <p className="mb-2 font-semibold text-zinc-100">Phím tắt</p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
                  <dt><kbd>{shortcutModifier}+Shift+O</kbd></dt><dd>Chat mới</dd>
                  <dt><kbd>{shortcutModifier}+K</kbd></dt><dd>Tìm tin nhắn</dd>
                  <dt><kbd>{shortcutModifier}+/</kbd></dt><dd>Mở hoặc đóng phím tắt</dd>
                  <dt><kbd>Esc</kbd></dt><dd>Đóng bảng này hoặc dừng lượt Lead</dd>
                  <dt><kbd>↑</kbd></dt><dd>Sửa tin nhắn gần nhất khi ô soạn trống</dd>
                  <dt><kbd>Enter</kbd></dt><dd>Gửi tin nhắn</dd>
                  <dt><kbd>Shift + Enter</kbd></dt><dd>Xuống dòng</dd>
                </dl>
              </div>
            )}
          </div>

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
            if (window.innerWidth < 768) {
              openMobileTasks(id);
            } else {
              setSelectedTaskId(id);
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
                  quotaHeadingRef={quotaHeadingRef}
                >
                  {conversationList}
                </LeftSidebar>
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

              {conversationId && <CenterChat
                key={conversationId}
                conversationId={conversationId}
                settings={state.settings}
                profiles={state.profiles}
                snapshots={state.snapshots}
                skills={state.skills ?? []}
                messages={activeChat?.messages ?? []}
                searchTarget={chatSearchTarget}
                approvals={chatApprovals}
                tasks={chatTasks}
                hasOlderChat={activeChat?.hasOlder}
                loadingOlderChat={activeChat?.loadingOlder}
                onLoadOlderChat={handleLoadOlderChat}
                onFindOlderUserMessage={handleFindOlderUserMessage}
                onSendChat={handleSendChat}
                onCreateProject={handleCreateProject}
                onSelectProject={handleSelectProject}
                onUpdateSettings={handleUpdateSettings}
                onResolveApproval={handleResolveApproval}
                onOpenQuota={openDesktopQuota}
                onSelectTask={(id, tab) => {
                  setSelectedTaskId(id);
                  setRequestedDiff(tab === 'diff' ? { taskId: id } : undefined);
                  if (!rightPanelOpen) setRightPanelOpen(true);
                }}
              />}

              {rightPanelOpen ? (
                <RightInspector
                  task={selectedTask}
                  requestedDiff={requestedDiff}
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
              {mobileView === 'chat' && conversationId && (
                <CenterChat
                  key={conversationId}
                  conversationId={conversationId}
                  settings={state.settings}
                  profiles={state.profiles}
                  snapshots={state.snapshots}
                  skills={state.skills ?? []}
                  messages={activeChat?.messages ?? []}
                  searchTarget={chatSearchTarget}
                  approvals={chatApprovals}
                  tasks={chatTasks}
                  hasOlderChat={activeChat?.hasOlder}
                  loadingOlderChat={activeChat?.loadingOlder}
                  onLoadOlderChat={handleLoadOlderChat}
                  onFindOlderUserMessage={handleFindOlderUserMessage}
                  onSendChat={handleSendChat}
                  onCreateProject={handleCreateProject}
                  onSelectProject={handleSelectProject}
                  onUpdateSettings={handleUpdateSettings}
                  onResolveApproval={handleResolveApproval}
                  onOpenQuota={() => setMobileView('quota')}
                  onSelectTask={(id, tab) => {
                    if (tab === 'diff') openMobileDiff(id);
                    else openMobileTasks(id);
                  }}
                />
              )}

              {mobileView === 'quota' && (
                <LeftSidebar
                  settings={state.settings}
                  profiles={state.profiles}
                  snapshots={state.snapshots}
                  tasks={state.tasks}
                  selectedTaskId={selectedTask?.id ?? null}
                  onSelectTask={openMobileTasks}
                  onRefreshQuota={handleRefreshQuota}
                  onUpdateSettings={handleUpdateSettings}
                  hideTasks
                />
              )}

              {mobileView === 'diff' && (
                <div className="h-full overflow-x-hidden overflow-y-auto p-3 space-y-4">
                  {pendingApprovals.length > 0 && (
                    <section className="space-y-2" aria-labelledby="mobile-approvals-title">
                      <h2 id="mobile-approvals-title" className="text-sm font-semibold">Yêu cầu phê duyệt ({pendingApprovals.length})</h2>
                      {pendingApprovals.map((approval) => (
                        <ApprovalCard key={approval.id} approval={approval} onResolve={async (id, decision) => {
                          setActionError(null);
                          try {
                            await handleResolveApproval(id, decision);
                          } catch (error: unknown) {
                            setActionError(error instanceof Error ? error.message : 'Không thể xử lý yêu cầu phê duyệt.');
                          }
                        }} />
                      ))}
                    </section>
                  )}
                  <section className="space-y-2" aria-labelledby="mobile-diff-title">
                    <h2 id="mobile-diff-title" className="text-sm font-semibold">Thay đổi mã nguồn</h2>
                    {diffTasks.length === 0 ? (
                      <p className="text-xs text-slate-400">Chưa có tác vụ nào có thay đổi hoặc worktree.</p>
                    ) : (
                      <ul className="space-y-1">
                        {diffTasks.map((task) => {
                          const telemetry = deriveTaskTelemetry(task, Date.now());
                          return (
                            <li key={task.id}>
                              <button
                                type="button"
                                onClick={() => openMobileDiff(task.id)}
                                className="flex min-h-11 w-full items-center gap-2.5 rounded-lg border border-hub-border bg-hub-panel px-2.5 py-2 text-left hover:bg-hub-card focus-visible:outline-sky-400"
                              >
                                <AgentAvatar agentId={task.executorAgentId} mood={telemetry.mood} size="sm" role="exec" />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-sm font-medium">{task.title}</span>
                                  <span className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-slate-400">
                                    <span className="max-w-full truncate">{task.executorAgentId}</span>
                                    <time dateTime={task.updatedAt}>{formatRelativeTime(task.updatedAt)}</time>
                                  </span>
                                </span>
                                <span className="shrink-0 rounded border border-hub-border bg-hub-card px-1.5 py-0.5 text-[11px] text-slate-300">
                                  {task.status === 'rejected' ? 'Đã từ chối' : telemetry.label}
                                </span>
                                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-slate-400" />
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                  <button type="button" onClick={() => openMobileTasks()} className="inline-flex min-h-11 items-center rounded px-2 text-sm text-sky-400 hover:bg-hub-card focus-visible:outline-sky-400">
                    Tất cả tác vụ
                  </button>
                </div>
              )}

              {(mobileView === 'all-tasks' || mobileDiffOpen) && (
                <div className={`flex h-full min-w-0 flex-col ${mobileDiffOpen ? 'pb-[env(safe-area-inset-bottom)]' : ''}`}>
                  <div className="flex shrink-0 items-center gap-2 border-b border-hub-border bg-hub-panel px-2">
                    <button
                      type="button"
                      aria-label="Quay lại danh sách Diff"
                      onClick={() => {
                        setRequestedDiff(undefined);
                        setMobileView('diff');
                      }}
                      className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded px-2 text-sm text-sky-400 hover:bg-hub-card focus-visible:outline-sky-400"
                    >
                      <ArrowLeft aria-hidden="true" className="size-4" /> Diff
                    </button>
                    <h2 className="truncate text-sm font-semibold">{mobileDiffOpen ? mobileDiffTask?.title : 'Tất cả tác vụ'}</h2>
                  </div>
                  <div className="min-h-0 flex-1">
                    {mobileDiffOpen && !mobileDiffTask ? (
                      <p role="status" className="p-3 text-sm text-slate-400">{actionError ? 'Không thể mở Diff.' : 'Đang tải tác vụ…'}</p>
                    ) : (
                      <RightInspector
                        key={mobileView}
                        task={mobileDiffOpen ? mobileDiffTask ?? null : selectedTask}
                        requestedDiff={mobileDiffOpen ? requestedDiff : undefined}
                        diffOnly={mobileDiffOpen}
                        tasks={state.tasks}
                        snapshots={state.snapshots}
                        onSelectTask={mobileDiffOpen ? undefined : setSelectedTaskId}
                        onKillTask={handleKillTask}
                        onRefreshDiff={handleRefreshDiff}
                        onAskCritic={handleAskCritic}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {view === 'command' && !mobileDiffOpen && (
        <MobileNav
          activeTab={mobileView === 'all-tasks' || mobileView === 'task-diff' ? 'diff' : mobileView}
          pendingApprovalCount={pendingApprovals.length}
          onSelect={setMobileView}
        />
      )}
    </div>
  );
};
