#!/usr/bin/env node
import { readLocalToken, resolveLocalTokenPath } from '../security/local-token.js';

const BASE_URL = process.env.AGENTHUB_URL || 'http://127.0.0.1:4789';

function resolveCliToken(): string | null {
  if (process.env.AGENTHUB_AGENT_TOKEN && process.env.AGENTHUB_AGENT_TOKEN.trim()) {
    return process.env.AGENTHUB_AGENT_TOKEN.trim();
  }
  if (process.env.AGENTHUB_LOCAL_TOKEN && process.env.AGENTHUB_LOCAL_TOKEN.trim()) {
    return process.env.AGENTHUB_LOCAL_TOKEN.trim();
  }
  return readLocalToken();
}

async function callMcpTool(toolName: string, args: Record<string, unknown>): Promise<void> {
  const token = resolveCliToken();
  if (!token) {
    console.error(
      `Error: Không tìm thấy local.token tại ${resolveLocalTokenPath()} (hoặc AGENTHUB_AGENT_TOKEN). Hãy chắc chắn AgentHub daemon đang chạy.`,
    );
    process.exitCode = 1;
    return;
  }

  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    console.error(`Error: HTTP ${res.status} ${errBody}`);
    process.exitCode = 1;
    return;
  }
  const json = (await res.json()) as {
    result?: { structuredContent?: unknown; content?: Array<{ text: string }> };
    error?: { message: string };
  };
  if (json.error) {
    console.error(`Error: ${json.error.message}`);
    process.exitCode = 1;
    return;
  }
  const out = json.result?.structuredContent ?? json.result;
  console.log(JSON.stringify(out, null, 2));
}

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  const flags = parseFlags(rest);

  switch (cmd) {
    case 'list-agents':
    case 'list_agents_and_quota':
      await callMcpTool('list_agents_and_quota', { forceRefresh: Boolean(flags.refresh) });
      break;
    case 'dispatch':
    case 'dispatch_task':
      await callMcpTool('dispatch_task', {
        title: String(flags.title || 'CLI Task'),
        prompt: String(flags.prompt || ''),
        repoPath: typeof flags.repo === 'string' ? flags.repo : undefined,
        executorTarget: typeof flags.executor === 'string' ? flags.executor : undefined,
      });
      break;
    case 'status':
    case 'get_task_status':
      await callMcpTool('get_task_status', { taskId: String(flags.task || rest[0] || '') });
      break;
    case 'diff':
    case 'read_task_diff':
      await callMcpTool('read_task_diff', { taskId: String(flags.task || rest[0] || '') });
      break;
    case 'followup':
    case 'send_followup':
      await callMcpTool('send_followup', {
        taskId: String(flags.task || rest[0] || ''),
        input: String(flags.input || rest.slice(1).join(' ') || ''),
      });
      break;
    case 'critic':
    case 'ask_critic':
      await callMcpTool('ask_critic', {
        taskId: String(flags.task || rest[0] || ''),
        criticAgentId: typeof flags.critic === 'string' ? flags.critic : undefined,
      });
      break;
    case 'approve-request':
    case 'request_approval':
      await callMcpTool('request_approval', {
        title: String(flags.title || 'Approval'),
        summary: String(flags.summary || ''),
      });
      break;
    default:
      console.log(
        [
          'agenthub-ctl — CLI fallback cho AgentHub Local MCP Server',
          '',
          'Lệnh hỗ trợ:',
          '  agenthub-ctl list_agents_and_quota [--refresh]',
          '  agenthub-ctl dispatch_task --title "..." --prompt "..." [--executor codex-pool] [--repo /path]',
          '  agenthub-ctl get_task_status --task <taskId>',
          '  agenthub-ctl read_task_diff --task <taskId>',
          '  agenthub-ctl send_followup --task <taskId> --input "..."',
          '  agenthub-ctl ask_critic --task <taskId> [--critic agy]',
          '  agenthub-ctl request_approval --title "..." --summary "..."',
        ].join('\n'),
      );
  }
}

void main();
