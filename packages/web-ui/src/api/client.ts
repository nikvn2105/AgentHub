import {
  AgentProfile,
  ApprovalRequest,
  ChatMessage,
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
  profiles: AgentProfile[];
  snapshots: Record<string, QuotaSnapshot>;
  tasks: TaskRecord[];
  approvals: ApprovalRequest[];
  chat: ChatMessage[];
  devices: PairedDevice[];
  hasShellPin: boolean;
  deltas: QuotaDelta[];
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as TauriWindow;
  return Boolean(w.__TAURI_INTERNALS__?.invoke || w.__TAURI__?.core?.invoke);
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

  const res = await fetch(path, { ...options, headers });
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

export function connectWebSocket(
  onEvent: (event: WsEvent) => void,
  onStatus: (connected: boolean) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let timer: number | null = null;

  const connect = async () => {
    if (closed) return;
    const token = await getActiveAuthToken();
    if (!token) {
      onStatus(false);
      timer = window.setTimeout(() => void connect(), 2500);
      return;
    }

    let ticket: string;
    try {
      const res = await apiRequest<{ ticket: string }>('/api/ws-ticket', { method: 'POST' });
      ticket = res.ticket;
    } catch {
      onStatus(false);
      if (!closed) {
        timer = window.setTimeout(() => void connect(), 2500);
      }
      return;
    }

    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${window.location.host}/ws`, [
      'agenthub-v1',
      `agenthub-ticket.${ticket}`,
    ]);

    ws.onopen = () => onStatus(true);
    ws.onclose = () => {
      onStatus(false);
      if (!closed) {
        timer = window.setTimeout(() => void connect(), 2500);
      }
    };
    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsEvent;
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
    ws?.close();
  };
}
