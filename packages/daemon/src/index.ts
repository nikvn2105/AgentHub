#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubSettings } from '@agenthub/shared';
import { createAgentHubServer } from './server/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

  const ctx = await createAgentHubServer({
    dbPath,
    webUiDistDir,
    startWatcher: true,
  });

  const settings = ctx.db.getSettings();
  const port = Number(process.env.AGENTHUB_PORT || process.env.PORT || settings.remotePort || 4789);
  const { host, warning } = resolveBindHost(settings, process.env.AGENTHUB_HOST);

  if (warning) {
    console.warn(warning);
  }

  ctx.server.listen(port, host, () => {
    console.log(`[AgentHub Daemon] Listening on http://${host}:${port}`);
    console.log(`[AgentHub Daemon] Local MCP endpoint: http://127.0.0.1:${port}/mcp`);
    console.log(`[AgentHub Daemon] SQLite DB: ${dbPath}`);
    console.log(`[AgentHub Daemon] Local Admin Token file: ${ctx.localTokenPath}`);
  });

  const shutdown = async () => {
    console.log('\n[AgentHub Daemon] Shutting down cleanly...');
    await ctx.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  void main();
}
