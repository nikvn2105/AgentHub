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
const SHELL_TOKEN_KEY = 'agenthub_shell_jwt';

let cachedTauriAdminToken: string | null = null;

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

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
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
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`) as Error & {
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
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = await getActiveAuthToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    ws = new WebSocket(`${proto}//${window.location.host}/ws${qs}`);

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
