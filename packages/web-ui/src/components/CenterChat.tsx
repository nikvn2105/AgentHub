import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  Send,
  ShieldCheck,
  ShieldAlert,
  Zap,
  Check,
  X,
  Play,
  User,
  FileCode2,
  History,
  FolderPlus,
  Plus,
  Sparkles,
  ChevronDown,
  ChevronUp,
  Copy,
  Clock,
  Terminal,
  FilePenLine,
  Brain,
  Paperclip,
  Mic,
  MicOff,
  Image as ImageIcon,
  FileText,
  ArrowDown,
  BookOpen,
  RotateCcw,
  Minimize2,
  GitBranch,
  ListEnd,
} from 'lucide-react';
import {
  AgentProfile,
  AgentProvider,
  ApprovalRequest,
  AutonomyMode,
  ChatAttachment,
  ChatMessage,
  ChatSearchMatch,
  DiffFileSummary,
  HubSettings,
  PROVIDER_MODEL_CATALOG,
  PROVIDER_PRIORITY_MODEL,
  QuotaSnapshot,
  REASONING_EFFORT_OPTIONS,
  ReasoningEffort,
  TaskRecord,
  toSpokenReply,
} from '@agenthub/shared';
import { apiRequest, loadTaskDiffFiles, uploadMediaFile } from '../api/client';
import { AgentAvatar } from './AgentAvatar';
import { ChatMediaList, formatBytes } from './ChatMedia';
import { MarkdownMessage } from './MarkdownMessage';
import {
  deriveTaskTelemetry,
  formatContextDisplay,
  formatDurationCompact,
  isTaskActiveStatus,
  useLiveClock,
} from '../utils/agent-activity';

