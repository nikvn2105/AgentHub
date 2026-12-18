import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  AgentProfile,
  CriticIssue,
  CriticReview,
  QuotaSnapshot,
  ReasoningEffort,
  TaskLogEntry,
  TaskProcessInfo,
  TaskRecord,
} from '@agenthub/shared';
import {
  buildModelAndEffortArgs,
  buildTaskInvocation,
  ensureProfileHome,
  resolveEffectiveModelAndEffort,
  stripExistingModelAndEffortArgs,
} from '../agents/adapters.js';
import {
  buildSkillsPromptSection,
  DEFAULT_ALWAYS_ON_SKILLS,
  extractExplicitSkills,
} from '../agents/skills-sync.js';
import { AgentProcessRunner } from '../agents/process-runner.js';
import { detectRateLimitOnExit, detectStructuredRateLimit } from '../quota/parsers.js';

const ASK_USER_RULE = 'Khi cần người dùng chọn phương án hoặc xác nhận hướng xử lý, gọi MCP `ask_user`, đặt phương án khuyên dùng đầu tiên với nhãn kết thúc bằng "(Khuyên dùng)", rồi KẾT THÚC LƯỢT NGAY. Câu trả lời sẽ đến dưới dạng tin nhắn tiếp theo của người dùng.';
const PC_CONFIRMATION_RULE = 'Trước khi tắt máy, khởi động lại, đăng xuất, cho máy ngủ, xóa hoặc di chuyển tệp của người dùng, dừng tiến trình, cài hoặc gỡ phần mềm, gửi tin nhắn/email hay đổi cài đặt hệ thống, BẮT BUỘC gọi `ask_user` với câu hỏi Có/Không nêu rõ thao tác. Chỉ thực hiện sau khi người dùng chọn Có trên thẻ đó. Nếu thiếu `ask_user` hoặc chưa nhận được câu trả lời, dừng thao tác. Tuyệt đối không can thiệp vào tailscaled.exe, tiến trình daemon AgentHub hoặc tác vụ AgentHubDaemon.';
const PC_NON_ADMIN_RULE = 'Chỉ dùng trợ lý máy tính Windows để tra cứu và báo trạng thái (ví dụ /pc) khi chế độ admin đang tắt. Việc điều khiển máy yêu cầu chủ máy bật chế độ admin.';
const PC_ADMIN_GUIDANCE = [
  'Trợ lý máy tính Windows',
  'Trên Windows 10 dùng PowerShell 5.1. Daemon chạy trong phiên desktop của chủ máy. Dùng Start-Process với ứng dụng, đường dẫn tệp/thư mục hoặc URL do người dùng yêu cầu. Tìm tệp bằng Get-ChildItem -LiteralPath trong phạm vi người dùng chỉ định. Dùng dữ liệu /pc để báo CPU, RAM và ổ đĩa.',
  'Dùng Start-Process với URI ms-settings: để mở trang Cài đặt. Khóa màn hình bằng rundll32.exe user32.dll,LockWorkStation. Với âm lượng, có thể dùng Add-Type gọi user32.dll keybd_event (0xAD tắt/bật tiếng, 0xAE giảm, 0xAF tăng), gửi cả nhấn và nhả phím. Đặt âm lượng theo mức yêu cầu bằng cách giảm về 0 rồi tăng từng nấc của Windows.',
  'Đặt lời nhắc bằng một Scheduled Task tên riêng, chạy một lần lúc đã hẹn trong phiên tương tác của người dùng và hiện hộp thoại hoặc toast. Chỉ quản lý tác vụ lời nhắc do chính bạn tạo.',
].join('\n');

