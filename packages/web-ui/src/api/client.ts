import {
  AgentProfile,
  ApprovalRequest,
  ChatAttachment,
  ChatMessage,
  Conversation,
  DiffFileSummary,
  HubSettings,
  PairedDevice,
  QuotaDelta,
  QuotaSnapshot,
  TaskRecord,
  WsEvent,
} from '@agenthub/shared';

const TOKEN_KEY = 'agenthub_remote_jwt';
const REFRESH_TOKEN_KEY = 'agenthub_remote_refresh_token';
const SHELL_TOKEN_KEY = 'agenthub_shell_jwt';

let cachedTauriAdminToken: string | null = null;
let cachedTauriApiBase: string | null = null;
let inflightRefresh: Promise<string | null> | null = null;

interface TauriWindow extends Window {
  __TAURI_INTERNALS__?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  __TAURI__?: {
    core?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };
}

export interface BootstrapState {
  settings: HubSettings;
  canManageWorktrees: boolean;
  profiles: AgentProfile[];
  snapshots: Record<string, QuotaSnapshot>;
  tasks: TaskRecord[];
  approvals: ApprovalRequest[];
  chat: ChatMessage[];
  conversations: Conversation[];
  devices: PairedDevice[];
  hasShellPin: boolean;
  deltas: QuotaDelta[];
  skills?: Array<{ name: string; description: string }>;
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as TauriWindow;
  return Boolean(w.__TAURI_INTERNALS__?.invoke || w.__TAURI__?.core?.invoke);
}

export async function loadTauriApiBase(): Promise<string> {
  if (!isTauriEnvironment()) return '';
  if (cachedTauriApiBase) return cachedTauriApiBase;
  const w = window as TauriWindow;
  const invoke = w.__TAURI_INTERNALS__?.invoke ?? w.__TAURI__?.core?.invoke;
  if (invoke) {
    try {
      const base = await invoke<string>('get_api_base');
      if (typeof base === 'string' && base.trim()) {
        cachedTauriApiBase = base.trim().replace(/\/+$/, '');
        return cachedTauriApiBase;
      }
    } catch {
      // Fall back to default loopback daemon port
    }
  }
  return 'http://127.0.0.1:4789';
}

