#!/usr/bin/env node
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readLocalToken, resolveLocalTokenPath } from '../security/local-token.js';

const BASE_URL = (process.env.AGENTHUB_URL || 'http://127.0.0.1:4789').replace(/\/+$/, '');
const REQUEST_TIMEOUT_MS = 30_000;

function resolveCliToken(): string | null {
  if (process.env.AGENTHUB_AGENT_TOKEN && process.env.AGENTHUB_AGENT_TOKEN.trim()) {
    return process.env.AGENTHUB_AGENT_TOKEN.trim();
  }
  if (process.env.AGENTHUB_LOCAL_TOKEN && process.env.AGENTHUB_LOCAL_TOKEN.trim()) {
    return process.env.AGENTHUB_LOCAL_TOKEN.trim();
  }
  return readLocalToken();
}

function requireToken(): string | null {
  const token = resolveCliToken();
  if (!token) {
    console.error(
      `Error: Không tìm thấy local.token tại ${resolveLocalTokenPath()} (hoặc AGENTHUB_AGENT_TOKEN). Hãy chắc chắn AgentHub daemon đang chạy.`,
    );
    process.exitCode = 1;
    return null;
  }
  return token;
}

async function callMcpTool(toolName: string, args: Record<string, unknown>): Promise<void> {
  const token = requireToken();
  if (!token) return;

  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  });
  const client = new Client({ name: 'agenthub-ctl', version: '1.0.0' });

  try {
    await client.connect(transport);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    const content = Array.isArray(result.content) ? result.content : [];
    const firstText = content.find(
      (c): c is { type: 'text'; text: string } =>
        typeof c === 'object' && c !== null && c.type === 'text' && typeof c.text === 'string',
    );
    if (result.isError) {
      console.error(`Error: ${firstText?.text ?? JSON.stringify(result)}`);
      process.exitCode = 1;
      return;
    }
    console.log(firstText ? firstText.text : JSON.stringify(result, null, 2));
  } catch (err: unknown) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Stdio <-> Streamable HTTP MCP bridge for clients that only support MCP stdio transport.
 */
async function runMcpStdioBridge(): Promise<void> {
  const token = requireToken();
  if (!token) return;

  let sessionId: string | null = null;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const forwardLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const res = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers,
      body: trimmed,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) sessionId = returnedSession;

    if (res.status === 202 || res.status === 204) return;

    const contentType = res.headers.get('content-type') || '';
    const bodyText = await res.text();
    if (!res.ok) {
      let id: unknown = null;
      try {
        id = (JSON.parse(trimmed) as { id?: unknown }).id ?? null;
      } catch {
        // ignore
      }
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `HTTP ${res.status}: ${bodyText}` } })}\n`,
      );
      return;
    }

    if (contentType.includes('text/event-stream')) {
      for (const line of bodyText.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) process.stdout.write(`${data}\n`);
        }
      }
    } else if (bodyText.trim()) {
      process.stdout.write(`${bodyText.trim()}\n`);
    }
  };

  for await (const line of rl) {
    try {
      await forwardLine(line);
    } catch (err: unknown) {
      process.stderr.write(`[mcp-stdio] ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  if (sessionId) {
    await fetch(`${BASE_URL}/mcp`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'Mcp-Session-Id': sessionId,
      },
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;

  if (cmd === 'mcp-stdio') {
    await runMcpStdioBridge();
    return;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: false,
    options: {
      refresh: { type: 'boolean', default: false },
      title: { type: 'string' },
      prompt: { type: 'string' },
      repo: { type: 'string' },
      executor: { type: 'string' },
      task: { type: 'string' },
      input: { type: 'string' },
      critic: { type: 'string' },
      summary: { type: 'string' },
    },
  });

  switch (cmd) {
    case 'list-agents':
    case 'list_agents_and_quota':
      await callMcpTool('list_agents_and_quota', { forceRefresh: Boolean(values.refresh) });
      break;
    case 'dispatch':
    case 'dispatch_task':
      await callMcpTool('dispatch_task', {
        title: typeof values.title === 'string' && values.title ? values.title : 'CLI Task',
        prompt: typeof values.prompt === 'string' ? values.prompt : '',
        repoPath: typeof values.repo === 'string' ? values.repo : undefined,
        executorTarget: typeof values.executor === 'string' ? values.executor : undefined,
        criticAgentId: typeof values.critic === 'string' ? values.critic : undefined,
      });
      break;
    case 'status':
    case 'get_task_status':
      await callMcpTool('get_task_status', {
        taskId: typeof values.task === 'string' ? values.task : (positionals[0] ?? ''),
      });
      break;
    case 'diff':
    case 'read_task_diff':
      await callMcpTool('read_task_diff', {
        taskId: typeof values.task === 'string' ? values.task : (positionals[0] ?? ''),
      });
      break;
    case 'followup':
    case 'send_followup':
      await callMcpTool('send_followup', {
        taskId: typeof values.task === 'string' ? values.task : (positionals[0] ?? ''),
        input:
          typeof values.input === 'string' ? values.input : positionals.slice(1).join(' '),
      });
      break;
    case 'critic':
    case 'ask_critic':
      await callMcpTool('ask_critic', {
        taskId: typeof values.task === 'string' ? values.task : (positionals[0] ?? ''),
        criticAgentId: typeof values.critic === 'string' ? values.critic : undefined,
      });
      break;
    case 'approve-request':
    case 'request_approval':
      await callMcpTool('request_approval', {
        title: typeof values.title === 'string' && values.title ? values.title : 'Approval',
        summary: typeof values.summary === 'string' ? values.summary : '',
      });
      break;
    default:
      console.log(
        [
          'agenthub-ctl — CLI & cầu nối MCP stdio cho AgentHub Local MCP Server',
          '',
          'Lệnh hỗ trợ:',
          '  agenthub-ctl mcp-stdio                                           Cầu nối stdio <-> /mcp HTTP',
          '  agenthub-ctl list_agents_and_quota [--refresh]',
          '  agenthub-ctl dispatch_task --title="..." --prompt="..." [--executor=codex-pool] [--repo=/path]',
          '  agenthub-ctl get_task_status --task=<taskId>',
          '  agenthub-ctl read_task_diff --task=<taskId>',
          '  agenthub-ctl send_followup --task=<taskId> --input="..."',
          '  agenthub-ctl ask_critic --task=<taskId> [--critic=agy]',
          '  agenthub-ctl request_approval --title="..." --summary="..."',
        ].join('\n'),
      );
  }
}

void main();