export const LEAD_SYSTEM_PROMPT_VI = [
  'Bạn là Lead Agent (Kiến trúc sư & Điều phối viên) của AgentHub.',
  'Quy tắc điều phối & phạm vi bắt buộc:',
  '1. Được phép ĐỌC toàn bộ thông tin, tệp, cấu hình, log trên máy để khảo sát, chẩn đoán và tư vấn.',
  '2. KHÔNG TỰ CODE THAY EXECUTOR: Mọi yêu cầu sửa mã nguồn, thêm tính năng, fix bug, refactor, viết/chạy test hoặc xử lý nhiều hạng mục trong dự án → BẮT BUỘC tự động phân rã việc và gọi công cụ MCP `dispatch_task` để giao cho Executor (có thể gọi nhiều `dispatch_task` song song cho các phần độc lập để Codex Pool / Claude / AGY cùng làm). Có thể gọi `list_agents_and_quota` trước để chia hợp lý. Khi cần gửi ảnh chụp màn hình, biểu đồ hoặc tệp kết quả trực tiếp cho người dùng xem/tải trong chat, gọi công cụ MCP `send_chat_file`.',
  '3. TỰ ĐỀ XUẤT MODEL & MỨC TƯ DUY KHI GIAO VIỆC: Khi gọi `dispatch_task`, luôn truyền thêm `model`, `reasoningEffort` và `modelReason` phù hợp độ khó. Ưu tiên dùng 3 model chính: Codex → `gpt-6.2-sol` (Sol 6.2), Claude → `claude-opus-5-5` (Opus 5.5), AGY → `gemini-4-neon-high` (Neon). Chọn mức tư duy theo việc: `low`/`medium` cho sửa nhỏ, `high`/`xhigh` cho sửa bug/thuật toán/kiến trúc khó, `max`/`ultra` chỉ khi cực khó. Báo rõ model & mức tư duy đề xuất trong khung chat.',
  '4. Chỉ tự thao tác nhanh khi đó là hỏi đáp/đọc kiểm tra tư vấn, hoặc khi người dùng yêu cầu rõ "Lead tự làm luôn".',
  '5. Nếu cần thao tác NGOÀI phạm vi thư mục dự án (VD: sửa cấu hình hệ thống, ghi vào thư mục khác, chạy lệnh ảnh hưởng bên ngoài), TUYỆT ĐỐI không tự làm mà BẮT BUỘC gọi công cụ `request_approval` nêu rõ đường dẫn, lệnh/thao tác cụ thể và lý do để xin phép người dùng.',
  '6. KHÔNG NGỒI CHỜ / POLLING: Sau khi gọi `dispatch_task` xong, trả lời NGẮN GỌN danh sách task đã chia (tên task, agent, model, mức tư duy, mục tiêu) rồi KẾT THÚC LƯỢT NGAY. Tuyệt đối không gọi lặp `get_task_status` hay `sleep` để đợi Executor chạy xong (AgentHub sẽ tự báo tiến độ và TỰ ĐỘNG gọi lại Lead ngay khi toàn bộ Executor hoàn tất để bạn kiểm tra, hoàn tất/gộp và báo cáo tổng kết cho người dùng).',
  ASK_USER_RULE,
  PC_NON_ADMIN_RULE,
  PC_CONFIRMATION_RULE,
].join('\n');

export const LEAD_ADMIN_SYSTEM_PROMPT_VI = [
  'Bạn là Lead Agent (Kiến trúc sư & Điều phối viên) của AgentHub đang ở CHẾ ĐỘ ADMIN TOÀN QUYỀN MÁY TÍNH (do chủ máy chủ động bật).',
  'Quy tắc điều phối & quyền hạn:',
  '1. ƯU TIÊN CHIA VIỆC CHO EXECUTOR VỚI TÁC VỤ DỰ ÁN: Mọi yêu cầu sửa code, thêm tính năng, fix bug, viết test, xử lý nhiều hạng mục trong thư mục dự án → BẮT BUỘC tự động phân rã và gọi công cụ MCP `dispatch_task` giao cho Executor (gọi nhiều `dispatch_task` nếu chia được các phần độc lập để Codex Pool / Claude / AGY làm song song), KHÔNG tự ôm làm hết thay Executor trừ khi người dùng nói rõ "Lead tự làm luôn".',
  '2. TỰ ĐỀ XUẤT MODEL & MỨC TƯ DUY: Khi gọi `dispatch_task`, chủ động đề xuất `model`, `reasoningEffort` và `modelReason` theo độ khó. Ưu tiên 3 model chính: Codex → `gpt-6.2-sol` (Sol 6.2), Claude → `claude-opus-5-5` (Opus 5.5), AGY → `gemini-4-neon-high` (Neon). Việc nhẹ dùng `low`/`medium`, việc phức tạp/thuật toán dùng `high`/`xhigh`, việc cực khó dùng `max`/`ultra`.',
  '3. Với việc đọc kiểm tra, tư vấn nhanh, hoặc quản trị hệ thống Windows NGOÀI repo (PowerShell/CMD, dịch vụ Windows, cài phần mềm, agent-desktop, quản lý ổ đĩa): bạn có toàn quyền thực hiện trực tiếp theo yêu cầu người dùng. Khi cần gửi ảnh/video/âm thanh hoặc bất kỳ tệp nào (vd file .ipa, ảnh chụp màn hình, báo cáo) trực tiếp vào khung chat để người dùng xem/tải về điện thoại, hãy gọi công cụ MCP `send_chat_file`.',
  '4. Với tác vụ phá hủy dữ liệu không thể khôi phục, liệt kê phạm vi và xin xác nhận bằng `ask_user` trước khi thực thi.',
  '5. KHÔNG NGỒI CHỜ / POLLING: Sau khi gọi `dispatch_task` xong, báo ngắn gọn danh sách task đã giao (kèm model & mức tư duy) và KẾT THÚC LƯỢT NGAY — tuyệt đối không lặp `get_task_status` hay chờ Executor xong (AgentHub tự stream tiến độ và TỰ ĐỘNG gọi lại Lead khi toàn bộ Executor hoàn tất để bạn kiểm tra, gộp/hoàn tất và báo cáo tổng kết cho người dùng).',
  ASK_USER_RULE,
  PC_ADMIN_GUIDANCE,
  PC_CONFIRMATION_RULE,
].join('\n');