function QuestionCard({ message }: { message: ChatMessage }) {
  const groupId = useId();
  const [selections, setSelections] = useState<Partial<Record<number, string[]>>>({});
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [saved, setSaved] = useState<ChatMessage>();
  const [error, setError] = useState('');
  const questions = message.questions ?? [];
  const answered = message.answeredAt ? message : saved;
  const usesNote = questions.some((_, index) => selections[index]?.length === 0);
  const canSend = questions.every((_, index) => selections[index] !== undefined) &&
    (!usesNote || Boolean(note.trim()));

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || sending || answered) return;
    setSending(true);
    setError('');
    try {
      const result = await apiRequest<{ message: ChatMessage }>(
        `/api/chat/questions/${encodeURIComponent(message.id)}/answer`,
        {
          method: 'POST',
          body: JSON.stringify({ answers: selections, note: usesNote ? note.trim() : undefined }),
        },
      );
      setSaved(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không gửi được câu trả lời.');
    } finally {
      setSending(false);
    }
  }

  const optionClass = 'flex min-h-11 items-center gap-3 rounded-lg border border-hub-border px-3 py-2 cursor-pointer has-[:checked]:border-sky-500/70 has-[:checked]:bg-sky-500/10';
  const inputClass = 'h-4 w-4 shrink-0 accent-sky-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-sky-400';

  return (
    <form onSubmit={submit} className="space-y-4 break-words">
      {questions.map(({ question, header, options, multiSelect }, index) => {
        const selected = selections[index];
        const answers = answered?.answers?.[index] ?? [];
        const type = multiSelect ? 'checkbox' : 'radio';
        const groupName = `${groupId}-${index}`;
        return (
          <fieldset key={index} disabled={sending} className="min-w-0 space-y-2">
            <legend className="w-full pb-2 font-medium">
              {header?.trim() && (
                <span className="mb-1 inline-block max-w-full rounded-md bg-sky-500/15 px-2 py-0.5 text-xs text-sky-200">
                  {header}
                </span>
              )}
              <span className="block">{question}</span>
            </legend>
            {answered ? (
              <ul className="space-y-1 text-sky-200">
                {(answers.length ? answers : ['Khác']).map((label) => (
                  <li key={label} className="flex items-start gap-2">
                    <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="min-w-0">{label}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <>
                {options.map(({ label, description }) => (
                  <label key={label} className={optionClass}>
                    <input
                      type={type}
                      name={groupName}
                      className={inputClass}
                      checked={selected?.includes(label) ?? false}
                      onChange={(event) => {
                        let next = [label];
                        if (multiSelect) {
                          const current = selected ?? [];
                          next = event.target.checked ? [...current, label] : current.filter((item) => item !== label);
                        }
                        setSelections({ ...selections, [index]: next.length ? next : undefined });
                      }}
                    />
                    <span className="min-w-0">
                      <span className="block">{label}</span>
                      {description && <span className="block text-xs text-slate-300">{description}</span>}
                    </span>
                  </label>
                ))}
                <label className={optionClass}>
                  <input
                    type={type}
                    name={groupName}
                    className={inputClass}
                    checked={selected?.length === 0}
                    onChange={(event) => setSelections({ ...selections, [index]: event.target.checked ? [] : undefined })}
                  />
                  <span>Khác…</span>
                </label>
              </>
            )}
          </fieldset>
        );
      })}
      {answered ? (
        <div className="space-y-1">
          {answered.answerNote && <p className="whitespace-pre-wrap text-slate-200">Khác: {answered.answerNote}</p>}
          <p className="text-xs text-slate-400">Đã trả lời</p>
        </div>
      ) : (
        <>
          {usesNote && (
            <label className="block text-sm text-slate-200">
              Câu trả lời khác
              <input
                className="mt-1 min-h-11 w-full rounded-lg border border-hub-border bg-hub-bg px-3 text-base text-white"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                disabled={sending}
                required
              />
            </label>
          )}
          {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
          <button
            type="submit"
            aria-label="Gửi câu trả lời"
            disabled={!canSend || sending}
            className="min-h-11 w-full rounded-lg bg-sky-600 px-4 py-2 font-medium text-white hover:bg-sky-500 disabled:opacity-50 sm:w-auto"
          >
            {sending ? 'Đang gửi…' : 'Gửi'}
          </button>
        </>
      )}
    </form>
  );
}

export interface ApprovalCardProps {
  approval: ApprovalRequest;
  onResolve: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
}

const KIND_LABELS: Record<string, string> = {
  dispatch_task: 'Giao tác vụ mới',
  apply_result: 'Áp dụng kết quả Git',
  non_git_workspace: 'Chạy thư mục KHÔNG phải Git (không cô lập)',
  external_action: 'Hành động ngoài',
  merge_worktree: 'Gộp Worktree',
};

export const ApprovalCard: React.FC<ApprovalCardProps> = ({ approval, onResolve }) => {
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [fileDiffText, setFileDiffText] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const payload = approval.payload ?? {};
  const promptText = typeof payload.prompt === 'string' ? payload.prompt : null;
  const repoPath = typeof payload.repoPath === 'string' ? payload.repoPath : null;
  const agentInfo =
    typeof payload.executorTarget === 'string'
      ? payload.executorTarget
      : typeof payload.agentId === 'string'
        ? payload.agentId
        : null;
  const modeInfo =
    typeof payload.mode === 'string'
      ? payload.mode
      : typeof payload.autonomyMode === 'string'
        ? payload.autonomyMode
        : null;
  const quotaEstimate =
    typeof payload.quotaEstimate === 'string'
      ? payload.quotaEstimate
      : typeof payload.estimatedQuota === 'string'
        ? payload.estimatedQuota
        : 'Theo dõi tự động (rollout/stream)';
  const proposedModel = typeof payload.model === 'string' ? payload.model : null;
  const proposedEffort = typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort : null;
  const proposedReason = typeof payload.modelReason === 'string' ? payload.modelReason : null;
  const diffFiles = Array.isArray(payload.diffFiles)
    ? (payload.diffFiles as DiffFileSummary[])
    : [];
  const diffStat = typeof payload.diffStat === 'string' ? payload.diffStat : null;

  // Không cho duyệt nếu thiếu thông tin bắt buộc theo loại hành động
  const hasRequiredInfo = Boolean(
    approval.title.trim() &&
      approval.summary.trim() &&
      (approval.kind === 'apply_result'
        ? approval.taskId
        : promptText || repoPath || approval.taskId),
  );

  const handleOpenFileDiff = async (filePath: string) => {
    if (!approval.taskId) return;
    if (expandedFile === filePath) {
      setExpandedFile(null);
      setFileDiffText(null);
      return;
    }
    setExpandedFile(filePath);
    setLoadingDiff(true);
    try {
      const res = await apiRequest<{ diff: string }>(
        `/api/tasks/${approval.taskId}/diff/file?path=${encodeURIComponent(filePath)}`,
      );
      setFileDiffText(res.diff);
    } catch (err) {
      setFileDiffText(err instanceof Error ? err.message : 'Không thể tải diff file.');
    } finally {
      setLoadingDiff(false);
    }
  };

  return (
    <div className="rounded-xl bg-hub-card border border-amber-500/40 p-3 space-y-2.5 max-md:break-words">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-semibold">
              {KIND_LABELS[approval.kind] ?? approval.kind}
            </span>
            <span className="text-xs font-semibold text-slate-100">{approval.title}</span>
          </div>
          <div className="text-xs text-slate-300">{approval.summary}</div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {hasRequiredInfo ? (
            <button
              type="button"
              onClick={() => void onResolve(approval.id, 'approved')}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1 max-md:min-h-11 focus-visible:outline-sky-400"
            >
              <Check className="w-3.5 h-3.5" /> Duyệt & Chạy
            </button>
          ) : (
            <span className="px-2 py-1 rounded bg-rose-500/20 text-rose-300 text-[11px]">
              Thiếu thông tin bắt buộc — không thể duyệt
            </span>
          )}
          <button
            type="button"
            onClick={() => void onResolve(approval.id, 'rejected')}
            className="px-3 py-1.5 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 text-xs font-medium flex items-center gap-1 max-md:min-h-11 focus-visible:outline-sky-400"
          >
            <X className="w-3.5 h-3.5" /> Từ chối
          </button>
        </div>
      </div>

      {/* Metadata Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] bg-hub-bg/70 rounded-lg p-2 border border-hub-border">
        {repoPath && (
          <div className="truncate">
            <span className="text-slate-500">Repo: </span>
            <span className="font-mono text-slate-200" title={repoPath}>{repoPath}</span>
          </div>
        )}
        {agentInfo && (
          <div className="truncate">
            <span className="text-slate-500">Agent/Pool: </span>
            <span className="text-blue-300">{agentInfo}</span>
          </div>
        )}
        {modeInfo && (
          <div className="truncate">
            <span className="text-slate-500">Chế độ: </span>
            <span className="text-emerald-300">{modeInfo}</span>
          </div>
        )}
        <div className="truncate">
          <span className="text-slate-500">Ước lượng quota: </span>
          <span className="text-slate-300">{quotaEstimate}</span>
        </div>
        {(proposedModel || proposedEffort) && (
          <div className="sm:col-span-2 truncate" title={proposedReason ?? undefined}>
            <span className="text-slate-500">Model & Tư duy: </span>
            <span className="font-mono text-purple-300">
              {proposedModel || 'auto'}
              {proposedEffort ? ` • ${proposedEffort}` : ''}
            </span>
            {proposedReason && (
              <span className="text-slate-400"> — {proposedReason}</span>
            )}
          </div>
        )}
      </div>

      {/* Full Prompt */}
      {promptText && (
        <details className="text-[11px]" open>
          <summary className="cursor-pointer text-slate-400 hover:text-slate-200 select-none max-md:min-h-11 max-md:py-3 focus-visible:outline-sky-400">
            Prompt đầy đủ ({promptText.length} ký tự)
          </summary>
          <pre className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg bg-black/50 border border-hub-border p-2 font-mono text-[11px] text-slate-200">
            {promptText}
          </pre>
        </details>
      )}

      {/* Diff --stat & per-file diff for apply_result */}
      {(diffStat || diffFiles.length > 0) && (
        <div className="space-y-1.5 text-[11px]">
          {diffStat && (
            <pre className="rounded-lg bg-black/50 border border-hub-border p-2 font-mono text-[10px] max-md:text-[11px] text-slate-300 overflow-x-auto">
              {diffStat}
            </pre>
          )}
          {diffFiles.length > 0 && (
            <div className="space-y-1">
              {diffFiles.map((f) => (
                <div key={f.path} className="rounded border border-hub-border bg-hub-bg/60">
                  <button
                    type="button"
                    onClick={() => void handleOpenFileDiff(f.path)}
                    className="w-full px-2 py-1 flex items-center justify-between text-left hover:bg-hub-card/60 max-md:min-h-11 focus-visible:outline-sky-400"
                  >
                    <span className="font-mono text-slate-200 flex items-center gap-1 truncate">
                      <FileCode2 className="w-3 h-3 text-blue-400 shrink-0" />
                      {f.path}
                    </span>
                    <span className="text-[10px] shrink-0">
                      <span className="text-emerald-400">+{f.additions}</span>{' '}
                      <span className="text-rose-400">-{f.deletions}</span>
                    </span>
                  </button>
                  {expandedFile === f.path && (
                    <pre className="p-2 border-t border-hub-border bg-black/70 font-mono text-[10px] max-h-48 overflow-auto whitespace-pre-wrap text-slate-200">
                      {loadingDiff ? 'Đang tải diff...' : fileDiffText || '(Không có nội dung diff)'}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface CenterChatProps {
  conversationId: string;
  settings: HubSettings;
  profiles: AgentProfile[];
  snapshots?: Record<string, QuotaSnapshot>;
  skills?: Array<{ name: string; description: string }>;
  messages: ChatMessage[];
  searchTarget?: ChatSearchMatch;
  approvals: ApprovalRequest[];
  tasks: TaskRecord[];
  hasOlderChat?: boolean;
  loadingOlderChat?: boolean;
  onLoadOlderChat?: () => Promise<void>;
  onFindOlderUserMessage: (before: string) => Promise<ChatMessage | undefined>;
  onSendChat: (
    content: string,
    attachments?: ChatAttachment[],
    mode?: 'queue' | 'steer',
    voice?: boolean,
  ) => Promise<{ leadMsg: ChatMessage; question?: ChatMessage } | undefined>;
  onCreateProject: (name: string) => Promise<void>;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
  onResolveApproval: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  onSelectTask: (taskId: string, tab?: 'diff') => void;
}

const executorDiffSummaries = new Map<string, Promise<string | null>>();

function ExecutorDiffSummary({ taskId, completed, onSelectTask }: {
  taskId: string;
  completed: boolean;
  onSelectTask: CenterChatProps['onSelectTask'];
}) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const [summary, setSummary] = useState<string | null>(null);

  useEffect(() => {
    if (!completed) return;
    let active = true;
    const load = () => {
      let pending = executorDiffSummaries.get(taskId);
      if (!pending) {
        pending = loadTaskDiffFiles(taskId).then(({ files }) => {
          if (!files.length || files.some((file) => file.tooLarge && file.sizeBytes == null)) return null;
          if (files.some((file) => file.tooLarge)) return `${files.length} file`;
          const additions = files.reduce((total, file) => total + file.additions, 0);
          const deletions = files.reduce((total, file) => total + file.deletions, 0);
          return `+${additions} −${deletions} · ${files.length} file`;
        }).catch(() => {
          executorDiffSummaries.delete(taskId);
          return null;
        });
        executorDiffSummaries.set(taskId, pending);
      }
      void pending.then((result) => {
        if (active) setSummary(result);
      });
    };

    const card = markerRef.current?.parentElement;
    let observer: IntersectionObserver | undefined;
    if (executorDiffSummaries.has(taskId)) {
      load();
    } else if (card && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(([entry]) => {
        if (!active || !entry.isIntersecting) return;
        observer?.disconnect();
        load();
      });
      observer.observe(card);
    }
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [completed, taskId]);

  if (completed && !summary) return <span ref={markerRef} hidden />;
  return (
    <button
      type="button"
      aria-label={summary ? `Xem thay đổi · ${summary}` : 'Xem thay đổi'}
      onClick={() => onSelectTask(taskId, 'diff')}
      className="inline-flex items-center whitespace-nowrap rounded px-2 py-1 text-xs tabular-nums text-sky-300 hover:bg-sky-500/15 max-md:min-h-11 focus-visible:outline-sky-400"
    >
      {summary ?? 'Xem thay đổi'}
    </button>
  );
}

interface ChatSpeechRecognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: {
    resultIndex: number;
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
  }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

const HANDS_FREE_LABELS = {
  idle: 'Đang nghỉ',
  listening: 'Đang nghe',
  waiting: 'Đang chờ ZiK',
  speaking: 'Đang đọc',
};

interface HandsFreeSession {
  timer?: number;
  utterance?: SpeechSynthesisUtterance;
  interrupt?: () => void;
  errors: number;
}

const SLASH_COMMAND_SUGGESTIONS: Array<{
  cmd: string;
  insert: string;
  desc: string;
  instant: boolean;
}> = [
  { cmd: '/help', insert: '/help', desc: 'Xem toàn bộ lệnh nhanh', instant: true },
  { cmd: '/pc', insert: '/pc', desc: 'Xem CPU, RAM & ổ đĩa PC (0 quota)', instant: true },
  { cmd: '/quota', insert: '/quota', desc: 'Xem % quota 5h & tuần của mọi agent', instant: true },
  { cmd: '/status', insert: '/status', desc: 'Xem trạng thái tác vụ & thẻ chờ duyệt', instant: true },
  { cmd: '/new', insert: '/new ', desc: 'Tạo dự án mới trong AgentHub/projects', instant: false },
  { cmd: '/compact', insert: '/compact', desc: 'Tóm tắt ngữ cảnh & mở phiên Lead mới gọn nhẹ', instant: true },
  { cmd: '/clear', insert: '/clear', desc: 'Làm mới phiên hội thoại Lead hiện tại', instant: true },
  { cmd: '/dispatch', insert: '/dispatch ', desc: 'Giao thẳng task cho Executor', instant: false },
  { cmd: '/plan', insert: '/plan ', desc: 'Lập kế hoạch từng bước trước khi giao', instant: false },
  { cmd: '/mode', insert: '/mode ', desc: 'Đổi chế độ: advisory | supervised | autonomous', instant: false },
  { cmd: '/lead', insert: '/lead ', desc: 'Đổi Lead Agent (vd: codex-3, claude)', instant: false },
  { cmd: '/exec', insert: '/exec ', desc: 'Đổi Executor (vd: codex-pool, claude)', instant: false },
  { cmd: '/admin', insert: '/admin ', desc: 'Bật/tắt Chế độ Admin: on | off', instant: false },
  { cmd: '/stop', insert: '/stop', desc: 'Dừng tác vụ đang chạy gần nhất', instant: true },
  { cmd: '/diff', insert: '/diff', desc: 'Xem danh sách file thay đổi mới nhất', instant: true },
  { cmd: '/apply', insert: '/apply merge', desc: 'Tạo thẻ duyệt áp dụng kết quả worktree', instant: false },
  { cmd: '/skills', insert: '/skills', desc: 'Đồng bộ lại toàn bộ skills', instant: true },
];

const AUTONOMY_MODES: Array<{
  id: AutonomyMode;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    id: 'advisory',
    label: 'Chỉ Tư vấn',
    desc: 'Chỉ đọc, chặn giao task',
    icon: <ShieldAlert className="w-3.5 h-3.5" />,
  },
  {
    id: 'supervised',
    label: 'Hỏi trước khi giao',
    desc: 'Tạo thẻ duyệt trước khi chạy',
    icon: <ShieldCheck className="w-3.5 h-3.5" />,
  },
  {
    id: 'autonomous',
    label: 'Tự lái có rào chắn',
    desc: 'Executor → Critic → Sửa',
    icon: <Zap className="w-3.5 h-3.5" />,
  },
];

export const CenterChat: React.FC<CenterChatProps> = ({
  conversationId,
  settings,
  profiles,
  snapshots,
  skills = [],
  messages,
  searchTarget,
  approvals,
  tasks,
  hasOlderChat,
  loadingOlderChat,
  onLoadOlderChat,
  onFindOlderUserMessage,
  onSendChat,
  onCreateProject,
  onUpdateSettings,
  onResolveApproval,
  onSelectTask,
}) => {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [submittingProject, setSubmittingProject] = useState(false);
  const [reloadingSkills, setReloadingSkills] = useState(false);
  const [skillsMsg, setSkillsMsg] = useState<string | null>(null);
  const [controlsExpanded, setControlsExpanded] = useState(false);
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const composerMenuId = useId();
  const composerMenuRef = useRef<HTMLDivElement>(null);
  const composerMenuButtonRef = useRef<HTMLButtonElement>(null);
  const chatControlsRef = useRef<HTMLDialogElement>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [slashPaletteOpen, setSlashPaletteOpen] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<
    Array<{ attachment: ChatAttachment; previewUrl?: string }>
  >([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [queuedMessages, updateQueuedMessages] = useState<
    Array<{
      id: string;
      text: string;
      attachments: Array<{ attachment: ChatAttachment; previewUrl?: string }>;
    }>
  >([]);
  const queuedMessagesRef = useRef(queuedMessages);
  const setQueuedMessages = (update: (previous: typeof queuedMessages) => typeof queuedMessages) => {
    const next = update(queuedMessagesRef.current);
    queuedMessagesRef.current = next;
    updateQueuedMessages(next);
  };
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryText, setMemoryText] = useState('');
  const [memoryUpdatedAt, setMemoryUpdatedAt] = useState<string | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryFeedback, setMemoryFeedback] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [expandedBranchIds, setExpandedBranchIds] = useState<Record<string, boolean>>({});
  const [followUpMode, setFollowUpMode] = useState<'steer' | 'queue'>(() => {
    try {
      return window.localStorage.getItem('agenthub:followup-mode') === 'queue' ? 'queue' : 'steer';
    } catch {
      return 'steer';
    }
  });
  const inFlightCountRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recallingMessageRef = useRef(false);
  const recognitionRef = useRef<ChatSpeechRecognition | null>(null);
  const [listening, setListening] = useState(false);
  const [interimSpeech, setInterimSpeech] = useState('');
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [speechHint, setSpeechHint] = useState<string | null>(null);
  const [handsFreeState, setHandsFreeState] = useState<keyof typeof HANDS_FREE_LABELS>('idle');
  const [handsFreePreferred, setHandsFreePreferred] = useState(() => {
    try {
      return localStorage.getItem('agenthub:handsfree') === 'true';
    } catch {
      return false;
    }
  });
  const handsFreeRef = useRef<HandsFreeSession | null>(null);
  const speechWindow = window as Window & {
    SpeechRecognition?: new () => ChatSpeechRecognition;
    webkitSpeechRecognition?: new () => ChatSpeechRecognition;
  };
  const SpeechRecognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;

  const releaseSpeech = () => {
    const session = handsFreeRef.current;
    handsFreeRef.current = null;
    window.clearTimeout(session?.timer);
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    recognition?.abort();
    if (session?.utterance) window.speechSynthesis.cancel();
  };

  useEffect(() => releaseSpeech, []);

  const saveHandsFreePreference = (enabled: boolean) => {
    setHandsFreePreferred(enabled);
    try {
      localStorage.setItem('agenthub:handsfree', String(enabled));
    } catch {
      // The current session still works when storage is unavailable.
    }
  };

  const stopHandsFree = () => {
    releaseSpeech();
    saveHandsFreePreference(false);
    setHandsFreeState('idle');
    setInterimSpeech('');
  };

  const toggleHandsFree = () => {
    if (handsFreeRef.current) {
      stopHandsFree();
      return;
    }
    if (!SpeechRecognition) return;
    releaseSpeech();
    setListening(false);
    setInterimSpeech('');
    setSpeechError(null);
    saveHandsFreePreference(true);

    const recognition = new SpeechRecognition();
    recognition.lang = 'vi-VN';
    recognition.interimResults = true;
    recognition.continuous = false;
    const session: HandsFreeSession = { errors: 0 };
    handsFreeRef.current = session;
    const isActive = () => handsFreeRef.current === session;
    const synth = window.speechSynthesis;
    if (synth && typeof SpeechSynthesisUtterance !== 'undefined') {
      // Safari requires a gesture to start speech. Prime it here and retain this utterance.
      session.utterance = new SpeechSynthesisUtterance('ZiK');
      session.utterance.lang = 'vi-VN';
      session.utterance.volume = 0;
      synth.speak(session.utterance);
    }

    let transcript = '';
    const listen = () => {
      if (!isActive()) return;
      transcript = '';
      recognitionRef.current = recognition;
      setHandsFreeState('listening');
      try {
        recognition.start();
      } catch {
        retry('Không thể bật micro.');
      }
    };
    const listenAgain = (delay = 500) => {
      window.clearTimeout(session.timer);
      session.timer = window.setTimeout(listen, delay);
    };
    const retry = (message: string) => {
      if (!isActive()) return;
      recognitionRef.current = null;
      setInterimSpeech('');
      session.errors += 1;
      setSpeechError(session.errors >= 3 ? `${message} Đã dừng chế độ rảnh tay.` : message);
      if (session.errors >= 3) stopHandsFree();
      else listenAgain(session.errors * 1000);
    };
    const speak = (text: string) => {
      const voice = synth?.getVoices().find((item) => /^vi(?:[-_]|$)/i.test(item.lang));
      const utterance = session.utterance;
      if (!text || !voice || !utterance) session.errors = 0;
      if (!text) return listenAgain();
      if (!voice || !utterance) {
        try {
          if (localStorage.getItem('agenthub:handsfree-no-vietnamese-voice')) return listenAgain();
          localStorage.setItem('agenthub:handsfree-no-vietnamese-voice', 'true');
        } catch {
          // Still show the hint when storage is unavailable.
        }
        setSpeechHint('Máy này chưa có giọng đọc tiếng Việt — vẫn nghe được, chỉ không đọc to.');
        return listenAgain();
      }
      const finish = (error?: string) => {
        if (!isActive() || !session.interrupt) return;
        session.interrupt = undefined;
        utterance.onend = utterance.onerror = null;
        if (error) retry(error);
        else {
          session.errors = 0;
          setSpeechError(null);
          listenAgain();
        }
      };
      synth.cancel();
      utterance.text = text;
      utterance.voice = voice;
      utterance.volume = 1;
      utterance.onend = () => finish();
      utterance.onerror = () => finish('Không thể đọc lời đáp.');
      session.interrupt = () => {
        finish();
        synth.cancel();
      };
      setHandsFreeState('speaking');
      session.timer = window.setTimeout(() => {
        finish('Không thể đọc lời đáp.');
        synth.cancel();
      }, 60_000);
      synth.speak(utterance);
    };

    recognition.onresult = ({ results }) => {
      if (!isActive() || recognitionRef.current !== recognition) return;
      const parts = Array.from(results);
      transcript = parts.filter((part) => part.isFinal).map((part) => part[0].transcript).join(' ').trim();
      setInterimSpeech(parts.map((part) => part[0].transcript).join(' '));
    };
    recognition.onerror = ({ error }) => {
      if (recognitionRef.current !== recognition) return;
      retry(error === 'not-allowed' || error === 'service-not-allowed'
        ? 'Micro chưa được cấp quyền.'
        : error === 'no-speech' ? 'Không nghe thấy giọng nói.' : 'Không thể nhận giọng nói.');
    };
    recognition.onend = () => {
      if (!isActive() || recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setInterimSpeech('');
      if (!transcript) return listenAgain(1000);
      if (/^(?:dừng|thôi|tắt)$/i.test(transcript.normalize('NFC').replace(/[\p{P}\s]+$/u, ''))) {
        stopHandsFree();
        return;
      }
      setHandsFreeState('waiting');
      void sendTextNow(transcript, [], 'queue', true).then((message) => {
        if (!isActive()) return;
        if (!message) return retry('Không nhận được lời đáp từ ZiK.');
        setSpeechError(null);
        speak(toSpokenReply(message));
      }).catch(() => retry('Không thể gửi câu hỏi cho ZiK.'));
    };
    listen();
  };

  const toggleSpeech = () => {
    if (handsFreeRef.current) {
      if (handsFreeRef.current.interrupt) handsFreeRef.current.interrupt();
      else stopHandsFree();
      return;
    }
    if (recognitionRef.current) {
      inputRef.current?.focus();
      recognitionRef.current.stop();
      return;
    }
    if (!SpeechRecognition) return;
    const recognition = new SpeechRecognition();
    const finish = () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setListening(false);
      setInterimSpeech('');
    };

    recognition.lang = 'vi-VN';
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.onend = finish;
    recognition.onerror = ({ error }) => {
      if (recognitionRef.current !== recognition) return;
      setSpeechError(error === 'not-allowed' || error === 'service-not-allowed'
        ? 'Micro chưa được cấp quyền.'
        : error === 'no-speech' ? 'Không nghe thấy giọng nói.' : 'Không thể nhận giọng nói.');
      finish();
    };
    recognition.onresult = ({ resultIndex, results }) => {
      const composer = inputRef.current;
      if (recognitionRef.current !== recognition || !composer) return;
      const final: string[] = [];
      const interim: string[] = [];
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        const transcript = result[0].transcript.trim();
        if (!transcript) continue;
        if (!result.isFinal) interim.push(transcript);
        else if (index >= resultIndex) final.push(transcript);
      }
      setInterimSpeech(interim.join(' '));
      if (!final.length) return;

      const draft = composer.value;
      const cursor = document.activeElement === composer ? composer.selectionEnd : draft.length;
      const before = draft.slice(0, cursor);
      const after = draft.slice(cursor);
      const spoken = (before && !/\s$/.test(before) ? ' ' : '') + final.join(' ');
      const separator = after && !/^[\s.,!?;:…)]/.test(after) ? ' ' : '';
      flushSync(() => setInput(before + spoken + separator + after));
      composer.setSelectionRange(cursor + spoken.length, cursor + spoken.length);
    };

    recognitionRef.current = recognition;
    setSpeechError(null);
    setListening(true);
    inputRef.current?.focus();
    try {
      recognition.start();
    } catch {
      setSpeechError('Không thể bật micro.');
      finish();
    }
  };

  useEffect(() => {
    // Submit queued messages to the daemon if their chat panel closes before it can drain them.
    return () => {
      const queued = queuedMessagesRef.current;
      queuedMessagesRef.current = [];
      void (async () => {
        for (const { text, attachments } of queued) {
          try {
            await onSendChat(text, attachments.map(({ attachment }) => attachment), 'queue');
          } catch {
            // The request error is shown by the chat's send handler.
          } finally {
            for (const { previewUrl } of attachments) {
              if (previewUrl) URL.revokeObjectURL(previewUrl);
            }
          }
        }
      })();
    };
  }, [conversationId]);

  const updateFollowUpMode = (mode: 'steer' | 'queue') => {
    setFollowUpMode(mode);
    try {
      window.localStorage.setItem('agenthub:followup-mode', mode);
    } catch {
      // Ignore storage quota / private mode errors
    }
  };

  const hasActiveTasks = sending || tasks.some((t) => isTaskActiveStatus(t.status));
  const nowMs = useLiveClock(hasActiveTasks);
  const activeLeadTask = tasks.find(
    (t) => t.id.startsWith('lead_chat_') && isTaskActiveStatus(t.status),
  );
  const isLeadBusy = sending || Boolean(activeLeadTask);
  const activeLeadHasMsg = activeLeadTask
    ? messages.some((m) => m.taskId === activeLeadTask.id && m.role !== 'user')
    : false;
  const activeLeadTel = activeLeadTask ? deriveTaskTelemetry(activeLeadTask, nowMs, snapshots) : null;
  const showPendingLeadBubble = (sending || Boolean(activeLeadTask)) && !activeLeadHasMsg;
  const latestLeadTask = tasks.find(
    (t) => t.id.startsWith('lead_chat_') && t.executorAgentId === settings.leadAgentId,
  );
  const leadContextInfo = formatContextDisplay(
    activeLeadTask?.contextUsage ??
      snapshots?.[settings.leadAgentId]?.contextUsage ??
      latestLeadTask?.contextUsage ??
      null,
  );

  const handleCopyMessage = async (id: string, text: string) => {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      // Fallback for iPhone over HTTP where navigator.clipboard is restricted
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        document.execCommand('copy');
        copied = true;
      } catch {
        copied = false;
      }
      document.body.removeChild(ta);
    }
    if (copied) {
      setCopiedMsgId(id);
      window.setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 2000);
    }
  };

  const handleReloadSkills = async () => {
    if (reloadingSkills) return;
    setReloadingSkills(true);
    setSkillsMsg(null);
    try {
      const res = await apiRequest<{ skills: string[]; linked: number; pruned: number; targetsSynced: number }>(
        '/api/skills/reload',
        { method: 'POST' },
      );
      setSkillsMsg(
        `Đã đồng bộ ${res.skills.length} skills tới ${res.targetsSynced} profile (+${res.linked} mới, -${res.pruned} cũ).`,
      );
      window.setTimeout(() => setSkillsMsg(null), 5000);
    } catch (err: unknown) {
      setSkillsMsg(err instanceof Error ? err.message : 'Lỗi reload skills.');
    } finally {
      setReloadingSkills(false);
    }
  };
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const searchMessageRef = useRef<HTMLDivElement>(null);
  const scrolledSearchTarget = useRef<ChatSearchMatch>();
  const stickChatToBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);

  const scrollChatToBottom = (smooth = false) => {
    const el = chatScrollRef.current;
    if (!el) return;
    stickChatToBottomRef.current = true;
    setShowScrollDown(false);
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  // On initial mount (including switching back from another mobile tab), jump immediately to bottom
  useLayoutEffect(() => {
    scrollChatToBottom();
    const followChat = () => {
      if (stickChatToBottomRef.current) scrollChatToBottom();
    };
    const raf = window.requestAnimationFrame(followChat);
    const timer = window.setTimeout(followChat, 80);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, []);

  useLayoutEffect(() => {
    if (messages.length > 0 && stickChatToBottomRef.current) scrollChatToBottom();
  }, [messages]);

  useLayoutEffect(() => {
    const message = searchMessageRef.current;
    if (!searchTarget || scrolledSearchTarget.current === searchTarget || !message?.getClientRects().length) return;
    scrolledSearchTarget.current = searchTarget;
    stickChatToBottomRef.current = false;
    setExpandedBranchIds((previous) => ({ ...previous, [searchTarget.messageId]: true }));
    message.scrollIntoView({ block: 'center' });
  }, [messages, searchTarget]);

  const handleChatScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickChatToBottomRef.current = dist < 80;
    setShowScrollDown(dist > 140);
  };

  const handleCreateProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjectName.trim() || submittingProject) return;
    setSubmittingProject(true);
    try {
      await onCreateProject(newProjectName.trim());
      setNewProjectName('');
      setCreatingProject(false);
    } finally {
      setSubmittingProject(false);
    }
  };

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  const pinnedSet = new Set(
    (settings.alwaysOnSkills ?? ['ponytail:full']).map((s) => s.split(':')[0].toLowerCase()),
  );

  const slashMatches: Array<{
    cmd: string;
    insert: string;
    desc: string;
    instant: boolean;
    badge?: string;
  }> = (() => {
    const raw = input;
    const lower = raw.toLowerCase();

    // Context-aware suggestions when typing `/skills ...` or `/skill ...`
    if (/^\/skills?\s+/i.test(raw)) {
      const after = raw.replace(/^\/skills?\s+/i, '');
      const subParts = after.split(/\s+/);
      const sub = (subParts[0] ?? '').toLowerCase();
      if (sub === 'pin' || sub === 'unpin') {
        const needle = (subParts[1] ?? '').toLowerCase();
        const pool =
          sub === 'unpin'
            ? skills.filter((s) => pinnedSet.has(s.name.toLowerCase()))
            : skills;
        return pool
          .filter((s) => !needle || s.name.toLowerCase().includes(needle))
          .slice(0, 12)
          .map((s) => ({
            cmd: `/skills ${sub} ${s.name}`,
            insert: `/skills ${sub} ${s.name}`,
            desc: s.description || 'Skill đã cài',
            instant: true,
            badge: pinnedSet.has(s.name.toLowerCase()) ? 'Mặc định' : 'Skill',
          }));
      }
      const subCmds = [
        { cmd: '/skills list', insert: '/skills list', desc: 'Liệt kê toàn bộ skills đã cài', instant: true },
        { cmd: '/skills pin', insert: '/skills pin ', desc: 'Ghim skill luôn bật mặc định', instant: false },
        { cmd: '/skills unpin', insert: '/skills unpin ', desc: 'Gỡ skill khỏi mặc định', instant: false },
        ...skills.map((s) => ({
          cmd: `/${s.name}`,
          insert: `/${s.name} `,
          desc: s.description || 'Gọi skill này',
          instant: false,
          badge: pinnedSet.has(s.name.toLowerCase()) ? 'Mặc định' : 'Skill',
        })),
      ];
      return subCmds.filter(
        (item) =>
          !after.trim() ||
          item.cmd.toLowerCase().includes(after.trim().toLowerCase()) ||
          item.desc.toLowerCase().includes(after.trim().toLowerCase()),
      );
    }

    if (!slashPaletteOpen && !(raw.startsWith('/') && !raw.includes(' '))) {
      return [];
    }

    const skillItems = skills.map((s) => ({
      cmd: `/${s.name}`,
      insert: `/${s.name} `,
      desc: s.description || 'Skill dùng chung',
      instant: false,
      badge: pinnedSet.has(s.name.toLowerCase()) ? 'Mặc định' : 'Skill',
    }));
    const all = [...SLASH_COMMAND_SUGGESTIONS, ...skillItems];
    if (!raw.startsWith('/')) return all;
    const token = lower.trim();
    return all.filter(
      (item) =>
        item.cmd.toLowerCase().startsWith(token) ||
        item.cmd.toLowerCase().includes(token.slice(1)),
    );
  })();

  const handleFilesSelected = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploadingFiles(true);
    setUploadError(null);
    try {
      const uploaded: Array<{ attachment: ChatAttachment; previewUrl?: string }> = [];
      for (const file of list.slice(0, 6)) {
        const attachment = await uploadMediaFile(file);
        const previewUrl = attachment.kind === 'image' ? URL.createObjectURL(file) : undefined;
        uploaded.push({ attachment, previewUrl });
      }
      setPendingAttachments((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      setUploadError(err instanceof Error ? err.message : 'Tải tệp lên thất bại.');
    } finally {
      setUploadingFiles(false);
    }
  };

  const removePendingAttachment = (id: string) => {
    setPendingAttachments((prev) => {
      const found = prev.find((item) => item.attachment.id === id);
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
      return prev.filter((item) => item.attachment.id !== id);
    });
  };

  const editMessage = (content: string) => {
    setInput(content);
    setSlashPaletteOpen(false);
    inputRef.current?.focus();
  };

  const recallLastUserMessage = async (composer: HTMLTextAreaElement) => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role !== 'user') continue;
      editMessage(messages[index].content);
      return;
    }
    if (!hasOlderChat || !messages.length || recallingMessageRef.current) return;
    recallingMessageRef.current = true;
    try {
      const message = await onFindOlderUserMessage(messages[0].id);
      if (message && document.activeElement === composer && !composer.value) editMessage(message.content);
    } finally {
      recallingMessageRef.current = false;
    }
  };

  const sendTextNow = async (
    text: string,
    overrideAttachments?: Array<{ attachment: ChatAttachment; previewUrl?: string }>,
    overrideMode?: 'steer' | 'queue',
    voice = false,
  ) => {
    const currentAttachments = overrideAttachments ?? pendingAttachments;
    if ((!text && currentAttachments.length === 0) || (!voice && uploadingFiles)) return;
    if (!overrideAttachments && recognitionRef.current && !handsFreeRef.current) {
      const recognition = recognitionRef.current;
      recognitionRef.current = null;
      recognition.abort();
      setListening(false);
      setInterimSpeech('');
    }
    const effectiveMode = overrideMode ?? followUpMode;
    const isReadOnlySlash = /^\/(?:help|quota|status|pc|diff|skills)\b/i.test(text.trim());
    if (!voice && isLeadBusy && effectiveMode === 'queue' && !isReadOnlySlash) {
      // Queue message instead of interrupting when user prefers Queue mode
      const queueId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setQueuedMessages((prev) => [...prev, { id: queueId, text, attachments: currentAttachments }]);
      if (!overrideAttachments) {
        setInput('');
        setPendingAttachments([]);
      }
      setSlashPaletteOpen(false);
      return;
    }
    if (!overrideAttachments) {
      setInput('');
      setPendingAttachments([]);
    }
    setSlashPaletteOpen(false);
    setUploadError(null);
    const sendMode: 'queue' | 'steer' =
      isLeadBusy && effectiveMode === 'steer' && !isReadOnlySlash ? 'steer' : 'queue';
    inFlightCountRef.current += 1;
    setSending(true);
    try {
      const result = await onSendChat(
        text,
        currentAttachments.map((item) => item.attachment),
        sendMode,
        voice || undefined,
      );
      for (const item of currentAttachments) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      return result?.question ?? result?.leadMsg;
    } catch (error) {
      if (voice) throw error;
      if (!overrideAttachments) {
        setInput((cur) => (cur ? cur : text));
        setPendingAttachments(currentAttachments);
      }
    } finally {
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      setSending(inFlightCountRef.current > 0);
    }
  };

  // Auto-drain chat queue sequentially whenever Lead becomes idle
  useEffect(() => {
    if (isLeadBusy || queuedMessages.length === 0) return;
    const [next, ...rest] = queuedMessages;
    setQueuedMessages(() => rest);
    void sendTextNow(next.text, next.attachments, 'queue');
  }, [isLeadBusy, queuedMessages]);

  // Load project memory when panel opens or active project changes
  useEffect(() => {
    if (!memoryOpen || !settings.activeRepoId) return;
    let cancelled = false;
    setMemoryLoading(true);
    setMemoryFeedback(null);
    void apiRequest<{ memory: { content: string; updatedAt: string | null } }>(
      `/api/projects/${encodeURIComponent(settings.activeRepoId)}/memory`,
    )
      .then((res) => {
        if (cancelled) return;
        setMemoryText(res.memory.content ?? '');
        setMemoryUpdatedAt(res.memory.updatedAt ?? null);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setMemoryFeedback(err instanceof Error ? err.message : 'Không tải được ghi nhớ dự án.');
        }
      })
      .finally(() => {
        if (!cancelled) setMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [memoryOpen, settings.activeRepoId]);

  const handleSaveMemory = async () => {
    if (!settings.activeRepoId) return;
    setMemorySaving(true);
    setMemoryFeedback(null);
    try {
      const res = await apiRequest<{ memory: { content: string; updatedAt: string } }>(
        `/api/projects/${encodeURIComponent(settings.activeRepoId)}/memory`,
        {
          method: 'PUT',
          body: JSON.stringify({ content: memoryText }),
        },
      );
      setMemoryUpdatedAt(res.memory.updatedAt);
      setMemoryFeedback('Đã lưu ghi nhớ dự án (tự động nạp cho Lead & Executor).');
      window.setTimeout(() => setMemoryFeedback(null), 4000);
    } catch (err: unknown) {
      setMemoryFeedback(err instanceof Error ? err.message : 'Lưu ghi nhớ thất bại.');
    } finally {
      setMemorySaving(false);
    }
  };

  const handleCompactContext = async () => {
    if (compacting || sending) return;
    setCompacting(true);
    try {
      await apiRequest('/api/chat/compact', { method: 'POST', body: JSON.stringify({ conversationId }) });
    } catch {
      await sendTextNow('/compact');
    } finally {
      setCompacting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await sendTextNow(input.trim());
  };

  const leadProvider = profiles.find((profile) => profile.id === settings.leadAgentId)?.provider ?? 'codex';
  const leadModels = PROVIDER_MODEL_CATALOG[leadProvider];
  const leadModel = settings.leadModel ?? 'auto';
  const leadModelLabel = leadModel === 'auto' ? 'Tự động' : leadModels.find((model) => model.id === leadModel)?.label ?? leadModel;
  const leadEffortLabel = REASONING_EFFORT_OPTIONS.find((effort) => effort.id === (settings.leadReasoningEffort ?? 'auto'))?.label ?? 'Tự động';
  const leadConfigLabel = 'Model và mức tư duy · ' + leadModelLabel + ' · ' + leadEffortLabel;
  const execProf =
    settings.executorTarget === 'codex-pool'
      ? null
      : profiles.find((p) => p.id === settings.executorTarget);
  const execProvider: AgentProvider =
    settings.executorTarget === 'codex-pool' ? 'codex' : execProf?.provider ?? 'codex';
  const execModels = PROVIDER_MODEL_CATALOG[execProvider] ?? [];
  const leadPriority = PROVIDER_PRIORITY_MODEL[leadProvider] || 'mặc định';
  const execPriority = PROVIDER_PRIORITY_MODEL[execProvider] || 'mặc định';
  const chatControlsOpen = creatingProject || Boolean(memoryOpen && settings.activeRepoId) || controlsExpanded;

  const closeChatControls = () => {
    setCreatingProject(false);
    setMemoryOpen(false);
    setControlsExpanded(false);
  };

  useLayoutEffect(() => {
    if (composerMenuOpen) composerMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [composerMenuOpen]);

  useLayoutEffect(() => {
    if (!chatControlsOpen) return;
    const dialog = chatControlsRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [chatControlsOpen]);

  return (
    <main
      className={`flex flex-col h-full bg-hub-bg overflow-hidden relative ${
        dragActive ? 'ring-2 ring-inset ring-blue-500/70' : ''
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragActive) setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        if (e.dataTransfer?.files?.length) {
          void handleFilesSelected(e.dataTransfer.files);
        }
      }}
    >
      {/* Ultra-slim 2px Context Progress Line */}
      {leadContextInfo && leadContextInfo.pct !== null && (
        <div className="h-[2px] w-full bg-hub-bg overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${leadContextInfo.barClass}`}
            style={{ width: `${Math.max(2, leadContextInfo.pct)}%` }}
          />
        </div>
      )}

      {skillsMsg && (
        <div className="px-3 py-1 text-[11px] text-emerald-300 bg-emerald-500/10 border-t border-emerald-500/30">
          {skillsMsg}
        </div>
      )}

      {chatControlsOpen && createPortal(
        <dialog
          ref={chatControlsRef}
          aria-label={controlsExpanded ? 'Model và cấu hình Agent' : creatingProject ? 'Tạo dự án mới' : 'Ghi nhớ dự án'}
          onCancel={(event) => {
            event.preventDefault();
            closeChatControls();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeChatControls();
          }}
          className="fixed inset-x-2.5 top-[calc(env(safe-area-inset-top)+3.25rem)] bottom-auto m-0 max-h-[min(72dvh,calc(var(--kb-h,var(--app-h,100dvh))-env(safe-area-inset-top)-3.75rem))] w-[calc(100%-1.25rem)] max-w-none overflow-y-auto rounded-2xl border border-hub-border bg-hub-panel p-0 text-zinc-100 shadow-2xl backdrop:bg-black/55 sm:left-1/2 sm:right-auto sm:w-[min(640px,calc(100vw-2rem))] sm:-translate-x-1/2"
        >
          <div className="space-y-2.5 px-4 py-3">
            {creatingProject && (
              <form onSubmit={handleCreateProjectSubmit} className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                    <FolderPlus className="w-3.5 h-3.5" /> Tạo dự án / phiên mới
                  </span>
                  <button
                    type="button"
                    onClick={() => setCreatingProject(false)}
                    className="min-h-11 rounded px-2 text-zinc-400 hover:text-zinc-200 text-[11px] focus-visible:outline-sky-400 md:min-h-8"
                  >
                    Đóng
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    aria-label="Tên dự án mới"
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    placeholder="Nhập tên dự án (tự tạo trong AgentHub/projects)..."
                    className="flex-1 min-w-0 rounded-lg bg-hub-bg border border-emerald-500/50 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-emerald-400"
                    autoFocus
                    required
                  />
                  <button
                    type="submit"
                    disabled={submittingProject || !newProjectName.trim()}
                    className="min-h-11 rounded-lg px-3.5 py-2 focus-visible:outline-sky-400 md:min-h-8 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-semibold shrink-0"
                  >
                    {submittingProject ? 'Đang tạo...' : 'Tạo'}
                  </button>
                </div>
              </form>
            )}

            {memoryOpen && settings.activeRepoId && (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-purple-200 font-semibold">
                    <BookOpen className="w-3.5 h-3.5 text-purple-400" />
                    <span>Ghi nhớ dài hạn của dự án</span>
                    {memoryUpdatedAt && (
                      <span className="text-[10px] font-normal text-zinc-400">
                        • Cập nhật {new Date(memoryUpdatedAt).toLocaleString('vi-VN')}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setMemoryOpen(false)}
                    className="min-h-11 rounded px-2 text-zinc-400 hover:text-zinc-200 text-[11px] focus-visible:outline-sky-400 md:min-h-8"
                  >
                    Đóng
                  </button>
                </div>
                <textarea
                  aria-label="Ghi nhớ dài hạn của dự án"
                  value={memoryText}
                  onChange={(e) => setMemoryText(e.target.value)}
                  rows={5}
                  disabled={memoryLoading}
                  placeholder="Ghi quy ước kiến trúc, lệnh test, giới hạn môi trường, lưu ý quan trọng của dự án này... (Tự động nạp cho mọi Lead & Executor kể cả sau /clear hoặc đổi model)"
                  className="w-full rounded-lg bg-hub-bg border border-hub-border px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 font-mono"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-emerald-300 truncate">{memoryFeedback || ''}</span>
                  <button
                    type="button"
                    disabled={memorySaving || memoryLoading}
                    onClick={() => void handleSaveMemory()}
                    className="min-h-11 rounded-lg px-3 py-1.5 focus-visible:outline-sky-400 md:min-h-8 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold shrink-0"
                  >
                    {memorySaving ? 'Đang lưu...' : 'Lưu ghi nhớ'}
                  </button>
                </div>
              </div>
            )}

            {controlsExpanded && (
              <div className="space-y-2.5 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400">
                      Lead Agent (Tư vấn + Điều phối)
                    </span>
                    <select
                      value={settings.leadAgentId}
                      onChange={(e) =>
                        void onUpdateSettings({ leadAgentId: e.target.value, leadModel: 'auto' })
                      }
                      className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
                    >
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.id})
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400">
                      Executor (Thực thi)
                    </span>
                    <select
                      value={settings.executorTarget}
                      onChange={(e) =>
                        void onUpdateSettings({ executorTarget: e.target.value, executorModel: 'auto' })
                      }
                      className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
                    >
                      <option value="codex-pool">Codex Pool (Tự xoay 5 tài khoản)</option>
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.id})
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400">
                      Critic (Kiểm duyệt)
                    </span>
                    <select
                      value={settings.criticAgentId}
                      onChange={(e) => void onUpdateSettings({ criticAgentId: e.target.value })}
                      className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1.5 text-slate-100"
                    >
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.id})
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* Model & Reasoning Effort selectors for Lead and Executor */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div className="rounded-xl bg-hub-bg/75 border border-hub-border p-2 space-y-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-blue-300">
                      Lead: Model & Mức tư duy
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <select
                        value={settings.leadModel ?? 'auto'}
                        onChange={(e) => void onUpdateSettings({ leadModel: e.target.value })}
                        className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1 text-[11px] text-slate-100"
                        aria-label="Model cho Lead Agent"
                        title="Model cho Lead Agent"
                      >
                        <option value="auto">Tự động ({leadPriority})</option>
                        {leadModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                      <select
                        value={settings.leadReasoningEffort ?? 'auto'}
                        onChange={(e) =>
                          void onUpdateSettings({
                            leadReasoningEffort: e.target.value as ReasoningEffort,
                          })
                        }
                        className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1 text-[11px] text-slate-100"
                        aria-label="Mức tư duy cho Lead Agent"
                        title="Mức độ tư duy cho Lead Agent"
                      >
                        {REASONING_EFFORT_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.id === 'auto' ? 'Tư duy: Tự động' : opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="rounded-xl bg-hub-bg/75 border border-hub-border p-2 space-y-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                      Executor: Model & Mức tư duy
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <select
                        value={settings.executorModel ?? 'auto'}
                        onChange={(e) => void onUpdateSettings({ executorModel: e.target.value })}
                        className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1 text-[11px] text-slate-100"
                        aria-label="Model cho Executor"
                        title="Tự động = để Lead tự đề xuất model ưu tiên Sol 6.2 / Opus 5.5 / Neon"
                      >
                        <option value="auto">Lead đề xuất ({execPriority})</option>
                        {execModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                      <select
                        value={settings.executorReasoningEffort ?? 'auto'}
                        onChange={(e) =>
                          void onUpdateSettings({
                            executorReasoningEffort: e.target.value as ReasoningEffort,
                          })
                        }
                        className="min-w-0 min-h-11 focus-visible:outline-sky-400 md:min-h-0 rounded-lg bg-hub-card border border-hub-border px-2 py-1 text-[11px] text-slate-100"
                        aria-label="Mức tư duy cho Executor"
                        title="Tự động = để Lead tự chọn mức tư duy theo độ khó từng task"
                      >
                        {REASONING_EFFORT_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                {/* 3-Mode Autonomy Switch */}
                <div className="grid grid-cols-3 gap-1.5 bg-hub-bg p-1 rounded-xl border border-hub-border">
                  {AUTONOMY_MODES.map((m) => {
                    const active = settings.autonomyMode === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => void onUpdateSettings({ autonomyMode: m.id })}
                        className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium transition max-md:min-h-11 focus-visible:outline-sky-400 ${
                          active
                            ? m.id === 'advisory'
                              ? 'bg-slate-700 text-white'
                              : m.id === 'supervised'
                                ? 'bg-blue-600 text-white'
                                : 'bg-emerald-600 text-white'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                        title={m.desc}
                      >
                        {m.icon}
                        <span className="truncate">{m.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => updateFollowUpMode(followUpMode === 'steer' ? 'queue' : 'steer')}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-hub-card px-2.5 text-slate-200 hover:bg-hub-border focus-visible:outline-sky-400 md:min-h-8"
                  >
                    {followUpMode === 'steer' ? <Zap aria-hidden="true" className="size-4 text-amber-300" /> : <ListEnd aria-hidden="true" className="size-4 text-indigo-300" />}
                    Khi Lead bận: {followUpMode === 'steer' ? 'Chuyển hướng' : 'Hàng chờ'}
                  </button>
                  {leadContextInfo && (
                    <div className="inline-flex items-center rounded-md bg-hub-bg/90 border border-hub-border text-[10px]">
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-1 font-mono ${leadContextInfo.toneClass}`}
                        title={`Ngữ cảnh Lead (${settings.leadAgentId}): ${leadContextInfo.full}`}
                      >
                        <Brain className="w-3 h-3" />
                        <span>{leadContextInfo.short}</span>
                      </span>
                      <button
                        type="button"
                        disabled={compacting || sending}
                        onClick={() => void handleCompactContext()}
                        className={`inline-flex min-h-11 min-w-11 items-center justify-center gap-0.5 px-1.5 py-1 border-l focus-visible:outline-sky-400 md:min-h-8 border-hub-border font-medium transition disabled:opacity-40 ${
                          (leadContextInfo.pct ?? 0) >= 65
                            ? 'bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                            : 'text-zinc-300 hover:text-sky-200 hover:bg-hub-card'
                        }`}
                        aria-label="Nén ngữ cảnh Lead"
                        title="Nén ngữ cảnh (/compact): tóm tắt phiên hiện tại & mở phiên Lead sạch"
                      >
                        <Minimize2 className="w-2.5 h-2.5" />
                        <span>{compacting ? '...' : 'Nén'}</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 text-xs">
                  <button
                    type="button"
                    disabled={reloadingSkills}
                    onClick={() => void handleReloadSkills()}
                    className="min-h-11 focus-visible:outline-sky-400 md:min-h-8 px-2.5 py-1.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/40 text-blue-300 font-medium flex items-center gap-1 disabled:opacity-50"
                    title="Đồng bộ lại toàn bộ skills từ ~/.agents/skills cho tất cả agent"
                  >
                    <Sparkles className="w-3.5 h-3.5" /> {reloadingSkills ? 'Đang tải...' : 'Reload Skills'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setControlsExpanded(false)}
                    className="min-h-11 focus-visible:outline-sky-400 md:min-h-8 px-2.5 py-1.5 rounded-lg text-zinc-400 hover:text-zinc-200 flex items-center gap-1"
                  >
                    <ChevronUp className="w-3.5 h-3.5" /> Đóng
                  </button>
                </div>
              </div>
            )}
          </div>
        </dialog>,
        document.body,
      )}

      {/* Pending Approval Banner / Cards */}
      {pendingApprovals.length > 0 && (
        <div className="px-4 py-2.5 bg-amber-500/10 border-b border-amber-500/30 space-y-2 shrink-0 max-h-72 overflow-y-auto">
          {pendingApprovals.map((apr) => (
            <ApprovalCard key={apr.id} approval={apr} onResolve={onResolveApproval} />
          ))}
        </div>
      )}

      {/* Chat Stream */}
      <div
        ref={chatScrollRef}
        onScroll={handleChatScroll}
        className="flex-1 overflow-y-auto p-4 space-y-3"
      >
        {hasOlderChat && onLoadOlderChat && (
          <div className="flex justify-center">
            <button
              type="button"
              disabled={loadingOlderChat}
              onClick={() => void onLoadOlderChat()}
              className="px-3 py-1 rounded-lg bg-hub-card border border-hub-border hover:border-blue-500/40 text-xs text-blue-300 flex items-center gap-1.5"
            >
              <History className="w-3.5 h-3.5" />
              {loadingOlderChat ? 'Đang tải tin cũ...' : 'Tải tin nhắn cũ hơn'}
            </button>
          </div>
        )}
        {messages.length === 0 && (
          <div className="rounded-2xl border border-dashed border-hub-border bg-hub-panel/40 p-6 text-center space-y-2.5 max-w-lg mx-auto mt-8">
            <div className="flex justify-center">
              <AgentAvatar agentId={settings.leadAgentId} mood="idle" size="lg" role="lead" />
            </div>
            <h3 className="text-sm font-semibold text-slate-100">
              Trung tâm Tư vấn & Điều phối Lead Agent
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Trao đổi với Lead Agent ({settings.leadAgentId}) để tự động chia việc cho đội Executor, hoặc gõ{' '}
              <code className="px-1.5 py-0.5 rounded bg-hub-card text-blue-300">
                /dispatch &lt;mô tả công việc&gt;
              </code>{' '}
              để giao thẳng task vào Git Worktree cô lập.
            </p>
          </div>
        )}

        {(() => {
          const taskById = new Map(tasks.map((t) => [t.id, t]));
          const isExecutorChildMsg = (m: ChatMessage): boolean =>
            m.role !== 'user' && Boolean(m.taskId) && !m.taskId!.startsWith('lead_chat_');
          const isLeadAnchorMsg = (m: ChatMessage): boolean =>
            m.role !== 'user' &&
            m.agentId !== 'agenthub' &&
            (!m.taskId || m.taskId.startsWith('lead_chat_'));

          const leadAnchors = messages
            .map((m, idx) => {
              if (!isLeadAnchorMsg(m)) return null;
              const lt = m.taskId ? taskById.get(m.taskId) : null;
              const ts = Date.parse(lt?.createdAt ?? m.createdAt);
              return { msg: m, idx, ts: Number.isFinite(ts) ? ts : 0 };
            })
            .filter((x): x is { msg: ChatMessage; idx: number; ts: number } => x !== null);

          const childrenByLeadId = new Map<string, ChatMessage[]>();
          const attachedChildIds = new Set<string>();

          for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            if (!isExecutorChildMsg(m)) continue;
            const linked = m.taskId ? taskById.get(m.taskId) : null;
            const refTs = Date.parse(linked?.createdAt ?? m.createdAt);

            let bestAnchor: { msg: ChatMessage; idx: number; ts: number } | null = null;
            if (Number.isFinite(refTs)) {
              for (const anchor of leadAnchors) {
                if (anchor.ts <= refTs + 15_000 && refTs - anchor.ts <= 6 * 60 * 60 * 1000) {
                  if (!bestAnchor || anchor.ts >= bestAnchor.ts) {
                    bestAnchor = anchor;
                  }
                }
              }
            }
            if (!bestAnchor) {
              for (let j = i - 1; j >= 0; j--) {
                if (isLeadAnchorMsg(messages[j])) {
                  bestAnchor = { msg: messages[j], idx: j, ts: 0 };
                  break;
                }
                if (messages[j].role === 'user') break;
              }
            }
            if (bestAnchor) {
              const list = childrenByLeadId.get(bestAnchor.msg.id) ?? [];
              list.push(m);
              childrenByLeadId.set(bestAnchor.msg.id, list);
              attachedChildIds.add(m.id);
            }
          }

          return messages.map((msg, msgIdx) => {
          if (attachedChildIds.has(msg.id)) return null;
          const isUser = msg.role === 'user';
          const childReplies = childrenByLeadId.get(msg.id) ?? [];
          const linkedTask = msg.taskId ? taskById.get(msg.taskId) : null;
          const executorTaskId = isExecutorChildMsg(msg) ? msg.taskId : undefined;
          const retryPrompt = (() => {
            if (msg.role !== 'lead' || !isLeadAnchorMsg(msg) || msg.attachments?.length) return;
            for (let i = msgIdx - 1; i >= 0; i--) {
              const previous = messages[i];
              if (previous.createdAt > msg.createdAt) continue;
              if (previous.role === 'lead' && !previous.attachments?.length &&
                  (isLeadAnchorMsg(previous) || (!linkedTask && previous.agentId === 'agenthub'))) return;
              if (previous.role !== 'user') continue;
              const attachments = previous.attachments ?? [];
              const attachmentSummary = `[Đính kèm ${attachments.length} tệp: ${attachments.map((a) => a.name).join(', ')}]`;
              const text = attachments.length && previous.content === attachmentSummary ? '' : previous.content;
              if (!text.trim() && !attachments.length) return;
              // User-initiated Lead tasks use the start of the prompt as their title.
              // This also avoids borrowing a prompt for an automatic report.
              if (linkedTask && linkedTask.title !== `Lead: ${text.replace(/\s+/g, ' ').trim().slice(0, 60)}`) continue;
              return { text, attachments: attachments.map((attachment) => ({ attachment })) };
            }
          })();
          const actionClass = `inline-flex ${msg.questions?.length ? 'min-h-11' : 'min-h-8 sm:min-h-6'} items-center gap-1 px-1.5 rounded text-[10px] transition ${
            isUser
              ? 'text-blue-100/80 hover:text-white hover:bg-blue-500/40'
              : 'text-slate-400 hover:text-slate-100 hover:bg-hub-bg/60'
          }`;
          const tel = linkedTask ? deriveTaskTelemetry(linkedTask, nowMs, snapshots) : null;
          const ctxInfo = tel ? formatContextDisplay(tel.contextUsage) : null;
          const displayAgentId = msg.agentId ?? linkedTask?.executorAgentId ?? settings.leadAgentId;
          const isLeadMsg =
            !linkedTask || linkedTask.id.startsWith('lead_chat_') || displayAgentId === settings.leadAgentId;
          const avatarMood = tel ? (tel.isActive ? tel.mood : tel.mood === 'error' ? 'error' : 'done') : 'idle';
          return (
            <div
              key={msg.id}
              ref={searchTarget?.messageId === msg.id ? searchMessageRef : undefined}
              className={`flex gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
            >
              {!isUser && (
                <AgentAvatar
                  agentId={displayAgentId}
                  mood={avatarMood}
                  size="sm"
                  role={displayAgentId === 'agenthub' ? 'system' : isLeadMsg ? 'lead' : 'exec'}
                  className="mt-0.5"
                />
              )}
              <div
                className={`group/message max-w-[88%] sm:max-w-[82%] rounded-2xl px-3.5 py-2.5 text-sm space-y-2 ${
                  msg.questions?.length ? 'w-[32rem] min-w-0' : ''
                } ${
                  isUser
                    ? 'bg-sky-600 text-white'
                    : tel?.isActive
                      ? 'bg-hub-card/90 border border-sky-500/40 text-zinc-100 shadow-sm shadow-sky-500/5'
                      : 'bg-hub-card/60 border border-hub-border/70 text-zinc-100'
                }`}
              >
                {!isUser && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-hub-border/50 text-[10px]">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-semibold text-zinc-100 truncate">
                        {displayAgentId === 'agenthub' ? 'AgentHub' : displayAgentId}
                      </span>
                      <span className="px-1.5 py-0.2 rounded bg-hub-bg/70 text-zinc-400">
                        {displayAgentId === 'agenthub' ? 'Hệ thống' : isLeadMsg ? 'Lead' : 'Executor'}
                      </span>
                      {tel && (
                        <span
                          className={`px-1.5 py-0.2 rounded-full font-medium ${
                            tel.isActive
                              ? 'bg-blue-500/20 text-blue-300'
                              : tel.mood === 'error'
                                ? 'bg-rose-500/20 text-rose-300'
                                : 'bg-emerald-500/15 text-emerald-300'
                          }`}
                        >
                          {tel.label}
                        </span>
                      )}
                    </div>
                    {tel && (
                      <div className="flex items-center gap-2 text-slate-400 font-mono shrink-0">
                        <span className="inline-flex items-center gap-0.5">
                          <Clock className="w-2.5 h-2.5" />
                          {formatDurationCompact(tel.elapsedMs, tel.isActive)}
                        </span>
                        {tel.commandCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-sky-300/90">
                            <Terminal className="w-2.5 h-2.5" />
                            {tel.commandCount}
                          </span>
                        )}
                        {tel.fileEditCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 text-emerald-300/90">
                            <FilePenLine className="w-2.5 h-2.5" />
                            {tel.fileEditCount}
                          </span>
                        )}
                        {ctxInfo && (
                          <span
                            className={`inline-flex items-center gap-0.5 ${ctxInfo.toneClass}`}
                            title={`Ngữ cảnh: ${ctxInfo.full}`}
                          >
                            <Brain className="w-2.5 h-2.5" />
                            {ctxInfo.short}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {msg.questions?.length ? (
                  <QuestionCard message={msg} />
                ) : isUser ? (
                  msg.content ? (
                    <div className="whitespace-pre-wrap text-xs sm:text-sm leading-relaxed">
                      {msg.source === 'voice' && <Mic role="img" aria-label="Gửi bằng giọng nói" className="mr-1 inline size-3 align-[-1px]" />}
                      {msg.content}
                    </div>
                  ) : null
                ) : (
                  <MarkdownMessage
                    content={msg.content}
                    isStreaming={Boolean(tel?.isActive)}
                    showCursor={msg.role === 'lead' && Boolean(linkedTask?.id.startsWith('lead_chat_'))}
                  />
                )}

                <ChatMediaList attachments={msg.attachments} isUser={isUser} />

                <div className="flex items-center justify-end gap-1.5 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:sm:opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100">
                  <button
                    type="button"
                    onClick={() => void handleCopyMessage(msg.id, msg.content)}
                    className={actionClass}
                    title="Sao chép nội dung tin nhắn"
                    aria-label="Sao chép nội dung tin nhắn"
                  >
                    {copiedMsgId === msg.id ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-300" /> Đã chép
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" /> Sao chép
                      </>
                    )}
                  </button>
                  {isUser && (
                    <button
                      type="button"
                      onClick={() => editMessage(msg.content)}
                      className={actionClass}
                      title="Sửa tin nhắn"
                      aria-label="Sửa tin nhắn"
                    >
                      <FilePenLine className="w-3 h-3" /> Sửa
                    </button>
                  )}
                  {retryPrompt && (
                    <button
                      type="button"
                      onClick={() => void sendTextNow(retryPrompt.text, retryPrompt.attachments, 'steer')}
                      disabled={uploadingFiles}
                      className={`${actionClass} disabled:opacity-40`}
                      title="Thử lại phản hồi của Lead"
                      aria-label="Thử lại phản hồi của Lead"
                    >
                      <RotateCcw className="w-3 h-3" /> Thử lại
                    </button>
                  )}
                </div>

                {/* Nested Executor Replies Thread under this Lead Message */}
                {childReplies.length > 0 && (() => {
                  const activeChildren = childReplies.filter((cm) => {
                    const ct = cm.taskId ? taskById.get(cm.taskId) : null;
                    return Boolean(ct && isTaskActiveStatus(ct.status));
                  }).length;
                  const doneChildren = childReplies.filter((cm) => {
                    const ct = cm.taskId ? taskById.get(cm.taskId) : null;
                    return ct?.status === 'completed';
                  }).length;
                  const allExpanded = childReplies.every((cm) => {
                    const ct = cm.taskId ? taskById.get(cm.taskId) : null;
                    const defaultOpen = Boolean(ct && isTaskActiveStatus(ct.status));
                    return expandedBranchIds[cm.id] ?? defaultOpen;
                  });
                  const toggleAllInThread = () => {
                    const nextVal = !allExpanded;
                    setExpandedBranchIds((prev) => {
                      const copy = { ...prev };
                      for (const cm of childReplies) copy[cm.id] = nextVal;
                      return copy;
                    });
                  };

                  return (
                    <div className="mt-2 pt-2 border-t border-hub-border/60 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-sky-300">
                          <GitBranch className="w-3 h-3" />
                          <span>
                            Nhánh thực thi ({childReplies.length})
                            {activeChildren > 0 ? ` · ${activeChildren} đang làm` : ''}
                            {doneChildren > 0 ? ` · ${doneChildren} xong` : ''}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={toggleAllInThread}
                          className="text-zinc-400 hover:text-zinc-100 transition"
                        >
                          {allExpanded ? 'Thu gọn hết' : 'Mở tất cả'}
                        </button>
                      </div>

                      <div className="border-l-2 border-sky-500/30 pl-2.5 ml-1 space-y-1.5">
                        {childReplies.map((cm) => {
                          const childTaskId = cm.taskId;
                          const childTask = childTaskId ? taskById.get(childTaskId) : null;
                          const childTel = childTask ? deriveTaskTelemetry(childTask, nowMs, snapshots) : null;
                          const childAgent = cm.agentId ?? childTask?.executorAgentId ?? 'executor';
                          const childMood = childTel
                            ? childTel.isActive
                              ? childTel.mood
                              : childTel.mood === 'error'
                                ? 'error'
                                : 'done'
                            : 'done';
                          const isOpen = expandedBranchIds[cm.id] ?? Boolean(childTel?.isActive);
                          const headingTitle =
                            childTask?.title ||
                            cm.content.replace(/^\[[^\]]+\]\s*/, '').split('\n')[0].replace(/\*\*/g, '').slice(0, 72);

                          return (
                            <div
                              key={cm.id}
                              ref={searchTarget?.messageId === cm.id ? searchMessageRef : undefined}
                              className={`rounded-xl border transition overflow-hidden ${
                                childTel?.isActive
                                  ? 'bg-hub-bg/90 border-sky-500/40'
                                  : 'bg-hub-bg/65 border-hub-border/80'
                              }`}
                            >
                              <div
                                role="button"
                                tabIndex={0}
                                onClick={() =>
                                  setExpandedBranchIds((prev) => ({ ...prev, [cm.id]: !isOpen }))
                                }
                                onKeyDown={(e) => {
                                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                    e.preventDefault();
                                    setExpandedBranchIds((prev) => ({ ...prev, [cm.id]: !isOpen }));
                                  }
                                }}
                                className="px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer hover:bg-hub-card/60 transition"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <AgentAvatar
                                    agentId={childAgent}
                                    mood={childMood}
                                    size="xs"
                                    role="exec"
                                  />
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5 text-[11px]">
                                      <span className="font-semibold text-zinc-100 shrink-0">
                                        {childAgent}
                                      </span>
                                      {childTel && (
                                        <span
                                          className={`px-1.5 py-0.2 rounded-full text-[9px] font-medium shrink-0 ${
                                            childTel.isActive
                                              ? 'bg-sky-500/20 text-sky-300'
                                              : childTel.mood === 'error'
                                                ? 'bg-rose-500/20 text-rose-300'
                                                : 'bg-emerald-500/15 text-emerald-300'
                                          }`}
                                        >
                                          {childTel.label}
                                        </span>
                                      )}
                                      {childTel && (
                                        <span className="font-mono text-[10px] text-zinc-400 shrink-0">
                                          {formatDurationCompact(childTel.elapsedMs, childTel.isActive)}
                                        </span>
                                      )}
                                      {cm.attachments && cm.attachments.length > 0 && (
                                        <span className="text-[10px] text-sky-300 shrink-0">
                                          • {cm.attachments.length} tệp
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[11px] text-zinc-400 truncate">
                                      {headingTitle}
                                    </div>
                                  </div>
                                </div>

                                <div className="flex items-center gap-1 shrink-0">
                                  {childTask && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onSelectTask(childTask.id);
                                      }}
                                      className="p-1 rounded-md text-sky-400 hover:bg-sky-500/15 transition"
                                      title="Mở Terminal / Git Diff của tác vụ này"
                                    >
                                      <Play className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {isOpen ? (
                                    <ChevronUp className="w-3.5 h-3.5 text-zinc-400" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
                                  )}
                                </div>
                              </div>

                              {isOpen && (
                                <div className="px-2.5 pb-2.5 pt-1.5 border-t border-hub-border/60 space-y-2 text-xs">
                                  <MarkdownMessage
                                    content={cm.content}
                                    isStreaming={Boolean(childTel?.isActive)}
                                  />
                                  <ChatMediaList attachments={cm.attachments} isUser={false} />
                                  <div className="flex items-center justify-end gap-2">
                                    {childTask && (
                                      <button
                                        type="button"
                                        onClick={() => onSelectTask(childTask.id)}
                                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-sky-300 hover:bg-sky-500/15 transition"
                                      >
                                        <Play className="w-3 h-3" /> Xem Terminal & Diff
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyMessage(cm.id, cm.content)}
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-zinc-400 hover:text-zinc-100 hover:bg-hub-card transition"
                                    >
                                      {copiedMsgId === cm.id ? (
                                        <>
                                          <Check className="w-3 h-3 text-emerald-300" /> Đã chép
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="w-3 h-3" /> Sao chép
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {childTaskId && (
                                <ExecutorDiffSummary
                                  key={childTaskId}
                                  taskId={childTaskId}
                                  completed={childTask?.status === 'completed'}
                                  onSelectTask={onSelectTask}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* Inline Live Sub-task Card */}
                {linkedTask && tel && (
                  <button
                    type="button"
                    onClick={() => onSelectTask(linkedTask.id)}
                    className="w-full text-left rounded-xl bg-hub-bg/80 border border-hub-border hover:border-blue-500/50 p-2.5 flex items-center justify-between gap-2 transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <AgentAvatar
                        agentId={linkedTask.executorAgentId}
                        mood={tel.mood}
                        size="xs"
                        role={linkedTask.id.startsWith('lead_chat_') ? 'lead' : 'exec'}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-blue-300 truncate">
                          {linkedTask.title}
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">
                          {linkedTask.executorAgentId} • {tel.label} •{' '}
                          {formatDurationCompact(tel.elapsedMs, tel.isActive)}
                          {tel.fileEditCount > 0 ? ` • ${tel.fileEditCount} file đã viết` : ''}
                        </div>
                      </div>
                    </div>
                    <Play className="w-4 h-4 text-blue-400 shrink-0" />
                  </button>
                )}
                {executorTaskId && (
                  <ExecutorDiffSummary
                    key={executorTaskId}
                    taskId={executorTaskId}
                    completed={linkedTask?.status === 'completed'}
                    onSelectTask={onSelectTask}
                  />
                )}
              </div>
              {isUser && (
                <div className="w-7 h-7 rounded-lg bg-slate-700 flex items-center justify-center shrink-0 mt-0.5">
                  <User className="w-4 h-4 text-slate-200" />
                </div>
              )}
            </div>
          );
        });
        })()}

        {/* Live Lead Thinking Bubble before first text chunk arrives */}
        {showPendingLeadBubble && (
          <div className="flex gap-2.5 justify-start">
            <AgentAvatar
              agentId={activeLeadTask?.executorAgentId ?? settings.leadAgentId}
              mood={activeLeadTel?.mood ?? 'thinking'}
              size="sm"
              role="lead"
              className="mt-0.5"
            />
            <div className="max-w-[85%] rounded-2xl px-3.5 py-2.5 bg-hub-card border border-blue-500/50 text-slate-100 space-y-1.5 shadow-sm shadow-blue-500/10">
              <div className="flex items-center gap-2 text-[10px]">
                <span className="font-semibold text-slate-200">
                  {activeLeadTask?.executorAgentId ?? settings.leadAgentId}
                </span>
                <span className="px-1.5 py-0.2 rounded-full bg-violet-500/20 text-violet-300 font-medium">
                  {activeLeadTel?.label ?? 'Đang nghĩ'}
                </span>
                <span className="inline-flex items-center gap-0.5 font-mono text-slate-400">
                  <Clock className="w-2.5 h-2.5" />
                  {formatDurationCompact(activeLeadTel?.elapsedMs ?? 0, true)}
                </span>
              </div>
              <div className="text-xs text-slate-300 truncate max-w-[320px]">
                {activeLeadTel?.detail || 'Đang phân tích yêu cầu và điều phối công việc...'}
              </div>
              {activeLeadTask && (
                <button
                  type="button"
                  onClick={() => onSelectTask(activeLeadTask.id)}
                  className="text-[10px] text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
                >
                  <Play className="w-3 h-3" /> Xem trực tiếp quá trình suy nghĩ
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Slash Command Palette + Composer */}
      <div className="border-t border-hub-border bg-hub-panel/90 shrink-0 relative">
        {showScrollDown && (
          <button
            type="button"
            onClick={() => scrollChatToBottom(true)}
            className="absolute -top-11 right-3 z-20 inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-blue-600/95 hover:bg-blue-500 text-white text-xs font-medium shadow-lg shadow-black/50 border border-blue-400/50 backdrop-blur transition"
            title="Kéo xuống tin nhắn mới nhất"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span>Xuống mới nhất</span>
          </button>
        )}
        {slashMatches.length > 0 && (
          <div className="max-h-56 overflow-y-auto border-b border-hub-border bg-hub-card/95 px-2 py-1.5 space-y-1">
            <div className="flex items-center justify-between px-1.5 pb-0.5 text-[10px] text-slate-400">
              <span>Lệnh nhanh (chạm để chọn)</span>
              <button
                type="button"
                onClick={() => {
                  setSlashPaletteOpen(false);
                  if (input === '/') setInput('');
                }}
                className="min-h-11 rounded px-2 text-slate-400 hover:text-slate-200 focus-visible:outline-sky-400 md:min-h-8"
              >
                Đóng
              </button>
            </div>
            {slashMatches.map((item) => (
              <button
                key={item.cmd}
                type="button"
                onClick={() => {
                  if (item.instant) {
                    void sendTextNow(item.insert);
                  } else {
                    setInput(item.insert);
                    setSlashPaletteOpen(false);
                    inputRef.current?.focus();
                  }
                }}
                className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-blue-600/20 max-md:min-h-11 focus-visible:outline-sky-400 border border-transparent hover:border-blue-500/30 flex items-center justify-between gap-2 text-xs transition"
              >
                <span className="font-mono font-semibold text-blue-300 shrink-0 flex items-center gap-1.5">
                  {item.cmd}
                  {item.badge && (
                    <span
                      className={`px-1 py-0.5 rounded text-[9px] font-sans font-semibold ${
                        item.badge === 'Mặc định'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-purple-500/20 text-purple-300'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </span>
                <span className="text-[11px] text-slate-300 truncate">{item.desc}</span>
              </button>
            ))}
          </div>
        )}

        {/* Queued messages waiting for Lead to finish current turn */}
        {queuedMessages.length > 0 && (
          <div className="px-3 py-1.5 border-b border-hub-border/70 bg-blue-500/10 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-blue-300 font-semibold shrink-0">
              Hàng đợi ({queuedMessages.length}):
            </span>
            {queuedMessages.map((q) => (
              <span
                key={q.id}
                className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full bg-hub-card border border-blue-500/40 text-slate-200 max-w-[260px]"
              >
                <span className="truncate">
                  {q.text || `[${q.attachments.length} tệp]`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setQueuedMessages((prev) => prev.filter((item) => item.id !== q.id));
                    void sendTextNow(q.text, q.attachments, 'steer');
                  }}
                  className="p-0.5 rounded-full hover:bg-amber-500/30 text-amber-300 hover:text-amber-100"
                  title="Chuyển hướng ngay (ngắt lượt Lead hiện tại và gửi tin này)"
                >
                  <Zap className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setQueuedMessages((prev) => {
                      const found = prev.find((item) => item.id === q.id);
                      found?.attachments.forEach((a) => {
                        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
                      });
                      return prev.filter((item) => item.id !== q.id);
                    })
                  }
                  className="p-0.5 rounded-full hover:bg-rose-500/30 text-slate-400 hover:text-rose-200"
                  title="Hủy khỏi hàng đợi"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Follow-up mode strip while Lead is actively running */}
        {isLeadBusy && (
          <div className="px-3 py-1 border-b border-hub-border/60 bg-hub-bg/70 flex items-center justify-between gap-2 text-[11px]">
            <span className="text-zinc-400 truncate flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
              <span>Lead đang chạy</span>
            </span>
            <div
              className="inline-flex items-center rounded-lg bg-hub-card border border-hub-border p-0.5 shrink-0"
              role="group"
              aria-label="Chế độ gửi khi Lead đang chạy"
            >
              <button
                type="button"
                onClick={() => updateFollowUpMode('steer')}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 transition ${
                  followUpMode === 'steer'
                    ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
                title="Chuyển hướng ngay (giống Codex): ngắt lượt Lead hiện tại và làm theo tin mới, giữ nguyên Executor đang chạy"
              >
                <Zap className="w-3 h-3" />
                <span>Chuyển hướng</span>
              </button>
              <button
                type="button"
                onClick={() => updateFollowUpMode('queue')}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 transition ${
                  followUpMode === 'queue'
                    ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
                title="Hàng chờ: xếp tin nhắn vào hàng đợi và tự gửi ngay khi Lead xong lượt hiện tại"
              >
                <ListEnd className="w-3 h-3" />
                <span>Hàng chờ</span>
              </button>
            </div>
          </div>
        )}

        {/* Pending uploaded attachments preview strip */}
        {(pendingAttachments.length > 0 || uploadingFiles || uploadError) && (
          <div className="px-3 pt-2 pb-1 border-b border-hub-border/70 bg-hub-bg/60 space-y-1.5">
            {uploadError && <div className="text-[11px] text-rose-300">{uploadError}</div>}
            <div className="flex flex-wrap items-center gap-2">
              {pendingAttachments.map(({ attachment, previewUrl }) => (
                <div
                  key={attachment.id}
                  className="inline-flex items-center gap-1.5 pl-1.5 pr-2 py-1 rounded-xl bg-hub-card border border-hub-border text-[11px] text-slate-200 max-w-[220px]"
                >
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt={attachment.name}
                      className="w-7 h-7 rounded-lg object-cover shrink-0"
                    />
                  ) : attachment.kind === 'image' ? (
                    <ImageIcon className="w-4 h-4 text-sky-300 shrink-0" />
                  ) : (
                    <FileText className="w-4 h-4 text-sky-300 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[11px]">{attachment.name}</div>
                    <div className="text-[9px] text-slate-400">{formatBytes(attachment.size)}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removePendingAttachment(attachment.id)}
                    className="p-0.5 rounded hover:bg-rose-500/25 text-slate-400 hover:text-rose-200 shrink-0"
                    title="Gỡ tệp"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              {uploadingFiles && (
                <span className="text-[11px] text-blue-300 animate-pulse">Đang tải tệp lên...</span>
              )}
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="p-2.5 sm:p-3">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleFilesSelected(e.target.files);
              }
              e.target.value = '';
            }}
          />
          <div className="rounded-2xl bg-hub-card border border-hub-border focus-within:border-sky-500/60 px-2 py-1.5 flex items-center gap-1.5 transition">
            <div
              className="relative shrink-0"
              onBlur={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setComposerMenuOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !composerMenuOpen) return;
                event.preventDefault();
                setComposerMenuOpen(false);
                composerMenuButtonRef.current?.focus();
              }}
            >
              <button
                ref={composerMenuButtonRef}
                type="button"
                aria-label="Mở tùy chọn soạn tin"
                aria-expanded={composerMenuOpen}
                aria-controls={composerMenuOpen ? composerMenuId : undefined}
                onClick={() => setComposerMenuOpen((open) => !open)}
                className="grid size-11 place-items-center rounded-xl bg-hub-bg text-sky-300 hover:bg-hub-border focus-visible:outline-sky-400 md:size-8"
              >
                <Plus aria-hidden="true" className="size-5" />
              </button>
              {composerMenuOpen && (
                <>
                  <div className="fixed inset-0 z-30" aria-hidden="true" onClick={() => {
                    setComposerMenuOpen(false);
                    composerMenuButtonRef.current?.focus();
                  }} />
                  <div
                    id={composerMenuId}
                    ref={composerMenuRef}
                    role="group"
                    aria-label="Tùy chọn soạn tin"
                    className="absolute bottom-full left-0 z-40 mb-2 w-48 rounded-xl border border-hub-border bg-hub-panel p-1.5 text-xs text-slate-200 shadow-xl"
                  >
                    {[
                      { label: 'Đính kèm tệp', Icon: Paperclip, disabled: uploadingFiles, select: () => fileInputRef.current?.click() },
                      { label: 'Lệnh nhanh /', Icon: Terminal, select: () => setSlashPaletteOpen(true) },
                      { label: 'Ghi nhớ dự án', Icon: BookOpen, disabled: !settings.activeRepoId, select: () => setMemoryOpen(true) },
                      { label: 'Tạo dự án mới', Icon: FolderPlus, select: () => setCreatingProject(true) },
                    ].map(({ label, Icon, disabled, select }) => (
                      <button
                        key={label}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          setComposerMenuOpen(false);
                          composerMenuButtonRef.current?.focus();
                          select();
                        }}
                        className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-hub-card focus-visible:outline-sky-400 disabled:opacity-40 md:min-h-8"
                      >
                        <Icon aria-hidden="true" className="size-4" /> {label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            <textarea
              ref={inputRef}
              data-chat-composer
              rows={1}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (e.target.value.startsWith('/')) setSlashPaletteOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                } else if (e.key === 'ArrowUp' && !input && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                  e.preventDefault();
                  if (!e.repeat) void recallLastUserMessage(e.currentTarget);
                }
              }}
              onPaste={(e) => {
                const items = e.clipboardData?.files;
                if (items && items.length > 0) {
                  e.preventDefault();
                  void handleFilesSelected(items);
                }
              }}
              placeholder={
                isLeadBusy
                  ? followUpMode === 'steer'
                    ? 'Lead đang chạy — nhập để chuyển hướng ngay...'
                    : 'Lead đang xử lý — nhập tiếp để xếp hàng đợi tự gửi...'
                  : 'Nhắn với Lead Agent, dán ảnh hoặc gõ /...'
              }
              className="flex-1 min-w-0 resize-none bg-transparent px-1.5 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
            />
            {SpeechRecognition && (
              <button
                type="button"
                onClick={toggleSpeech}
                aria-pressed={listening || handsFreeState === 'listening'}
                aria-label={handsFreeState === 'speaking' ? 'Ngắt lời ZiK' : handsFreeState !== 'idle' ? 'Dừng rảnh tay' : listening ? 'Dừng nhập bằng giọng nói' : 'Nhập bằng giọng nói'}
                className={`size-11 rounded-xl shrink-0 flex items-center justify-center transition focus-visible:outline-sky-400 ${
                  listening || handsFreeState === 'listening' ? 'bg-rose-500/20 text-rose-300' : 'text-zinc-400 hover:text-sky-300 hover:bg-hub-bg'
                }`}
              >
                {listening || handsFreeState === 'listening' ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>
            )}
            <button
              type="button"
              aria-label={leadConfigLabel}
              title={leadConfigLabel}
              aria-haspopup="dialog"
              onClick={() => setControlsExpanded(true)}
              className="inline-flex min-h-11 min-w-11 max-w-24 shrink-0 items-center gap-1 rounded-lg border border-hub-border bg-hub-bg px-1.5 text-left text-[10px] text-slate-200 hover:bg-hub-border focus-visible:outline-sky-400 md:min-h-8 md:max-w-32"
            >
              <Brain aria-hidden="true" className="size-3.5 shrink-0 text-sky-400" />
              <span className="min-w-0">
                <span className="block truncate">{leadModelLabel}</span>
                <span className="block truncate text-slate-400">{leadEffortLabel}</span>
              </span>
            </button>
            <button
              type="submit"
              disabled={uploadingFiles || (!input.trim() && pendingAttachments.length === 0)}
              aria-label={isLeadBusy ? (followUpMode === 'steer' ? 'Chuyển hướng' : 'Xếp hàng') : 'Gửi tin nhắn'}
              className={`min-h-11 min-w-11 justify-center px-2 py-1.5 rounded-xl disabled:opacity-40 text-white focus-visible:outline-sky-400 md:min-h-8 md:min-w-0 md:px-3.5 text-xs sm:text-sm font-medium flex items-center gap-1.5 shrink-0 transition ${
                isLeadBusy
                  ? followUpMode === 'steer'
                    ? 'bg-amber-600 hover:bg-amber-500'
                    : 'bg-indigo-600 hover:bg-indigo-500'
                  : 'bg-sky-600 hover:bg-sky-500'
              }`}
              title={
                isLeadBusy
                  ? followUpMode === 'steer'
                    ? 'Ngắt lượt Lead hiện tại và chuyển hướng ngay (giữ ngữ cảnh)'
                    : 'Thêm vào hàng đợi để tự gửi ngay sau lượt này'
                  : 'Gửi tin nhắn'
              }
            >
              {isLeadBusy && followUpMode === 'steer' ? (
                <Zap className="w-3.5 h-3.5" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              <span className="hidden lg:inline">
                {isLeadBusy ? (followUpMode === 'steer' ? 'Chuyển hướng' : 'Xếp hàng') : 'Gửi'}
              </span>
            </button>
          </div>
          {SpeechRecognition && (
            <div className="flex items-center gap-2 px-2 text-xs">
              <button
                type="button"
                onClick={toggleHandsFree}
                aria-label="Chế độ rảnh tay"
                aria-pressed={handsFreeState !== 'idle'}
                className={`min-h-11 rounded-lg px-2 focus-visible:outline-sky-400 ${handsFreeState !== 'idle' ? 'bg-sky-500/15 text-sky-300' : 'text-zinc-400 hover:text-sky-300'}`}
              >
                {handsFreePreferred && handsFreeState === 'idle' ? 'Tiếp tục rảnh tay' : 'Rảnh tay'}
              </button>
              <span role="status" aria-live="polite" className="text-zinc-400">{HANDS_FREE_LABELS[handsFreeState]}</span>
            </div>
          )}
          {interimSpeech && <p className="px-2 pt-1 text-xs italic text-zinc-400">{interimSpeech}</p>}
          {speechHint && <p role="status" className="px-2 pt-1 text-xs text-zinc-400">{speechHint}</p>}
          {speechError && <p role="alert" className="px-2 pt-1 text-xs text-rose-300">{speechError}</p>}
        </form>
      </div>
    </main>
  );
};
