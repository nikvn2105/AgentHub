import { AgentProfile, QuotaSnapshot } from '@agenthub/shared';
import { buildIsolatedEnv } from '../agents/adapters.js';
import { spawnExecutable } from '../agents/executable.js';
import { parseCodexRolloutLine } from './parsers.js';

/**
 * Codex app-server probe (`account/rateLimits/read` over stdio JSON-RPC, verified on codex-cli 0.177).
 * Reads live 5h/7d windows without spending quota. Resolves null on any failure so callers fall back
 * to the rollout JSONL watcher. `previous` carries token usage forward (this call reports none).
 */
export async function probeCodexAppServerRateLimits(
  profile: AgentProfile,
  previous: QuotaSnapshot | null = null,
  timeoutMs = 20_000,
): Promise<QuotaSnapshot | null> {
  if (profile.provider !== 'codex') return null;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (snap: QuotaSnapshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(snap);
    };

    let child: ReturnType<typeof spawnExecutable>;
    try {
      // stdio is the default transport; there is no --stdio flag.
      child = spawnExecutable(profile.cliCommand, ['app-server'], {
        env: buildIsolatedEnv(profile),
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: unknown;
          };
          if (msg.id === 1 && msg.result) {
            child.stdin?.write(`${JSON.stringify({ method: 'initialized' })}\n`);
            child.stdin?.write(
              `${JSON.stringify({ id: 2, method: 'account/rateLimits/read', params: null })}\n`,
            );
          } else if (msg.id === 2 && msg.result) {
            const rl = (msg.result.rateLimits ?? msg.result.rate_limits ?? msg.result) as Record<
              string,
              unknown
            >;
            const synthetic = JSON.stringify({
              timestamp: new Date().toISOString(),
              type: 'event_msg',
              payload: { type: 'token_count', rate_limits: rl },
            });
            finish(parseCodexRolloutLine(profile.id, synthetic, previous, 'probe'));
          } else if ((msg.id === 1 || msg.id === 2) && msg.error) {
            finish(null);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    child.once('error', () => finish(null));
    child.once('close', () => finish(null));

    child.stdin?.write(
      `${JSON.stringify({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'agenthub-probe', version: '1.0.0' }, capabilities: null },
      })}\n`,
    );
  });
}