export async function resolveApiUrl(path: string): Promise<string> {
  if (/^https?:\/\//i.test(path)) return path;
  if (!isTauriEnvironment()) return path;
  const base = await loadTauriApiBase();
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function loadTauriAdminToken(): Promise<string | null> {
  if (cachedTauriAdminToken) return cachedTauriAdminToken;
  if (!isTauriEnvironment()) return null;
  const w = window as TauriWindow;
  const invoke = w.__TAURI_INTERNALS__?.invoke ?? w.__TAURI__?.core?.invoke;
  if (!invoke) return null;
  try {
    const token = await invoke<string>('get_local_admin_token');
    if (typeof token === 'string' && token.trim()) {
      cachedTauriAdminToken = token.trim();
      return cachedTauriAdminToken;
    }
  } catch {
    // Daemon may still be starting; caller can retry
  }
  return null;
}

export function getRemoteToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setRemoteToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function getRefreshToken(): string | null {
  return localStorage.getItem(REFRESH_TOKEN_KEY);
}

export function setRefreshToken(token: string | null): void {
  if (token) localStorage.setItem(REFRESH_TOKEN_KEY, token);
  else localStorage.removeItem(REFRESH_TOKEN_KEY);
}

export function clearRemoteSession(): void {
  setRemoteToken(null);
  setRefreshToken(null);
  setShellToken(null);
}

export async function getActiveAuthToken(): Promise<string | null> {
  const tauriToken = await loadTauriAdminToken();
  if (tauriToken) return tauriToken;
  return getRemoteToken();
}

export function getShellToken(): string | null {
  return sessionStorage.getItem(SHELL_TOKEN_KEY);
}

export function setShellToken(token: string | null): void {
  if (token) sessionStorage.setItem(SHELL_TOKEN_KEY, token);
  else sessionStorage.removeItem(SHELL_TOKEN_KEY);
}

async function tryRefreshRemoteToken(): Promise<string | null> {
  if (isTauriEnvironment()) return null;
  const refreshToken = getRefreshToken();
  if (!refreshToken) return null;

  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = (async () => {
    try {
      const res = await fetch('/api/remote/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        refreshToken?: string;
        code?: string;
      };
      if (!res.ok || !data.token) {
        clearRemoteSession();
        return null;
      }
      setRemoteToken(data.token);
      if (data.refreshToken) {
        setRefreshToken(data.refreshToken);
      }
      return data.token;
    } catch {
      return null;
    } finally {
      inflightRefresh = null;
    }
  })();

  return inflightRefresh;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  allowRefresh = true,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  const token = await getActiveAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const shellToken = getShellToken();
  if (shellToken) headers['x-shell-token'] = shellToken;

  const url = await resolveApiUrl(path);
  const res = await fetch(url, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
    requiresShellPin?: boolean;
  };

  if (
    res.status === 401 &&
    allowRefresh &&
    path !== '/api/remote/refresh' &&
    path !== '/api/remote/pair' &&
    !isTauriEnvironment() &&
    getRefreshToken()
  ) {
    const newToken = await tryRefreshRemoteToken();
    if (newToken) {
      return apiRequest<T>(path, options, false);
    }
  }

  if (!res.ok) {
    if (res.status === 401 && data.code === 'REPAIR_REQUIRED') {
      clearRemoteSession();
    }
    const err = new Error(
      data.error ||
        (data.code === 'REPAIR_REQUIRED'
          ? 'Phiên đăng nhập từ xa đã hết hạn. Vui lòng quét lại mã QR mới để ghép nối.'
          : `HTTP ${res.status}`),
    ) as Error & {
      status?: number;
      code?: string;
      requiresShellPin?: boolean;
    };
    err.status = res.status;
    err.code = data.code;
    err.requiresShellPin = data.requiresShellPin;
    throw err;
  }
  return data;
}

export async function loadTaskDiffFiles(taskId: string, signal?: AbortSignal) {
  const result = await apiRequest<{
    files?: DiffFileSummary[];
    worktreeCleaned?: boolean;
    message?: string;
    [index: number]: DiffFileSummary;
  }>(
    `/api/tasks/${encodeURIComponent(taskId)}/diff/files`,
    { signal },
  );
  // The daemon spreads the file array into the response alongside taskId.
  const files = result.files ?? Object.keys(result).filter((key) => /^\d+$/.test(key)).map((key) => result[Number(key)]);
  return { files, worktreeCleaned: result.worktreeCleaned ?? false, message: result.message };
}

export async function uploadMediaFile(file: File, allowRefresh = true): Promise<ChatAttachment> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'x-file-name': encodeURIComponent(file.name || 'file.bin'),
    'x-file-mime': file.type || 'application/octet-stream',
  };
  const token = await getActiveAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const url = await resolveApiUrl('/api/media/upload');
  const res = await fetch(url, { method: 'POST', headers, body: file });
  const data = (await res.json().catch(() => ({}))) as {
    attachment?: ChatAttachment;
    error?: string;
  };
  if (res.status === 401 && allowRefresh && !isTauriEnvironment() && getRefreshToken()) {
    const nextToken = await tryRefreshRemoteToken();
    if (nextToken) return uploadMediaFile(file, false);
  }
  if (!res.ok || !data.attachment) {
    throw new Error(data.error || `Tải tệp thất bại (HTTP ${res.status})`);
  }
  return data.attachment;
}

export async function fetchAuthorizedMediaBlob(
  mediaUrl: string,
  allowRefresh = true,
): Promise<Blob> {
  const headers: Record<string, string> = {};
  const token = await getActiveAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const url = await resolveApiUrl(mediaUrl);
  const res = await fetch(url, { headers });
  if (res.status === 401 && allowRefresh && !isTauriEnvironment() && getRefreshToken()) {
    const nextToken = await tryRefreshRemoteToken();
    if (nextToken) return fetchAuthorizedMediaBlob(mediaUrl, false);
  }
  if (!res.ok) {
    throw new Error(`Không thể tải tệp (HTTP ${res.status})`);
  }
  return res.blob();
}

