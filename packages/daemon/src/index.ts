#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentHubServer } from './server/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveDefaultDataDir(): string {
  if (process.env.AGENTHUB_DATA_DIR) return process.env.AGENTHUB_DATA_DIR;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AgentHub');
  }
  return path.join(os.homedir(), '.local', 'share', 'agenthub');
}

async function main(): Promise<void> {
  const dataDir = resolveDefaultDataDir();
  const dbPath = path.join(dataDir, 'agenthub.sqlite');
  const webUiDistDir = path.resolve(__dirname, '../../web-ui/dist');
  const port = Number(process.env.AGENTHUB_PORT || process.env.PORT || 4789);
  const host = process.env.AGENTHUB_HOST || '0.0.0.0';

  const ctx = await createAgentHubServer({
    dbPath,
    webUiDistDir,
    startWatcher: true,
  });

  ctx.server.listen(port, host, () => {
    console.log(`[AgentHub Daemon] Listening on http://${host}:${port}`);
    console.log(`[AgentHub Daemon] Local MCP endpoint: http://127.0.0.1:${port}/mcp`);
    console.log(`[AgentHub Daemon] SQLite DB: ${dbPath}`);
  });

  const shutdown = async () => {
    console.log('\n[AgentHub Daemon] Shutting down cleanly...');
    await ctx.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
