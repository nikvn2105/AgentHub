import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { LeadOrchestrator } from './lead-orchestrator.js';

function textResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

export class LocalMcpServer {
  private sessions = new Map<
    string,
    { transport: StreamableHTTPServerTransport; server: McpServer }
  >();

  constructor(private readonly orchestrator: LeadOrchestrator) {}

  private createSdkServer(conversationId?: string, leadTaskId?: string): McpServer {
    const server = new McpServer({
      name: 'agenthub-mcp',
      version: '1.0.0',
    });

    server.registerTool(
      'list_agents_and_quota',
      {
        description:
          'Liệt kê toàn bộ agent profiles, trạng thái Codex Pool, cooldown và quota mới nhất.',
        inputSchema: {
          forceRefresh: z
            .boolean()
            .optional()
            .describe('Bỏ qua cache TTL và quét lại quota mới nhất.'),
        },
      },
      async ({ forceRefresh }) => {
        const res = await this.orchestrator.listAgentsAndQuota(Boolean(forceRefresh));
        return textResult(res);
      },
    );

    server.registerTool(
      'dispatch_task',
      {
        description:
          'Giao một task code cho Executor (hoặc codex-pool) trong git worktree riêng. Lead nên tự đề xuất model (ưu tiên gpt-6.2-sol, claude-opus-5-5, gemini-4-neon-high) và reasoningEffort phù hợp độ khó.',
        inputSchema: {
          title: z.string().min(1, 'title không được rỗng'),
          prompt: z.string().min(1, 'prompt không được rỗng'),
          repoPath: z.string().optional(),
          executorTarget: z.string().optional(),
          criticAgentId: z.string().optional(),
          model: z.string().optional(),
          reasoningEffort: z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
          modelReason: z.string().optional(),
        },
      },
      async ({ title, prompt, repoPath, executorTarget, criticAgentId, model, reasoningEffort, modelReason }) => {
        const res = await this.orchestrator.dispatchTask({
          title,
          prompt,
          repoPath,
          executorTarget,
          criticAgentId,
          model,
          reasoningEffort,
          modelReason,
          notifyLeadOnComplete: true,
          conversationId,
        });
        return textResult({
          ...res,
          nextStepHint:
            res.status === 'dispatched'
              ? 'Task đã được đưa vào chạy nền và AgentHub tự stream kết quả trực tiếp vào khung chat. Sau khi gọi xong các dispatch_task cần thiết, hãy báo danh sách task đã giao (kèm model & mức tư duy) và kết thúc lượt ngay (không gọi lặp get_task_status để chờ). Khi toàn bộ Executor hoàn tất, AgentHub sẽ TỰ ĐỘNG đánh thức Lead để kiểm tra kết quả, hoàn tất/gộp và báo cáo cho người dùng.'
              : undefined,
        });
      },
    );

    server.registerTool(
      'ask_user',
      {
        description: 'Hiển thị thẻ câu hỏi để người dùng chọn trong chat. Kết thúc lượt sau khi gọi công cụ này.',
        inputSchema: z.strictObject({
          questions: z.array(z.strictObject({
            question: z.string().min(1).max(300).refine((value) => Boolean(value.trim())),
            header: z.string().max(20).optional(),
            options: z.array(z.strictObject({
              label: z.string().min(1).max(60).refine((value) => Boolean(value.trim())),
              description: z.string().max(200).optional(),
            })).min(2).max(4).refine(
              (options) => new Set(options.map(({ label }) => label.trim())).size === options.length,
              'Các nhãn lựa chọn phải khác nhau.',
            ),
            multiSelect: z.boolean().optional(),
          })).min(1).max(4),
        }),
      },
      ({ questions }) => {
        const message = this.orchestrator.askUser(questions, conversationId, leadTaskId);
        return textResult({ ok: true, messageId: message.id });
      },
    );

    server.registerTool(
      'get_task_status',
      {
        description: 'Xem trạng thái hiện tại, review Critic và quota delta của một task.',
        inputSchema: {
          taskId: z.string().min(1),
        },
      },
      async ({ taskId }) => {
        const task = this.orchestrator.getTaskStatus(taskId);
        if (!task) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `Task not found: ${taskId}` }],
          };
        }
        const isRunning =
          task.status === 'running' ||
          task.status === 'queued' ||
          task.status === 'fixing' ||
          task.status === 'reviewing';
        return textResult(
          isRunning
            ? {
                ...task,
                nextStepHint:
                  'Task đang chạy nền và AgentHub tự cập nhật tiến độ + kết quả trực tiếp vào khung chat. Không cần gọi lặp get_task_status để chờ.',
              }
            : task,
        );
      },
    );

    server.registerTool(
      'read_task_diff',
      {
        description: 'Đọc live git diff từ worktree cô lập của một task.',
        inputSchema: {
          taskId: z.string().min(1),
        },
      },
      async ({ taskId }) => {
        const diff = await this.orchestrator.readTaskDiff(taskId);
        return textResult({ taskId, diff });
      },
    );

    server.registerTool(
      'send_followup',
      {
        description:
          'Gửi chỉ thị bổ sung vào tiến trình task đang chạy (chế độ advisory sẽ tạo approval thay vì gửi trực tiếp).',
        inputSchema: {
          taskId: z.string().min(1),
          input: z.string().min(1),
        },
      },
      async ({ taskId, input }) => {
        const res = this.orchestrator.sendFollowup(taskId, input);
        return textResult(res);
      },
    );

    server.registerTool(
      'ask_critic',
      {
        description: 'Yêu cầu Critic agent đánh giá diff và log lỗi của task.',
        inputSchema: {
          taskId: z.string().min(1),
          criticAgentId: z.string().optional(),
        },
      },
      async ({ taskId, criticAgentId }) => {
        const review = await this.orchestrator.askCritic(taskId, criticAgentId);
        return textResult(review);
      },
    );

    server.registerTool(
      'request_approval',
      {
        description:
          'Tạo thẻ ApprovalRequest xin phép người dùng (hiển thị đầy đủ trên cả thẻ duyệt lẫn khung Chat). Bắt buộc gọi khi cần thao tác ngoài phạm vi thư mục dự án, chạy lệnh tác động bên ngoài, hoặc cần người dùng xác nhận.',
        inputSchema: {
          title: z.string().min(1),
          summary: z.string().min(1),
          taskId: z.string().optional(),
          targetAgentId: z.string().optional(),
          payload: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async ({ title, summary, taskId, targetAgentId, payload }) => {
        const approval = this.orchestrator.requestApproval({
          title,
          summary,
          taskId: taskId ?? null,
          targetAgentId,
          payload,
          conversationId,
        });
        return textResult(approval);
      },
    );

    server.registerTool(
      'apply_task_result',
      {
        description:
          'Tạo yêu cầu phê duyệt (ApprovalRequest) để áp dụng nhánh kết quả của task vào repo (merge, cherry-pick hoặc push-pr). Chỉ người duyệt mới thực thi.',
        inputSchema: {
          taskId: z.string().min(1),
          mode: z.enum(['merge', 'cherry-pick', 'push-pr']).default('merge'),
          targetBranch: z.string().optional(),
        },
      },
      async ({ taskId, mode, targetBranch }) => {
        const approval = await this.orchestrator.requestApplyResult(taskId, mode, targetBranch, conversationId);
        return textResult(approval);
      },
    );

    server.registerTool(
      'send_chat_file',
      {
        description:
          'Gửi trực tiếp một tệp ảnh, video, âm thanh hoặc tài liệu từ máy tính vào khung Chat AgentHub để người dùng xem/tải ngay trên Desktop hoặc iPhone.',
        inputSchema: {
          filePath: z.string().min(1),
          caption: z.string().optional(),
          fileName: z.string().optional(),
          taskId: z.string().optional(),
        },
      },
      async ({ filePath, caption, fileName, taskId }) => {
        const res = this.orchestrator.publishAgentFileToChat({
          filePath,
          caption,
          fileName,
          taskId: taskId ?? null,
          conversationId,
        });
        return textResult({
          ok: true,
          messageId: res.message.id,
          attachment: res.attachment,
        });
      },
    );

    server.registerTool(
      'update_project_memory',
      {
        description:
          'Lưu hoặc cập nhật ghi nhớ dài hạn cho dự án đang chọn (kiến trúc, lệnh build/test chuẩn, quy ước đã chốt) để mọi agent luôn nhớ kể cả sau /clear hoặc đổi model.',
        inputSchema: {
          content: z.string().min(1),
          repoId: z.string().optional(),
        },
      },
      async ({ content, repoId }) => {
        const saved = this.orchestrator.saveProjectMemory(content, repoId);
        return textResult({ ok: true, memory: saved });
      },
    );

    return server;
  }

  async handleHttpRequest(req: Request, res: Response): Promise<void> {
    try {
      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (sessionId && this.sessions.has(sessionId)) {
        const existing = this.sessions.get(sessionId)!;
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }

      if (req.method === 'POST' && !sessionId && isInitializeRequest(req.body)) {
        const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined;
        const leadTaskId = typeof req.query.leadTaskId === 'string' ? req.query.leadTaskId : undefined;
        const server = this.createSdkServer(conversationId, leadTaskId);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            this.sessions.set(id, { transport, server });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            this.sessions.delete(transport.sessionId);
          }
        };
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE' || req.method === 'POST') {
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: sessionId
              ? 'Invalid or expired Mcp-Session-Id.'
              : 'Bad Request: Initialize a session first or provide a valid Mcp-Session-Id.',
          },
          id: null,
        });
        return;
      }

      res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: `Method not allowed: ${req.method}` },
        id: null,
      });
    } catch (err: unknown) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
          id: null,
        });
      }
    }
  }

  async close(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(active.map(({ transport }) => transport.close()));
  }
}