export function connectWebSocket(
  onEvent: (event: WsEvent) => void,
  onStatus: (connected: boolean) => void,
  onResyncRequired?: () => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let timer: number | null = null;
  let attempt = 0;
  let lastSeq = 0;

  const scheduleReconnect = () => {
    if (closed) return;
    if (timer !== null) window.clearTimeout(timer);
    const exp = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
    const jitter = 0.7 + Math.random() * 0.6;
    attempt += 1;
    timer = window.setTimeout(() => void connect(), Math.round(exp * jitter));
  };

  const reconnectNow = () => {
    if (closed) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    attempt = 0;
    void connect();
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      reconnectNow();
    }
  };

  const onOnline = () => {
    reconnectNow();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
  }

  const connect = async () => {
    if (closed) return;
    const token = await getActiveAuthToken();
    if (!token) {
      onStatus(false);
      scheduleReconnect();
      return;
    }

    let ticket: string;
    try {
      const res = await apiRequest<{ ticket: string }>('/api/ws-ticket', { method: 'POST' });
      ticket = res.ticket;
    } catch {
      onStatus(false);
      scheduleReconnect();
      return;
    }

    if (closed) return;
    let wsUrl: string;
    const seqQuery = lastSeq > 0 ? `?lastSeq=${lastSeq}` : '';
    if (isTauriEnvironment()) {
      const apiBase = await loadTauriApiBase();
      const parsed = new URL(apiBase);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${wsProto}//${parsed.host}/ws${seqQuery}`;
    } else {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${proto}//${window.location.host}/ws${seqQuery}`;
    }
    ws = new WebSocket(wsUrl, [
      'agenthub-v1',
      `agenthub-ticket.${ticket}`,
    ]);

    ws.onopen = () => {
      attempt = 0;
      onStatus(true);
    };
    ws.onclose = () => {
      ws = null;
      onStatus(false);
      scheduleReconnect();
    };
    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsEvent;
        if (typeof parsed.seq === 'number' && parsed.seq > lastSeq) {
          lastSeq = parsed.seq;
        }
        if (parsed.type === 'resync_required') {
          if (typeof parsed.seq === 'number') lastSeq = parsed.seq;
          onResyncRequired?.();
          return;
        }
        onEvent(parsed);
      } catch {
        // ignore malformed frame
      }
    };
  };

  void connect();

  return () => {
    closed = true;
    if (timer !== null) window.clearTimeout(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
    }
    ws?.close();
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

interface IosNativeWindow extends Window {
  __AGENTHUB_IOS_NATIVE__?: boolean;
  __agenthubIosNotifyPermission?: (granted: boolean) => void;
  webkit?: {
    messageHandlers?: {
      agenthubNative?: {
        postMessage: (payload: Record<string, unknown>) => void;
      };
    };
  };
}

export function isIosNativeBridgeAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as IosNativeWindow;
  return Boolean(w.__AGENTHUB_IOS_NATIVE__ && w.webkit?.messageHandlers?.agenthubNative);
}

export function syncIosNativeAuth(): void {
  if (!isIosNativeBridgeAvailable()) return;
  const w = window as IosNativeWindow;
  const token = getRemoteToken();
  w.webkit?.messageHandlers?.agenthubNative?.postMessage({
    action: 'syncAuth',
    serverUrl: window.location.origin,
    token: token || '',
  });
}

export function sendIosNativeNotification(title: string, body: string, id?: string): boolean {
  if (!isIosNativeBridgeAvailable()) return false;
  const w = window as IosNativeWindow;
  w.webkit?.messageHandlers?.agenthubNative?.postMessage({
    action: 'notify',
    title,
    body,
    ...(id ? { id } : {}),
  });
  return true;
}

export async function subscribeToWebPush(): Promise<string> {
  if (isIosNativeBridgeAvailable()) {
    const w = window as IosNativeWindow;
    syncIosNativeAuth();
    const granted = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(true), 4000);
      w.__agenthubIosNotifyPermission = (ok: boolean) => {
        window.clearTimeout(timer);
        resolve(ok);
      };
      w.webkit?.messageHandlers?.agenthubNative?.postMessage({ action: 'requestPermission' });
    });
    if (!granted) {
      throw new Error('Bạn chưa cấp quyền Thông báo cho app AgentHub trong Cài đặt iPhone.');
    }
    sendIosNativeNotification(
      'AgentHub iOS',
      'Đã bật thông báo trực tiếp trên app AgentHub (thẻ duyệt mới & tác vụ hoàn tất).',
      'ios-push-enabled',
    );
    return 'Đã bật thông báo trực tiếp trên app iOS AgentHub!';
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    const ua = navigator.userAgent || '';
    const isIos = /iPhone|iPad|iPod/i.test(ua);
    const isIosWebView = isIos && !/Safari/i.test(ua);
    if (isIosWebView) {
      throw new Error(
        'Bản IPA hiện tại là bản cũ chưa có cầu nối thông báo gốc. Hãy cài bản AgentHub-unsigned.ipa mới nhất (hoặc mở bằng Safari → Thêm vào Màn hình chính).',
      );
    }
    throw new Error(
      'Trình duyệt chưa hỗ trợ Web Push (trên iOS 16.4+, hãy mở bằng Safari → Chia sẻ → "Thêm vào Màn hình chính" rồi mở từ icon ngoài màn hình chính).',
    );
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    throw new Error('Bạn chưa cấp quyền thông báo cho AgentHub.');
  }
  let reg = await navigator.serviceWorker.getRegistration('/sw.js');
  if (!reg) {
    reg = await navigator.serviceWorker.register('/sw.js');
  }
  const readyReg = await navigator.serviceWorker.ready;
  const { publicKey } = await apiRequest<{ publicKey: string }>('/api/push/vapid-public-key');
  const existingSub = await readyReg.pushManager.getSubscription();
  const sub =
    existingSub ??
    (await readyReg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
    }));
  const json = sub.toJSON();
  await apiRequest('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      endpoint: json.endpoint,
      keys: json.keys,
    }),
  });
  return 'Đã bật thông báo đẩy (Web Push) cho thẻ duyệt mới & tác vụ hoàn tất.';
}