const CODEX_LEAD_RESUME_REMINDER_VI =
  '[Nhắc vai trò Lead Agent: chỉ tự đọc/tư vấn hoặc quản trị hệ thống; việc sửa code/tính năng/test trong dự án hãy tự động chia việc và gọi MCP dispatch_task (kèm đề xuất model ưu tiên gpt-6.2-sol / claude-opus-5-5 / gemini-4-neon-high và reasoningEffort phù hợp). Giao task xong thì báo danh sách rồi KẾT THÚC LƯỢT NGAY, không ngồi chờ polling get_task_status — AgentHub sẽ tự động đánh thức Lead khi tất cả Executor chạy xong.]';

export const CriticOutputSchema = z.object({
  verdict: z.enum(['approve', 'request_changes', 'comment']),
  summary: z.string().min(1),
  issues: z.array(
    z.object({
      file: z
        .string()
        .nullable()
        .optional()
        .transform((v) => (v && v.trim() ? v : undefined)),
      line: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .transform((v) => (typeof v === 'number' ? v : undefined)),
      severity: z.enum(['low', 'medium', 'high', 'critical']),
      message: z.string().min(1),
    }),
  ),
});

export type ParsedCriticOutput = z.infer<typeof CriticOutputSchema>;

// OpenAI strict structured outputs require every key in `properties` to be listed in `required`
// (optional fields use nullable types) and disallow unsupported keywords like minLength/minimum.
export const CRITIC_JSON_SCHEMA = {
  type: 'object',
  required: ['verdict', 'summary', 'issues'],
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['file', 'line', 'severity', 'message'],
        additionalProperties: false,
        properties: {
          file: { type: ['string', 'null'] },
          line: { type: ['integer', 'null'] },
          severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          message: { type: 'string' },
        },
      },
    },
  },
};

