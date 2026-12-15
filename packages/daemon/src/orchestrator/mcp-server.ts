import { LeadOrchestrator } from './lead-orchestrator.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export const AGENTHUB_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_agents_and_quota',
    description:
      'Liệt kê toàn bộ agent profiles, trạng thái Codex Pool, cooldown và quota mới nhất.',
    inputSchema: {
      type: 'object',
      properties: {
        forceRefresh: { type: 'boolean', description: 'Bỏ qua cache TTL và probe lại ngay.' },
      },
    },
  },
  {
    name: 'dispatch_task',
    description:
      'Giao một task code cho Executor (hoặc codex-pool) trong git worktree riêng. Tuân thủ Autonomy Mode (advisory chặn, supervised tạo ApprovalRequest, autonomous chạy vòng lặp Executor->Critic).',
    inputSchema: {
      type: 'object',
      required: ['title', 'prompt'],
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        repoPath: { type: 'string' },
        executorTarget: { type: 'string' },
        criticAgentId: { type: 'string' },
      },
    },
  },
  {
    name: 'get_task_status',
    description: 'Xem trạng thái hiện tại, log, review Critic và quota delta của một task.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'read_task_diff',
    description: 'Đọc live git diff từ worktree cô lập của một task.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'send_followup',
    description: 'Gửi chỉ thị bổ sung trực tiếp vào tiến trình của task đang chạy.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'input'],
      properties: {
        taskId: { type: 'string' },
        input: { type: 'string' },
      },
    },
  },
  {
    name: 'ask_critic',
    description: 'Yêu cầu Critic agent đánh giá diff và log của task.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        criticAgentId: { type: 'string' },
      },
    },
  },
  {
    name: 'request_approval',
    description: 'Tạo thẻ ApprovalRequest để hỏi ý kiến người dùng trước khi hành động.',
    inputSchema: {
      type: 'object',
      required: ['title', 'summary'],
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        taskId: { type: 'string' },
        targetAgentId: { type: 'string' },
        payload: { type: 'object' },
      },
    },
  },
];

export class LocalMcpServer {
  constructor(private readonly orchestrator: LeadOrchestrator) {}

  getTools(): McpToolDefinition[] {
    return AGENTHUB_MCP_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (name) {
      case 'list_agents_and_quota':
        return this.orchestrator.listAgentsAndQuota(Boolean(args.forceRefresh));

      case 'dispatch_task':
        return this.orchestrator.dispatchTask({
          title: String(args.title ?? 'Untitled task'),
          prompt: String(args.prompt ?? ''),
          repoPath: typeof args.repoPath === 'string' ? args.repoPath : undefined,
          executorTarget: typeof args.executorTarget === 'string' ? args.executorTarget : undefined,
          criticAgentId: typeof args.criticAgentId === 'string' ? args.criticAgentId : undefined,
        });

      case 'get_task_status': {
        const task = this.orchestrator.getTaskStatus(String(args.taskId ?? ''));
        if (!task) throw new Error(`Task not found: ${String(args.taskId ?? '')}`);
        return task;
      }

      case 'read_task_diff': {
        const diff = await this.orchestrator.readTaskDiff(String(args.taskId ?? ''));
        return { taskId: String(args.taskId ?? ''), diff };
      }

      case 'send_followup':
        return this.orchestrator.sendFollowup(String(args.taskId ?? ''), String(args.input ?? ''));

      case 'ask_critic':
        return this.orchestrator.askCritic(
          String(args.taskId ?? ''),
          typeof args.criticAgentId === 'string' ? args.criticAgentId : undefined,
        );

      case 'request_approval':
        return this.orchestrator.requestApproval({
          title: String(args.title ?? 'Yêu cầu phê duyệt'),
          summary: String(args.summary ?? ''),
          taskId: typeof args.taskId === 'string' ? args.taskId : null,
          targetAgentId: typeof args.targetAgentId === 'string' ? args.targetAgentId : undefined,
          payload:
            args.payload && typeof args.payload === 'object'
              ? (args.payload as Record<string, unknown>)
              : undefined,
        });

      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  async handleJsonRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    try {
      if (req.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            serverInfo: { name: 'agenthub-mcp', version: '1.0.0' },
            capabilities: { tools: {} },
          },
        };
      }

      if (req.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.getTools() },
        };
      }

      if (req.method === 'tools/call') {
        const name = String(req.params?.name ?? '');
        const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const output = await this.callTool(name, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      };
    }
  }
}
