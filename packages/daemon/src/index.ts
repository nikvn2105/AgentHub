#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubSettings } from '@agenthub/shared';
import { createAgentHubServer } from './server/app.js';

const __filename = import.meta.url ? fileURLToPath(import.meta.url) : process.execPath;
const __dirname = path.dirname(__filename);

async function isSeaBinary(): Promise<boolean> {
  try {
    const sea = await import('node:sea');
    return sea.isSea();
  } catch {
    return false;
  }
}

function parsePortArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--port=')) return argv[i].slice('--port='.length);
  }
  return undefined;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function resolveDefaultDataDir(): string {
  if (process.env.AGENTHUB_DATA_DIR) return process.env.AGENTHUB_DATA_DIR;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AgentHub');
  }
  return path.join(os.homedir(), '.local', 'share', 'agenthub');
}

export function resolveBindHost(
  settings: Pick<HubSettings, 'bindHost' | 'enableRemoteBind'>,
  envHost?: string,
): { host: string; isNonLoopback: boolean; warning?: string } {
  const requestedHost = (envHost || settings.bindHost || '127.0.0.1').trim();
  const normalized = requestedHost.toLowerCase();

  if (LOOPBACK_HOSTS.has(normalized)) {
    return { host: requestedHost, isNonLoopback: false };
  }

  if (!settings.enableRemoteBind) {
    return {
      host: '127.0.0.1',
      isNonLoopback: false,
      warning: `[AgentHub Security] Refusing non-loopback bind "${requestedHost}" because settings.enableRemoteBind is false. Falling back to 127.0.0.1.`,
    };
  }

  return {
    host: requestedHost,
    isNonLoopback: true,
    warning: `[AgentHub Security WARNING] Daemon is binding to non-loopback interface "${requestedHost}". Ensure firewall/HTTPS reverse proxy (Caddy/Tailscale/Cloudflare Tunnel) is active.`,
  };
}

async function main(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
  const dbPath = path.join(dataDir, 'agenthub.sqlite');
  const webUiDistDir = path.resolve(__dirname, '../../web-ui/dist');

  let ctxRef: Awaited<ReturnType<typeof createAgentHubServer>> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      console.log('\n[AgentHub Daemon] Shutting down cleanly...');
      if (ctxRef) await ctxRef.close();
      process.exit(0);
    })();
    return shutdownPromise;
  };

  const ctx = await createAgentHubServer({
    dbPath,
    webUiDistDir,
    startWatcher: true,
    onShutdown: shutdown,
  });
  ctxRef = ctx;

  const settings = ctx.db.getSettings();
  const port = Number(
    parsePortArg(process.argv.slice(2)) ||
      process.env.AGENTHUB_PORT ||
      process.env.PORT ||
      settings.remotePort ||
      4789,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Cổng daemon không hợp lệ: ${port}`);
  }
  const { host, warning } = resolveBindHost(settings, process.env.AGENTHUB_HOST);

  if (warning) {
    console.warn(warning);
  }

  ctx.server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[AgentHub Daemon] Cổng ${host}:${port} đã có tiến trình khác sử dụng.`);
    } else {
      console.error(`[AgentHub Daemon] Lỗi khởi động server: ${err.message}`);
    }
    process.exit(1);
  });

  ctx.server.listen(port, host, () => {
    console.log(`[AgentHub Daemon] Listening on http://${host}:${port}`);
    console.log(`[AgentHub Daemon] Local MCP endpoint: http://127.0.0.1:${port}/mcp`);
    console.log(`[AgentHub Daemon] SQLite DB: ${dbPath}`);
    console.log(`[AgentHub Daemon] Local Admin Token file: ${ctx.localTokenPath}`);
  });

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;
void isSeaBinary().then((sea) => {
  if (sea || isDirectRun) {
    return main();
  }
});