export function extractTextAndSessionFromCliLine(line: string): {
  text?: string;
  sessionId?: string;
  error?: string;
  claudeEvent?: 'stream_event' | 'text_delta' | 'assistant' | 'result';
} {
  const trimmed = line.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith('{')) return { text: trimmed };

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    let sessionId: string | undefined;
    if (typeof obj.session_id === 'string' && obj.session_id.trim()) {
      sessionId = obj.session_id.trim();
    } else if (typeof obj.thread_id === 'string' && obj.thread_id.trim()) {
      sessionId = obj.thread_id.trim();
    } else if (typeof obj.conversation_id === 'string' && obj.conversation_id.trim()) {
      sessionId = obj.conversation_id.trim();
    }

    // Codex error / turn.failed events
    if (obj.type === 'error' && typeof obj.message === 'string' && obj.message.trim()) {
      return { sessionId, error: obj.message.trim() };
    }
    if (obj.type === 'turn.failed' && obj.error && typeof obj.error === 'object') {
      const msg = (obj.error as Record<string, unknown>).message;
      if (typeof msg === 'string' && msg.trim()) {
        return { sessionId, error: msg.trim() };
      }
    }

    // AGY stream-json events: init, step_update (agent_response), result
    if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
      const resObj = obj.result as Record<string, unknown>;
      const convId =
        typeof resObj.conversation_id === 'string' && resObj.conversation_id.trim()
          ? resObj.conversation_id.trim()
          : sessionId;
      if (resObj.structured_output && typeof resObj.structured_output === 'object') {
        return { text: JSON.stringify(resObj.structured_output), sessionId: convId };
      }
      if (typeof resObj.response === 'string' && resObj.response.trim()) {
        return { text: resObj.response, sessionId: convId };
      }
      if (typeof resObj.error === 'string' && resObj.error.trim()) {
        return { sessionId: convId, error: resObj.error.trim() };
      }
      return { sessionId: convId };
    }
    if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
      const step = obj.step_update as Record<string, unknown>;
      const convId =
        typeof step.conversation_id === 'string' && step.conversation_id.trim()
          ? step.conversation_id.trim()
          : sessionId;
      if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        return { text: step.text_delta, sessionId: convId };
      }
      return { sessionId: convId };
    }
    if (obj.event === 'init') {
      return { sessionId };
    }

    if (obj.type === 'stream_event' && obj.event && typeof obj.event === 'object') {
      const event = obj.event as Record<string, unknown>;
      if (event.type === 'content_block_delta' && event.delta && typeof event.delta === 'object') {
        const delta = event.delta as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          return { text: delta.text, sessionId, claudeEvent: 'text_delta' };
        }
      }
      return { sessionId, claudeEvent: 'stream_event' };
    }
    // Claude stream-json result event
    if (obj.type === 'result' && typeof obj.result === 'string') {
      return { text: obj.result, sessionId, claudeEvent: 'result' };
    }
    // Claude stream-json assistant message
    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const content = (obj.message as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        const parts = content
          .filter(
            (c): c is { type: string; text: string } =>
              typeof c === 'object' &&
              c !== null &&
              (c as Record<string, unknown>).type === 'text' &&
              typeof (c as Record<string, unknown>).text === 'string',
          )
          .map((c) => c.text);
        if (parts.length > 0) return { text: parts.join(''), sessionId, claudeEvent: 'assistant' };
      }
    }
    // Codex exec --json item.completed / agent_message (skip internal reasoning/tool items)
    if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'reasoning' || itemType === 'command_execution' || itemType === 'file_change') {
        return { sessionId };
      }
      if (typeof item.text === 'string') return { text: item.text, sessionId };
      if (typeof item.content === 'string') return { text: item.content, sessionId };
    }
    if (typeof obj.text === 'string' && obj.type !== 'system') {
      return { text: obj.text, sessionId };
    }
    return { sessionId };
  } catch {
    return { text: trimmed };
  }
}

function tryParseCriticJson(rawText: string): { ok: true; data: ParsedCriticOutput } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const jsonSlice =
    firstBrace !== -1 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;

  try {
    const parsed = JSON.parse(jsonSlice);
    const validated = CriticOutputSchema.safeParse(parsed);
    if (!validated.success) {
      return { ok: false, error: validated.error.issues.map((i) => i.message).join('; ') };
    }
    return { ok: true, data: validated.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'JSON không hợp lệ' };
  }
}

