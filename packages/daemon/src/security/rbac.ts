import { NextFunction, Request, Response } from 'express';
import { verifyTokenConstantTime } from './local-token.js';

export type TokenScope = 'admin' | 'remote' | 'agent';

export interface AuthContext {
  scope: TokenScope;
  actor: string;
  deviceId?: string;
  rawToken: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

export interface RoutePolicy {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pattern: string;
  allowedScopes: ReadonlyArray<TokenScope> | 'public';
  description: string;
}

/**
 * Single centralized route -> scope authorization table (default-deny).
 * Any /api/* or /mcp* request not explicitly listed here is denied with 403.
 */
export const ROUTE_POLICIES: ReadonlyArray<RoutePolicy> = [
  // Public endpoints
  { method: 'GET', pattern: '/api/health', allowedScopes: 'public', description: 'Health check' },
  {
    method: 'POST',
    pattern: '/api/remote/pair',
    allowedScopes: 'public',
    description: 'Exchange one-time QR pairing code',
  },
  {
    method: 'POST',
    pattern: '/api/remote/refresh',
    allowedScopes: 'public',
    description: 'Refresh short-lived remote JWT with device-bound refresh token',
  },

  // WebSocket ticket & bootstrap state
  {
    method: 'POST',
    pattern: '/api/ws-ticket',
    allowedScopes: ['admin', 'remote'],
    description: 'Issue single-use 30s WebSocket ticket',
  },
  {
    method: 'GET',
    pattern: '/api/state',
    allowedScopes: ['admin', 'remote'],
    description: 'Read dashboard bootstrap state',
  },

  // Profiles (Admin-only)
  { method: 'GET', pattern: '/api/profiles', allowedScopes: ['admin'], description: 'List agent profiles' },
  { method: 'POST', pattern: '/api/profiles', allowedScopes: ['admin'], description: 'Create agent profile' },
  { method: 'PUT', pattern: '/api/profiles/:id', allowedScopes: ['admin'], description: 'Update agent profile' },
  { method: 'DELETE', pattern: '/api/profiles/:id', allowedScopes: ['admin'], description: 'Delete agent profile' },
  {
    method: 'POST',
    pattern: '/api/profiles/:id/test-probe',
    allowedScopes: ['admin'],
    description: 'Run manual quota probe for profile',
  },
  {
    method: 'POST',
    pattern: '/api/profiles/:id/clear-cooldown',
    allowedScopes: ['admin'],
    description: 'Clear cooldown for profile',
  },

  // Quota
  {
    method: 'GET',
    pattern: '/api/quota',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Read latest quota snapshots and deltas',
  },
  {
    method: 'POST',
    pattern: '/api/quota/refresh',
    allowedScopes: ['admin', 'remote'],
    description: 'Force refresh quota snapshots',
  },
  {
    method: 'GET',
    pattern: '/api/quota/history',
    allowedScopes: ['admin', 'remote'],
    description: 'Read quota history',
  },

  // Settings (Admin-only)
  { method: 'GET', pattern: '/api/settings', allowedScopes: ['admin'], description: 'Read hub settings' },
  { method: 'PUT', pattern: '/api/settings', allowedScopes: ['admin'], description: 'Update hub settings' },
  {
    method: 'POST',
    pattern: '/api/maintenance/cleanup-worktrees',
    allowedScopes: ['admin'],
    description: 'Clean up finished task worktrees',
  },
  {
    method: 'PUT',
    pattern: '/api/session/roles',
    allowedScopes: ['admin', 'remote'],
    description: 'Switch Lead/Executor/Critic agents and autonomy mode from Desktop or paired iPhone',
  },
  {
    method: 'POST',
    pattern: '/api/projects',
    allowedScopes: ['admin', 'remote'],
    description: 'Create a new project folder inside AgentHub projects directory and start a fresh session',
  },
  {
    method: 'POST',
    pattern: '/api/projects/select',
    allowedScopes: ['admin', 'remote'],
    description: 'Switch active project workspace and reset Lead session',
  },
  {
    method: 'GET',
    pattern: '/api/projects/:id/memory',
    allowedScopes: ['admin', 'remote'],
    description: 'Read long-term project memory notes',
  },
  {
    method: 'PUT',
    pattern: '/api/projects/:id/memory',
    allowedScopes: ['admin', 'remote'],
    description: 'Save long-term project memory notes',
  },
  {
    method: 'GET',
    pattern: '/api/skills',
    allowedScopes: ['admin', 'remote'],
    description: 'List installed shared skills for slash autocomplete',
  },
  {
    method: 'POST',
    pattern: '/api/skills/reload',
    allowedScopes: ['admin', 'remote'],
    description: 'Sync shared skills from ~/.agents/skills into all Codex and Claude profiles',
  },

  // Tasks & Orchestration
  {
    method: 'GET',
    pattern: '/api/tasks',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'List tasks',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/dispatch',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Dispatch task to executor',
  },
  {
    method: 'GET',
    pattern: '/api/tasks/:id',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Get task status and metadata',
  },
  {
    method: 'GET',
    pattern: '/api/tasks/:id/logs',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Get paginated task logs',
  },
  {
    method: 'GET',
    pattern: '/api/tasks/:id/diff',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Read git diff of task worktree',
  },
  {
    method: 'GET',
    pattern: '/api/tasks/:id/diff/files',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'List changed files (--numstat) in task worktree',
  },
  {
    method: 'GET',
    pattern: '/api/tasks/:id/diff/file',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Read single-file diff in task worktree',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/:id/apply',
    allowedScopes: ['admin', 'remote'],
    description: 'Apply approved task branch (merge, cherry-pick, or push-pr)',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/batch-apply/preview',
    allowedScopes: ['admin', 'remote'],
    description: 'Preview multiple task branches and detect overlapping edited files before batch apply',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/batch-apply',
    allowedScopes: ['admin', 'remote'],
    description: 'Sequentially merge or cherry-pick multiple completed task branches',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/:id/input',
    allowedScopes: ['admin', 'remote'],
    description: 'Send raw PTY/stdin input (remote also requires Shell PIN)',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/:id/kill',
    allowedScopes: ['admin', 'remote'],
    description: 'Kill a running task',
  },
  {
    method: 'POST',
    pattern: '/api/tasks/:id/critic',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Ask critic agent to review task',
  },
  {
    method: 'POST',
    pattern: '/api/kill-switch',
    allowedScopes: ['admin', 'remote'],
    description: 'Emergency kill switch for all running tasks',
  },
  {
    method: 'POST',
    pattern: '/api/shutdown',
    allowedScopes: ['admin'],
    description: 'Graceful daemon shutdown (local admin token only)',
  },

  // Approvals (agent strictly forbidden from resolving approvals)
  {
    method: 'GET',
    pattern: '/api/approvals',
    allowedScopes: ['admin', 'remote'],
    description: 'List approval requests',
  },
  {
    method: 'POST',
    pattern: '/api/approvals/:id/resolve',
    allowedScopes: ['admin', 'remote'],
    description: 'Approve or reject pending approval request',
  },

  // Chat & Multimedia Attachments
  { method: 'GET', pattern: '/api/conversations', allowedScopes: ['admin', 'remote'], description: 'List conversations' },
  { method: 'POST', pattern: '/api/conversations', allowedScopes: ['admin', 'remote'], description: 'Create conversation' },
  { method: 'PATCH', pattern: '/api/conversations/:id', allowedScopes: ['admin', 'remote'], description: 'Rename conversation' },
  { method: 'DELETE', pattern: '/api/conversations/:id', allowedScopes: ['admin', 'remote'], description: 'Delete conversation' },
  { method: 'GET', pattern: '/api/chat', allowedScopes: ['admin', 'remote'], description: 'Read chat history' },
  { method: 'GET', pattern: '/api/chat/search', allowedScopes: ['admin', 'remote'], description: 'Search chat history' },
  { method: 'POST', pattern: '/api/chat', allowedScopes: ['admin', 'remote'], description: 'Send chat message to Lead' },
  { method: 'POST', pattern: '/api/assistant/ask', allowedScopes: ['admin', 'remote'], description: 'Ask Lead for a spoken reply' },
  { method: 'POST', pattern: '/api/chat/questions/:messageId/answer', allowedScopes: ['admin', 'remote'], description: 'Answer Lead chat questions' },
  {
    method: 'POST',
    pattern: '/api/chat/compact',
    allowedScopes: ['admin', 'remote'],
    description: 'Summarize and compact active Lead session context without losing memory',
  },
  {
    method: 'POST',
    pattern: '/api/chat/agent-file',
    allowedScopes: ['admin', 'agent'],
    description: 'Publish a local image or file directly into the chat stream from an agent',
  },
  {
    method: 'POST',
    pattern: '/api/media/upload',
    allowedScopes: ['admin', 'remote'],
    description: 'Upload multimedia/file attachment for chat',
  },
  {
    method: 'GET',
    pattern: '/api/media/:id',
    allowedScopes: ['admin', 'remote', 'agent'],
    description: 'Download/view uploaded or agent-shared media attachment',
  },

  // Remote pairing, devices & Shell PIN (management is Admin-only; unlock is Admin + Remote)
  {
    method: 'POST',
    pattern: '/api/remote/pairing',
    allowedScopes: ['admin'],
    description: 'Create QR pairing session',
  },
  {
    method: 'GET',
    pattern: '/api/remote/devices',
    allowedScopes: ['admin'],
    description: 'List paired remote devices',
  },
  {
    method: 'POST',
    pattern: '/api/remote/devices/:id/revoke',
    allowedScopes: ['admin'],
    description: 'Revoke paired remote device',
  },
  {
    method: 'POST',
    pattern: '/api/remote/shell-pin',
    allowedScopes: ['admin'],
    description: 'Set or change Shell PIN',
  },
  {
    method: 'POST',
    pattern: '/api/remote/shell-unlock',
    allowedScopes: ['admin', 'remote'],
    description: 'Unlock remote PTY shell session with Shell PIN',
  },

  // Web Push (iOS 16.4+ PWA)
  {
    method: 'GET',
    pattern: '/api/push/vapid-public-key',
    allowedScopes: ['admin', 'remote'],
    description: 'Read VAPID public key for Web Push subscription',
  },
  {
    method: 'POST',
    pattern: '/api/push/subscribe',
    allowedScopes: ['admin', 'remote'],
    description: 'Register Web Push subscription',
  },
  {
    method: 'POST',
    pattern: '/api/push/test',
    allowedScopes: ['admin', 'remote'],
    description: 'Send a test Web Push notification to subscribed devices',
  },
  {
    method: 'GET',
    pattern: '/api/schedules',
    allowedScopes: ['admin', 'remote'],
    description: 'List scheduled AgentHub jobs',
  },
  {
    method: 'POST',
    pattern: '/api/schedules',
    allowedScopes: ['admin', 'remote'],
    description: 'Create a scheduled job (once, interval, or on quota reset)',
  },
  {
    method: 'POST',
    pattern: '/api/schedules/:id/toggle',
    allowedScopes: ['admin', 'remote'],
    description: 'Enable or disable a scheduled job',
  },
  {
    method: 'DELETE',
    pattern: '/api/schedules/:id',
    allowedScopes: ['admin', 'remote'],
    description: 'Delete a scheduled job',
  },
  {
    method: 'GET',
    pattern: '/api/analytics',
    allowedScopes: ['admin', 'remote'],
    description: 'Read daily/weekly task, Critic, and quota analytics summary',
  },

  // Diagnostics & Audit Log (Admin-only)
  {
    method: 'GET',
    pattern: '/api/diagnostics',
    allowedScopes: ['admin'],
    description: 'Daemon diagnostics (PID, Node/CLI versions, data paths, MCP status)',
  },
  {
    method: 'GET',
    pattern: '/api/audit-log',
    allowedScopes: ['admin'],
    description: 'Read security & operations audit log',
  },

  // Local MCP Streamable HTTP endpoint (Admin + Agent only)
  {
    method: 'POST',
    pattern: '/mcp',
    allowedScopes: ['admin', 'agent'],
    description: 'MCP Streamable HTTP JSON-RPC POST endpoint',
  },
  {
    method: 'GET',
    pattern: '/mcp',
    allowedScopes: ['admin', 'agent'],
    description: 'MCP Streamable HTTP SSE GET endpoint',
  },
  {
    method: 'DELETE',
    pattern: '/mcp',
    allowedScopes: ['admin', 'agent'],
    description: 'MCP Streamable HTTP session termination endpoint',
  },
];

interface CompiledPolicy {
  policy: RoutePolicy;
  regex: RegExp;
}

function compilePattern(pattern: string): RegExp {
  const escaped = pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return '[^/]+';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}$`);
}

const COMPILED_POLICIES: ReadonlyArray<CompiledPolicy> = ROUTE_POLICIES.map((policy) => ({
  policy,
  regex: compilePattern(policy.pattern),
}));

export function matchRoutePolicy(method: string, pathname: string): RoutePolicy | null {
  const upperMethod = method.toUpperCase();
  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  for (const entry of COMPILED_POLICIES) {
    if (entry.policy.method === upperMethod && entry.regex.test(normalizedPath)) {
      return entry.policy;
    }
  }
  return null;
}

export interface RemoteVerifyResult {
  ok: true;
  deviceId: string;
  name: string;
}

export interface RemoteVerifyFailure {
  ok: false;
  code?: string;
  error: string;
}

export function extractBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  return undefined;
}

export function createAuthorizationMiddleware(deps: {
  localAdminToken: string;
  agentToken: string;
  verifyRemoteToken: (token: string) => RemoteVerifyResult | RemoteVerifyFailure;
}) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const pathname = req.path;
    const isProtectedPrefix =
      pathname === '/mcp' ||
      pathname.startsWith('/mcp/') ||
      pathname === '/api' ||
      pathname.startsWith('/api/');

    if (!isProtectedPrefix) {
      next();
      return;
    }

    const policy = matchRoutePolicy(req.method, pathname);
    if (!policy) {
      res.status(403).json({
        error: `Truy cập bị từ chối mặc định (default-deny) cho ${req.method} ${pathname}.`,
      });
      return;
    }

    if (policy.allowedScopes === 'public') {
      next();
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        error: 'Yêu cầu xác thực Bearer token (local.token hoặc QR Pairing).',
      });
      return;
    }

    let authCtx: AuthContext | null = null;
    if (verifyTokenConstantTime(token, deps.localAdminToken)) {
      authCtx = { scope: 'admin', actor: 'local-admin', rawToken: token };
    } else if (verifyTokenConstantTime(token, deps.agentToken)) {
      authCtx = { scope: 'agent', actor: 'agent-mcp', rawToken: token };
    } else {
      const remoteCheck = deps.verifyRemoteToken(token);
      if (remoteCheck.ok) {
        authCtx = {
          scope: 'remote',
          actor: remoteCheck.name,
          deviceId: remoteCheck.deviceId,
          rawToken: token,
        };
      } else {
        res.status(401).json({
          error: remoteCheck.error,
          ...(remoteCheck.code ? { code: remoteCheck.code } : {}),
        });
        return;
      }
    }

    if (!policy.allowedScopes.includes(authCtx.scope)) {
      res.status(403).json({
        error: `Scope "${authCtx.scope}" không có quyền truy cập ${req.method} ${policy.pattern}.`,
      });
      return;
    }

    req.auth = authCtx;
    next();
  };
}
