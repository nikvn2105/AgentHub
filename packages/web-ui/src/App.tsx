import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ChevronDown,
  Cpu,
  Ellipsis,
  FolderGit2,
  ListTodo,
  Settings,
  Smartphone,
  OctagonAlert,
  BarChart3,
  Keyboard,
  PanelLeftClose,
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
  syncIosNativeAuth,
} from './api/client';
import { QuotaChip, QuotaPanel } from './components/QuotaPanel';
import { ProjectSwitcher } from './components/ProjectSwitcher';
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
type HeaderPanel = 'menu' | 'projects' | 'shortcuts';

const desktopLayout = '(min-width: 768px)';
const headerPanelTitles: Record<HeaderPanel, string> = {
  menu: 'Tùy chọn',
  projects: 'Repos / dự án',
  shortcuts: 'Phím tắt',
};
const menuItemClass = 'flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-slate-200 hover:bg-hub-card focus-visible:outline-sky-400 md:min-h-9';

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
  const [headerPanel, setHeaderPanel] = useState<HeaderPanel | null>(null);
  const headerDialogRef = useRef<HTMLDialogElement>(null);
  const headerDialogOpen = headerPanel !== null;
  const [searchTarget, setSearchTarget] = useState<ChatSearchMatch>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [requestedTask, setRequestedTask] = useState<{ taskId: string; tab: 'stream' | 'diff' }>();
  const [taskListRequest, setTaskListRequest] = useState(0);
  const [view, setView] = useState<TopView>('command');
  const [mobileView, setMobileView] = useState<MobileView>('chat');
  const [conversationsOpen, setConversationsOpen] = useState(false);
  const conversationsDrawerRef = useRef<HTMLDialogElement>(null);
  const mobileDiffOpen = view === 'command' && mobileView === 'task-diff';
  const [wsConnected, setWsConnected] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [leftPanelOpen, setLeftPanelOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agenthub_left_open') !== '0';
    } catch {
      return true;
    }
  });
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agenthub_right_open') === '1';
    } catch {
      return false;
    }
  });

  const [quotaExpanded, setQuotaExpanded] = useState(false);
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

  useEffect(() => {
    try {
      localStorage.setItem('agenthub_right_open', rightPanelOpen ? '1' : '0');
    } catch {
      // ignore storage error
    }
  }, [rightPanelOpen]);

  const openQuota = () => {
    setView('command');
    if (window.matchMedia(desktopLayout).matches) {
      if (!leftPanelOpen) toggleLeftPanel();
      setQuotaExpanded(true);
    } else {
      setMobileView('quota');
    }
  };

  const [manualPairCode, setManualPairCode] = useState('');
  const [killSwitchArmed, setKillSwitchArmed] = useState(false);
  const [killHoldProgress, setKillHoldProgress] = useState(0);
  const killHoldTimerRef = useRef<number | null>(null);
  const killArmTimerRef = useRef<number | null>(null);
  const knownTaskIdsRef = useRef<Set<string>>(new Set());
  const taskStatusMapRef = useRef<Map<string, string>>(new Map());

  useLayoutEffect(() => {
    if (!headerDialogOpen) return;
    const dialog = headerDialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [headerDialogOpen]);

  useLayoutEffect(() => {
    const dialog = headerDialogRef.current;
    if (dialog?.open && !dialog.contains(document.activeElement)) {
      dialog.querySelector('button')?.focus();
    }
  }, [headerPanel]);

  useLayoutEffect(() => {
    if (!conversationsOpen) return;
    const drawer = conversationsDrawerRef.current!;
    const previousFocus = document.activeElement;
    const desktop = window.matchMedia(desktopLayout);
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

  const requestedTaskId = requestedTask?.tab === 'diff' ? requestedTask.taskId : undefined;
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
  }, [hasRequestedTask, requestedTask, requestedTaskId]);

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
            (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'review_needed')
          ) {
            const label = ev.task.status === 'review_needed' ? 'Cần xem lại' : ev.task.status === 'completed' ? 'Hoàn tất' : 'Gặp lỗi';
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
      'criticSkipTrivial',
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

  const handleRefreshQuota = async () => {
    await apiRequest('/api/quota/refresh', { method: 'POST' });
    await loadState();
  };

  const handleSendChat = async (
    content: string,
    attachments?: ChatAttachment[],
    mode?: 'queue' | 'steer',
    voice?: boolean,
  ) => {
    if (!conversationId) return;
    try {
      return await apiRequest<{ leadMsg: ChatMessage; question?: ChatMessage }>('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ content, conversationId, attachments, mode, voice }),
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

  const selectTask = (id: string, tab: 'stream' | 'diff' = 'stream') => {
    setSelectedTaskId(id);
    setRequestedTask({ taskId: id, tab });
  };

  const openMobileDiff = (id: string) => {
    setActionError(null);
    selectTask(id, 'diff');
    setMobileView('task-diff');
  };

  const openMobileTasks = (id: string) => {
    selectTask(id);
    setMobileView('all-tasks');
  };

  const openDesktopTask = (id: string, tab?: 'stream' | 'diff') => {
    selectTask(id, tab);
    setRightPanelOpen(true);
  };

  const openAllTasks = () => {
    setView('command');
    setRequestedTask(undefined);
    setTaskListRequest((request) => request + 1);
    if (window.matchMedia(desktopLayout).matches) {
      setRightPanelOpen(true);
    } else {
      setMobileView('all-tasks');
    }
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

  const closeHeaderPanel = () => {
    if (killArmTimerRef.current !== null) window.clearTimeout(killArmTimerRef.current);
    setKillSwitchArmed(false);
    handleKillHoldCancel();
    setHeaderPanel(null);
  };

  const handleKillSwitch = async () => {
    closeHeaderPanel();
    try {
      await apiRequest('/api/kill-switch', { method: 'POST' });
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Không thể dừng tất cả tác vụ.');
    }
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

  const handleKillHoldStart = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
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
      const key = event.key.toLowerCase();
      if (key === '/' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
          headerPanel === 'shortcuts') {
        event.preventDefault();
        setHeaderPanel(null);
        return;
      }
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;

      if (key === 'escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (runningLeadId) {
          event.preventDefault();
          void handleKillTask(runningLeadId).catch(() => {});
        }
        return;
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (key === 'o' && event.shiftKey) {
        event.preventDefault();
        void handleCreateConversation();
      } else if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        setSearchOpen(true);
      } else if (key === '/' && !event.shiftKey && window.matchMedia(desktopLayout).matches) {
        event.preventDefault();
        setHeaderPanel('shortcuts');
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [ready, handleCreateConversation, handleKillTask, runningLeadId, headerPanel]);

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

  const selectedTask = state.tasks.find((task) => task.id === (requestedTask?.taskId ?? selectedTaskId)) ??
    (requestedTask?.tab === 'diff' ? null : state.tasks[0] ?? null);
  const pendingApprovals = state.approvals.filter((a) => a.status === 'pending');
  const mobileDiffTask = mobileDiffOpen && requestedTask?.tab === 'diff'
    ? state.tasks.find((task) => task.id === requestedTask.taskId)
    : undefined;
  const activeProjectName = state.settings.repos.find((repo) => repo.id === state.settings.activeRepoId)?.name ?? 'Chọn dự án';
  const diffTasks = mobileView === 'diff' ? state.tasks
    .filter((task) => !task.id.startsWith('lead_chat_') && (task.worktreePath || task.branchName || task.diffText.trim()))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) : [];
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
      <header className="pwa-safe-top shrink-0 border-b border-hub-border bg-hub-panel pt-[env(safe-area-inset-top)]">
        <div className="flex min-h-11 items-center gap-1.5 px-2.5 sm:px-3.5">
          <button
            type="button"
            aria-label={`Chuyển dự án · ${activeProjectName}`}
            aria-haspopup="dialog"
            onClick={() => setHeaderPanel('projects')}
            className="mr-auto flex min-h-11 min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-sm font-semibold hover:bg-hub-card focus-visible:outline-sky-400"
          >
            <span className="truncate">{activeProjectName}</span>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-slate-400" />
          </button>
          {state.settings.agentAdminMode && (
            <button
              type="button"
              aria-label="Mở cài đặt chế độ Admin"
              onClick={() => setView('settings')}
              className="inline-flex min-h-11 shrink-0 items-center rounded-lg focus-visible:outline-sky-400"
            >
              <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-xs font-semibold text-rose-300">
                Admin
              </span>
            </button>
          )}
          <QuotaChip profiles={state.profiles} snapshots={state.snapshots} onOpenQuota={openQuota} />
          <button
            type="button"
            aria-label="Mở menu tùy chọn"
            aria-haspopup="dialog"
            aria-expanded={headerPanel === 'menu'}
            onClick={() => setHeaderPanel('menu')}
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-200 hover:bg-hub-card focus-visible:outline-sky-400"
          >
            <Ellipsis aria-hidden="true" className="size-5" />
          </button>
        </div>
      </header>

      {headerPanel && (
        <dialog
          ref={headerDialogRef}
          aria-labelledby="header-panel-title"
          onCancel={(event) => {
            event.preventDefault();
            closeHeaderPanel();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeHeaderPanel();
          }}
          className={`fixed inset-x-0 bottom-0 top-auto m-0 max-h-[calc(var(--kb-h,var(--app-h,100dvh))-env(safe-area-inset-top)-0.5rem)] w-full max-w-none overflow-y-auto rounded-t-2xl border border-hub-border bg-hub-panel p-0 text-slate-100 shadow-xl backdrop:bg-black/60 md:inset-x-auto md:bottom-auto md:right-3 md:top-12 md:max-w-sm md:rounded-xl md:backdrop:bg-transparent ${headerPanel === 'menu' ? 'md:w-64' : ''}`}
        >
          <div className="p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            <div className="flex items-center justify-between gap-2 pl-3">
              <h2 id="header-panel-title" className="text-sm font-semibold">{headerPanelTitles[headerPanel]}</h2>
              <button
                type="button"
                aria-label="Đóng"
                onClick={closeHeaderPanel}
                className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-400 hover:bg-hub-card hover:text-white focus-visible:outline-sky-400 md:size-8"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            </div>
            {headerPanel === 'menu' && (
              <>
                <button type="button" className={menuItemClass} onClick={() => {
                  closeHeaderPanel();
                  openAllTasks();
                }}>
                  <ListTodo aria-hidden="true" className="size-4" /> Tất cả tác vụ
                </button>
                <button type="button" className={menuItemClass} onClick={() => setHeaderPanel('projects')}>
                  <FolderGit2 aria-hidden="true" className="size-4" /> Repos / dự án
                </button>
                <button type="button" className={menuItemClass} onClick={() => {
                  closeHeaderPanel();
                  setView('settings');
                }}>
                  <Settings aria-hidden="true" className="size-4" /> Cài đặt
                </button>
                <button type="button" className={menuItemClass} onClick={() => {
                  closeHeaderPanel();
                  setView('remote');
                }}>
                  <Smartphone aria-hidden="true" className="size-4" /> Ghép nối iPhone &amp; PIN
                </button>
                <button type="button" className={menuItemClass} onClick={() => {
                  closeHeaderPanel();
                  setView('insights');
                }}>
                  <BarChart3 aria-hidden="true" className="size-4" /> Lịch hẹn &amp; Thống kê
                </button>
                <button type="button" className={`${menuItemClass} max-md:hidden`} onClick={() => setHeaderPanel('shortcuts')}>
                  <Keyboard aria-hidden="true" className="size-4" /> Phím tắt
                </button>
                <button type="button" className={`${menuItemClass} md:hidden`} onClick={() => {
                  closeHeaderPanel();
                  setView('command');
                  setMobileView('chat');
                  setConversationsOpen(true);
                }}>
                  Cuộc trò chuyện
                </button>
                <div className="mt-1 border-t border-hub-border pt-1">
                  <button
                    type="button"
                    onClick={handleKillSwitchClick}
                    onPointerDown={handleKillHoldStart}
                    onPointerUp={handleKillHoldCancel}
                    onPointerLeave={handleKillHoldCancel}
                    onPointerCancel={handleKillHoldCancel}
                    onContextMenu={(event) => event.preventDefault()}
                    className={`flex min-h-11 w-full select-none items-center gap-2 rounded-lg px-3 text-left text-sm font-semibold text-rose-300 hover:bg-rose-500/15 focus-visible:outline-rose-400 md:min-h-9 ${killSwitchArmed ? 'bg-rose-500/20 ring-1 ring-rose-400' : ''}`}
                    title="Giữ 1 giây hoặc bấm 2 lần để dừng tất cả tác vụ"
                  >
                    <OctagonAlert aria-hidden="true" className="size-4 shrink-0" />
                    Kill Switch
                    {killHoldProgress > 0 ? ` · Giữ ${killHoldProgress}%` : killSwitchArmed ? ' · Bấm lại để dừng' : ''}
                  </button>
                </div>
              </>
            )}
            {headerPanel === 'projects' && (
              <ProjectSwitcher
                settings={state.settings}
                onSelectProject={(id) => {
                  closeHeaderPanel();
                  if (id !== state.settings.activeRepoId) void handleSelectProject(id);
                }}
                onUpdateSettings={handleUpdateSettings}
              />
            )}
            {headerPanel === 'shortcuts' && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 px-3 pb-3 text-xs text-slate-300">
                <dt><kbd>{shortcutModifier}+Shift+O</kbd></dt><dd>Chat mới</dd>
                <dt><kbd>{shortcutModifier}+K</kbd></dt><dd>Tìm tin nhắn</dd>
                <dt><kbd>{shortcutModifier}+/</kbd></dt><dd>Mở hoặc đóng phím tắt</dd>
                <dt><kbd>Esc</kbd></dt><dd>Đóng bảng này hoặc dừng lượt Lead</dd>
                <dt><kbd>↑</kbd></dt><dd>Sửa tin nhắn gần nhất khi ô soạn trống</dd>
                <dt><kbd>Enter</kbd></dt><dd>Gửi tin nhắn</dd>
                <dt><kbd>Shift + Enter</kbd></dt><dd>Xuống dòng</dd>
              </dl>
            )}
          </div>
        </dialog>
      )}

      {!wsConnected && (
        <p role="status" className="shrink-0 border-b border-rose-500/25 bg-rose-500/10 px-3 py-1 text-xs text-rose-300">
          Mất kết nối daemon
        </p>
      )}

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

      {view === 'command' && (
        <LiveAgentStrip
          tasks={state.tasks}
          snapshots={state.snapshots}
          selectedTaskId={selectedTask?.id ?? null}
          onSelectTask={(id) => {
            if (window.matchMedia(desktopLayout).matches) openDesktopTask(id);
            else openMobileTasks(id);
          }}
        />
      )}

      {/* Main Content */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {view !== 'command' && (
          <div className="shrink-0 border-b border-hub-border px-2">
            <button
              type="button"
              onClick={() => setView('command')}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm text-sky-400 hover:bg-hub-card focus-visible:outline-sky-400"
            >
              <ArrowLeft aria-hidden="true" className="size-4" /> Điều phối
            </button>
          </div>
        )}
        {view === 'insights' && <InsightsView settings={state.settings} />}

        {view === 'settings' && (
          <SettingsView
            settings={state.settings}
            canManageWorktrees={state.canManageWorktrees}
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
              className="hidden min-h-0 flex-1 overflow-hidden md:grid"
              style={{
                gridTemplateColumns: `${leftPanelOpen ? 'min(265px, 26vw)' : '40px'} minmax(0, 1fr) ${rightPanelOpen ? 'min(350px, 39vw)' : '40px'}`,
              }}
            >
              {leftPanelOpen ? (
                <aside className="flex min-h-0 flex-col border-r border-hub-border bg-hub-panel">
                  <div className="flex shrink-0 justify-end px-2 pt-1">
                    <button
                      type="button"
                      onClick={toggleLeftPanel}
                      aria-label="Thu gọn thanh bên trái"
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-hub-card hover:text-white focus-visible:outline-sky-400"
                    >
                      <PanelLeftClose aria-hidden="true" className="size-4" />
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">{conversationList}</div>
                  {quotaExpanded && (
                    <div className="max-h-[55%] overflow-y-auto border-t border-hub-border p-3">
                      <QuotaPanel
                        settings={state.settings}
                        profiles={state.profiles}
                        snapshots={state.snapshots}
                        onRefreshQuota={handleRefreshQuota}
                        onUpdateSettings={handleUpdateSettings}
                      />
                    </div>
                  )}
                  <div className="shrink-0 border-t border-hub-border p-2">
                    <QuotaChip
                      profiles={state.profiles}
                      snapshots={state.snapshots}
                      expanded={quotaExpanded}
                      onOpenQuota={() => setQuotaExpanded((open) => !open)}
                    />
                  </div>
                </aside>
              ) : (
                <aside className="flex flex-col items-center border-r border-hub-border bg-hub-panel py-2">
                  <button
                    type="button"
                    onClick={toggleLeftPanel}
                    aria-label="Mở thanh bên trái"
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-hub-card hover:text-white focus-visible:outline-sky-400"
                  >
                    <PanelLeftOpen aria-hidden="true" className="size-4" />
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
                onUpdateSettings={handleUpdateSettings}
                onResolveApproval={handleResolveApproval}
                onSelectTask={openDesktopTask}
              />}

              {rightPanelOpen ? (
                <RightInspector
                  task={selectedTask}
                  requestedTask={requestedTask}
                  taskListRequest={requestedTask ? 0 : taskListRequest}
                  tasks={state.tasks}
                  snapshots={state.snapshots}
                  onSelectTask={selectTask}
                  onKillTask={handleKillTask}
                  onRefreshDiff={handleRefreshDiff}
                  onAskCritic={handleAskCritic}
                  onCollapse={() => {
                    setRightPanelOpen(false);
                    setTaskListRequest(0);
                  }}
                />
              ) : (
                <aside className="flex flex-col items-center border-l border-hub-border bg-hub-panel py-2">
                  <button
                    type="button"
                    onClick={() => setRightPanelOpen(true)}
                    aria-label="Mở bảng Terminal / Git Diff"
                    title="Mở bảng Terminal / Git Diff"
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-hub-card hover:text-white focus-visible:outline-sky-400"
                  >
                    <PanelRightOpen aria-hidden="true" className="size-4" />
                  </button>
                </aside>
              )}
            </div>

            {/* Mobile-first PWA Layout */}
            <div className="min-h-0 flex-1 overflow-hidden md:hidden">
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
                  onUpdateSettings={handleUpdateSettings}
                  onResolveApproval={handleResolveApproval}
                  onSelectTask={(id, tab) => {
                    if (tab === 'diff') openMobileDiff(id);
                    else openMobileTasks(id);
                  }}
                />
              )}

              {mobileView === 'quota' && (
                <div className="h-full overflow-y-auto bg-hub-panel p-3">
                  <QuotaPanel
                    settings={state.settings}
                    profiles={state.profiles}
                    snapshots={state.snapshots}
                    onRefreshQuota={handleRefreshQuota}
                    onUpdateSettings={handleUpdateSettings}
                  />
                </div>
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
                </div>
              )}

              {(mobileView === 'all-tasks' || mobileDiffOpen) && (
                <div className={`flex h-full min-w-0 flex-col ${mobileDiffOpen ? 'pb-[env(safe-area-inset-bottom)]' : ''}`}>
                  <div className="flex shrink-0 items-center gap-2 border-b border-hub-border bg-hub-panel px-2">
                    <button
                      type="button"
                      aria-label="Quay lại danh sách Diff"
                      onClick={() => {
                        setRequestedTask(undefined);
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
                        requestedTask={requestedTask}
                        taskListRequest={requestedTask ? 0 : taskListRequest}
                        diffOnly={mobileDiffOpen}
                        tasks={state.tasks}
                        snapshots={state.snapshots}
                        onSelectTask={mobileDiffOpen ? undefined : selectTask}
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

      {!mobileDiffOpen && (
        <MobileNav
          activeTab={mobileView === 'all-tasks' || mobileView === 'task-diff' ? 'diff' : mobileView}
          pendingApprovalCount={pendingApprovals.length}
          onSelect={(tab) => {
            setView('command');
            setMobileView(tab);
          }}
        />
      )}
    </div>
  );
};