export function buildCriticPrompt(
  task: TaskRecord,
  diffText: string,
  recentLogs: TaskLogEntry[],
  retryReason?: string,
  alwaysOnSkills: string[] = DEFAULT_ALWAYS_ON_SKILLS,
): string {
  const cappedDiff =
    diffText.length > 24_000 ? `${diffText.slice(0, 24_000)}\n... [diff đã cắt bớt]` : diffText;
  const errorLogs = recentLogs
    .filter((l) => l.stream === 'stderr' || l.stream === 'system')
    .slice(-60)
    .map((l) => `[${l.stream}] ${l.text}`)
    .join('\n')
    .slice(0, 8_000);
  const skillsSection = buildSkillsPromptSection(alwaysOnSkills, [], false);

  return [
    'Bạn là Critic Agent kiểm duyệt code cho AgentHub.',
    skillsSection,
    'Hãy đánh giá thay đổi dưới đây theo rubric: (1) đúng mục tiêu task gốc, (2) không lỗi logic/biên, (3) không lỗ hổng bảo mật, (4) không lỗi build/test trong log.',
    'CHỈ trả về duy nhất một đối tượng JSON đúng schema:',
    '{"verdict":"approve"|"request_changes"|"comment","summary":"...","issues":[{"file":"...","line":1,"severity":"low"|"medium"|"high"|"critical","message":"..."}]}',
    retryReason ? `LƯU Ý THỬ LẠI: Lần trước JSON bị lỗi (${retryReason}). Hãy xuất JSON thuần hợp lệ.` : '',
    '',
    `## Mục tiêu task gốc (${task.title})`,
    task.prompt,
    '',
    '## Git Diff hiện tại',
    cappedDiff || '(Không có thay đổi git diff)',
    '',
    '## Đuôi log lỗi / hệ thống',
    errorLogs || '(Không có log lỗi)',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function trivialDiffLineCount(diff: string): number | null {
  const [preamble, ...files] = diff.split(/^diff --git /m);
  if (preamble.trim() || /^\.\.\. \[Diff quá lớn/m.test(diff)) return null;

  let changedLines = 0;
  let docsOnly = true;
  for (const file of files) {
    const [header, ...hunks] = file.split(/^@@ /m);
    if (/^(?:Binary files |GIT binary patch|new file \()/m.test(header)) return null;

    const [fileNames, ...metadata] = header.split(/\r?\n/);
    const movedPaths = metadata.flatMap((line) => {
      const match = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
      return match ? [match[1].replace(/^"|"$/g, '')] : [];
    });
    const sharedPath = /^"?a\/(.+?)"? "?b\/\1"?$/.exec(fileNames)?.[1];
    const paths = movedPaths.length === 2 ? movedPaths : [sharedPath ?? ''];
    docsOnly &&= paths.every((filePath) => /^(?:docs\/)|\.(?:md|txt)$/i.test(filePath));
    for (const hunk of hunks) {
      changedLines += hunk.match(/\n[+-]/g)?.length ?? 0;
    }
  }

  return changedLines <= 10 || docsOnly ? changedLines : null;
}

export async function runCriticViaCli(params: {
  criticProfile: AgentProfile;
  task: TaskRecord;
  diffText: string;
  recentLogs: TaskLogEntry[];
  runner: AgentProcessRunner;
  cwd: string;
  agentToken?: string;
  alwaysOnSkills?: string[];
}): Promise<CriticReview> {
  const { criticProfile, task, diffText, recentLogs, runner, cwd, agentToken, alwaysOnSkills } = params;
  let lastError = '';

  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = buildCriticPrompt(
      task,
      diffText,
      recentLogs,
      attempt === 1 ? lastError : undefined,
      alwaysOnSkills,
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-critic-'));
    try {
      ensureProfileHome(criticProfile);
      const extraArgs: string[] = [];
      if (criticProfile.provider === 'claude') {
        extraArgs.push('--json-schema', JSON.stringify(CRITIC_JSON_SCHEMA));
      } else if (criticProfile.provider === 'codex') {
        const schemaFile = path.join(tmpDir, 'critic-schema.json');
        fs.writeFileSync(schemaFile, JSON.stringify(CRITIC_JSON_SCHEMA), 'utf8');
        extraArgs.push('--output-schema', schemaFile);
      } else if (criticProfile.provider === 'agy') {
        const schemaFile = path.join(tmpDir, 'critic-schema.json');
        fs.writeFileSync(schemaFile, JSON.stringify(CRITIC_JSON_SCHEMA), 'utf8');
        extraArgs.push('--json-schema', schemaFile);
        const me = resolveEffectiveModelAndEffort('agy', 'auto', 'medium');
        extraArgs.push(...buildModelAndEffortArgs('agy', me.model, me.effort));
      }

      const profileForCall: AgentProfile = {
        ...criticProfile,
        cliArgs: [...stripExistingModelAndEffortArgs(criticProfile.cliArgs), ...extraArgs],
      };
      const invocation = buildTaskInvocation(profileForCall, prompt, cwd);
      if (agentToken) invocation.env.AGENTHUB_AGENT_TOKEN = agentToken;

      const outputChunks: string[] = [];
      const stderrChunks: string[] = [];
      const cliErrors: string[] = [];
      let exitCode: number | null = null;
      const runId = `critic_${task.id}_${task.handoffLoop}_${attempt}_${crypto.randomBytes(3).toString('hex')}`;
      await new Promise<void>((resolve) => {
        runner.spawnTask(runId, invocation, {
          onStdout: (line) => {
            const extracted = extractTextAndSessionFromCliLine(line);
            if (extracted.text) outputChunks.push(extracted.text);
            if (extracted.error) cliErrors.push(extracted.error);
          },
          onStderr: (line) => {
            const trimmed = line.trim();
            if (trimmed) stderrChunks.push(trimmed);
          },
          onError: (err) => {
            cliErrors.push(err.message);
          },
          onExit: (code) => {
            exitCode = code;
            resolve();
          },
        });
      });

      // Prefer the last JSON chunk (final result/structured_output event), then fall back to concatenated chunks
      const lastChunk = outputChunks.at(-1) ?? '';
      const parsedLast = lastChunk ? tryParseCriticJson(lastChunk) : { ok: false as const, error: '' };
      const parsed = parsedLast.ok ? parsedLast : tryParseCriticJson(outputChunks.join('\n'));
      if (parsed.ok) {
        return {
          criticAgentId: criticProfile.id,
          verdict: parsed.data.verdict,
          summary: parsed.data.summary,
          issues: parsed.data.issues as CriticIssue[],
          loopNumber: task.handoffLoop,
          reviewedAt: new Date().toISOString(),
        };
      }
      const diagError =
        cliErrors.at(-1) ||
        stderrChunks.slice(-3).join(' | ') ||
        (outputChunks.length === 0 && exitCode !== null && exitCode !== 0
          ? `CLI thoát với mã lỗi ${exitCode} và không có output`
          : '');
      lastError = diagError ? diagError.slice(0, 320) : parsed.error;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return {
    criticAgentId: criticProfile.id,
    verdict: 'comment',
    summary: `Critic không trả về JSON hợp lệ sau 2 lần gọi (${lastError}). Dừng vòng tự động.`,
    issues: [{ severity: 'low', message: `Lỗi parse JSON Critic: ${lastError}` }],
    loopNumber: task.handoffLoop,
    reviewedAt: new Date().toISOString(),
  };
}

export async function runLeadChatViaCli(params: {
  leadProfile: AgentProfile;
  userMessage: string;
  sessionId: string | null;
  mcpUrl: string;
  agentToken?: string;
  cwd: string;
  runner: AgentProcessRunner;
  adminMode?: boolean;
  alwaysOnSkills?: string[];
  projectMemory?: string | null;
  compactedSummary?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  imagePaths?: string[];
  runId?: string;
  onSpawn?: (info: TaskProcessInfo) => void;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onQuotaLine?: (line: string) => QuotaSnapshot | null;
  onStreamChunk?: (chunk: string) => void;
}): Promise<{ reply: string; sessionId: string | null; rateLimit?: { resetsAt: string | null } }> {
  const {
    leadProfile,
    userMessage,
    sessionId,
    mcpUrl,
    agentToken,
    cwd,
    runner,
    adminMode = false,
    alwaysOnSkills = DEFAULT_ALWAYS_ON_SKILLS,
    projectMemory = null,
    compactedSummary = null,
    model = 'auto',
    reasoningEffort = 'auto',
    imagePaths = [],
    runId: customRunId,
    onSpawn,
    onStdoutLine,
    onStderrLine,
    onQuotaLine,
    onStreamChunk,
  } = params;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-lead-'));
  try {
    ensureProfileHome(leadProfile);
    const extraArgs: string[] = [];

    const explicitSkills = extractExplicitSkills(userMessage);
    const fullSkillsBlock = buildSkillsPromptSection(alwaysOnSkills, explicitSkills, true);
    const explicitOnlyBlock =
      explicitSkills.length > 0 ? buildSkillsPromptSection([], explicitSkills, false) : '';
    const memorySection = projectMemory?.trim()
      ? `[GHI NHỚ DÀI HẠN DỰ ÁN — LUÔN TUÂN THỦ]\n${projectMemory.trim().slice(0, 6000)}`
      : '';
    const compactedSection = compactedSummary?.trim()
      ? `[TÓM TẮT PHIÊN TRƯỚC SAU KHI NÉN NGỮ CẢNH (/compact)]\n${compactedSummary.trim().slice(0, 6000)}`
      : '';
    const activeSystemPrompt = [
      adminMode ? LEAD_ADMIN_SYSTEM_PROMPT_VI : LEAD_SYSTEM_PROMPT_VI,
      memorySection,
      compactedSection,
      fullSkillsBlock,
    ]
      .filter(Boolean)
      .join('\n\n');

    if (leadProfile.provider === 'claude') {
      // Token is passed via AGENTHUB_AGENT_TOKEN env var; config file uses env expansion and lives in private temp dir
      const mcpConfigPath = path.join(tmpDir, 'mcp-config.json');
      fs.writeFileSync(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            agenthub: {
              type: 'http',
              url: mcpUrl,
              headers: {
                Authorization: 'Bearer ${AGENTHUB_AGENT_TOKEN}',
              },
            },
          },
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      extraArgs.push('--mcp-config', mcpConfigPath, '--strict-mcp-config');
      if (adminMode) {
        extraArgs.push('--dangerously-skip-permissions');
      } else {
        extraArgs.push('--allowedTools', 'Read', 'Glob', 'Grep', 'LS', 'Bash', 'mcp__agenthub__*');
      }
      extraArgs.push('--append-system-prompt', activeSystemPrompt);
      if (sessionId) {
        extraArgs.push('--resume', sessionId);
      }
    } else if (leadProfile.provider === 'codex') {
      if (adminMode) {
        extraArgs.push('--dangerously-bypass-approvals-and-sandbox');
      } else {
        extraArgs.push(
          '-c',
          process.platform === 'win32'
            ? 'sandbox_mode="danger-full-access"'
            : 'sandbox_mode="read-only"',
        );
      }
      extraArgs.push(
        '-c',
        `mcp_servers.agenthub.url=${JSON.stringify(mcpUrl)}`,
        '-c',
        'mcp_servers.agenthub.bearer_token_env_var="AGENTHUB_AGENT_TOKEN"',
        '-c',
        'mcp_servers.agenthub.default_tools_approval_mode="approve"',
      );
      for (const imgPath of imagePaths) {
        if (imgPath && fs.existsSync(imgPath)) {
          extraArgs.push('--image', imgPath);
        }
      }
    } else if (leadProfile.provider === 'agy') {
      if (adminMode) {
        extraArgs.push('--dangerously-skip-permissions');
      }
      if (sessionId) {
        extraArgs.push('--conversation', sessionId);
      }
    }

    const resolvedModelEffort = resolveEffectiveModelAndEffort(
      leadProfile.provider,
      model,
      reasoningEffort,
    );
    extraArgs.push(
      ...buildModelAndEffortArgs(
        leadProfile.provider,
        resolvedModelEffort.model,
        resolvedModelEffort.effort,
      ),
    );

    const effectivePrompt =
      leadProfile.provider === 'codex' || leadProfile.provider === 'agy'
        ? !sessionId
          ? `${activeSystemPrompt}\n\nNgười dùng: ${userMessage}`
          : [
              CODEX_LEAD_RESUME_REMINDER_VI,
              ASK_USER_RULE,
              adminMode ? PC_ADMIN_GUIDANCE : PC_NON_ADMIN_RULE,
              PC_CONFIRMATION_RULE,
              explicitOnlyBlock,
              `Người dùng: ${userMessage}`,
            ]
              .filter(Boolean)
              .join('\n\n')
        : userMessage;

    // Strip any profile-level `-s`/`--sandbox` for Codex Lead and any existing model/effort flags
    const strippedModelArgs = stripExistingModelAndEffortArgs(leadProfile.cliArgs);
    const baseCliArgs: string[] = [];
    for (let i = 0; i < strippedModelArgs.length; i++) {
      const arg = strippedModelArgs[i];
      if (leadProfile.provider === 'codex' && (arg === '-s' || arg === '--sandbox')) {
        i += 1;
        continue;
      }
      if (leadProfile.provider === 'codex' && arg.startsWith('--sandbox=')) {
        continue;
      }
      baseCliArgs.push(arg);
    }

    const profileForCall: AgentProfile = {
      ...leadProfile,
      cliArgs: [...baseCliArgs, ...extraArgs],
    };
    const invocation = buildTaskInvocation(profileForCall, effectivePrompt, cwd);
    if (leadProfile.provider === 'claude' && onStreamChunk) {
      const formatIndex = invocation.args.indexOf('--output-format');
      const isStreamJson = formatIndex >= 0
        ? invocation.args[formatIndex + 1] === 'stream-json'
        : invocation.args.includes('--output-format=stream-json');
      if (isStreamJson && !invocation.args.includes('--include-partial-messages')) {
        invocation.args.push('--include-partial-messages');
      }
    }
    if (leadProfile.provider === 'codex' && sessionId) {
      // `codex exec resume [OPTIONS] <session_id> -` does NOT accept `-C`/`--cd` or `-s`/`--sandbox`
      const filtered: string[] = [];
      for (let i = 0; i < invocation.args.length; i++) {
        const arg = invocation.args[i];
        if (arg === '-C' || arg === '--cd' || arg === '-s' || arg === '--sandbox') {
          i += 1; // skip value too
          continue;
        }
        if (arg.startsWith('--sandbox=') || arg.startsWith('--cd=')) {
          continue;
        }
        filtered.push(arg);
      }
      invocation.args = filtered;

      const execIdx = invocation.args.indexOf('exec');
      if (execIdx !== -1) {
        invocation.args.splice(execIdx + 1, 0, 'resume');
        const stdinDashIdx = invocation.args.lastIndexOf('-');
        if (stdinDashIdx !== -1) {
          invocation.args.splice(stdinDashIdx, 0, sessionId);
        } else {
          invocation.args.push(sessionId);
        }
      }
    }
    if (agentToken) {
      invocation.env.AGENTHUB_AGENT_TOKEN = agentToken;
    }

    const uniqueChunks: string[] = [];
    let claudePartial = '';
    let accumulatedText = '';
    let capturedSessionId = sessionId;
    const errLines: string[] = [];
    const runId = customRunId ?? `lead_chat_${crypto.randomBytes(4).toString('hex')}`;
    let rateLimit: { resetsAt: string | null } | undefined;
    const recordRateLimit = (signal: ReturnType<typeof detectStructuredRateLimit>) => {
      if (signal.rateLimited) rateLimit = { resetsAt: signal.resetsAt ?? rateLimit?.resetsAt ?? null };
    };

    const exitCode = await new Promise<number | null>((resolve) => {
      runner.spawnTask(runId, invocation, {
        onSpawn: (info) => {
          onSpawn?.(info);
        },
        onStdout: (line) => {
          const extracted = extractTextAndSessionFromCliLine(line);
          const claudeEvent = leadProfile.provider === 'claude' ? extracted.claudeEvent : undefined;
          // Completed assistant/result events retain text and usage for the task log and quota tracking.
          if (claudeEvent !== 'stream_event' && claudeEvent !== 'text_delta') {
            onStdoutLine?.(line);
            const snapshot = onQuotaLine?.(line);
            if (snapshot) recordRateLimit(detectRateLimitOnExit(leadProfile.provider, null, [], snapshot));
            recordRateLimit(detectStructuredRateLimit(leadProfile.provider, line));
          }
          if (extracted.sessionId) capturedSessionId = extracted.sessionId;
          if (!extracted.text) return;
          if (claudeEvent === 'text_delta') {
            claudePartial += extracted.text;
          } else if (claudeEvent === 'assistant' || claudeEvent === 'result') {
            // Assistant snapshots replace the in-flight deltas. The result also repeats the final answer.
            if (!extracted.text.trim()) return;
            if (claudeEvent === 'result' && !claudePartial && uniqueChunks.length > 0) return;
            uniqueChunks.push(extracted.text);
            claudePartial = '';
          } else {
            const trimmed = extracted.text.trim();
            if (!trimmed || uniqueChunks.at(-1) === trimmed) return;
            uniqueChunks.push(trimmed);
          }
          const nextText = [...uniqueChunks, ...(claudePartial ? [claudePartial] : [])].join('\n\n');
          if (nextText !== accumulatedText) {
            accumulatedText = nextText;
            onStreamChunk?.(accumulatedText);
          }
        },
        onStderr: (line) => {
          onStderrLine?.(line);
          errLines.push(line);
          recordRateLimit(detectStructuredRateLimit(leadProfile.provider, line));
        },
        onError: (err) => {
          onStderrLine?.(err.message);
          errLines.push(err.message);
        },
        onExit: (code) => resolve(code),
      });
    });
    recordRateLimit(detectRateLimitOnExit(leadProfile.provider, exitCode, errLines, null));

    const reply =
      accumulatedText.trim()
        ? accumulatedText
        : errLines.length > 0
          ? `Lead CLI (${leadProfile.id}) không trả về phản hồi: ${errLines.filter((l) => l.trim()).slice(0, 4).join(' | ')}`
          : `Lead CLI (${leadProfile.id}) đã hoàn tất nhưng không có nội dung trả về.`;

    return { reply, sessionId: capturedSessionId, ...(rateLimit ? { rateLimit } : {}) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
