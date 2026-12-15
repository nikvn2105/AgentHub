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

export function getRemoteToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setRemoteToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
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
  const token = getRemoteToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const shellToken = getShellToken();
  if (shellToken) headers['x-shell-token'] = shellToken;

  const res = await fetch(path, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    requiresShellPin?: boolean;
  };
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`) as Error & {
      status?: number;
      requiresShellPin?: boolean;
    };
    err.status = res.status;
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

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getRemoteToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    ws = new WebSocket(`${proto}//${window.location.host}/ws${qs}`);

    ws.onopen = () => onStatus(true);
    ws.onclose = () => {
      onStatus(false);
      if (!closed) {
        timer = window.setTimeout(connect, 2500);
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

  connect();

  return () => {
    closed = true;
    if (timer !== null) window.clearTimeout(timer);
    ws?.close();
  };
}
