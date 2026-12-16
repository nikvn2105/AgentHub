import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ApplyResultMode, AutonomyMode, HubSettings } from '@agenthub/shared';
import type { AgentHubDatabase } from '../db/database.js';
import {
  DEFAULT_ALWAYS_ON_SKILLS,
  findSharedSkill,
  listSharedSkillCatalog,
  syncSharedSkills,
} from '../agents/skills-sync.js';

const execFileAsync = promisify(execFile);

export interface SlashChatAuthContext {
  actor: string;
  scope: 'admin' | 'remote' | 'agent';
  deviceId: string | null;
  hasShellPin: boolean;
  hasShellUnlock: boolean;
}

export interface SlashCommandDeps {
  db: AgentHubDatabase;
  broadcast: (event: import('@agenthub/shared').WsEvent) => void;
  getQuotaSnapshots: () => Record<string, import('@agenthub/shared').QuotaSnapshot>;
  killTask: (taskId: string) => Promise<{ killed: boolean; pid: number | null }>;
  readTaskDiffStat: (taskId: string) => Promise<import('@agenthub/shared').DiffFileSummary[]>;
  requestApplyResult: (
    taskId: string,
    mode: ApplyResultMode,
    targetBranch?: string,
  ) => Promise<import('@agenthub/shared').ApprovalRequest>;
}

export type SlashHandleResult =
  | { handled: false; rewrittenPrompt?: string }
  | {
      handled: true;
      reply: string;
      taskId?: string | null;
      approvalId?: string | null;
    };

export const SLASH_HELP_TEXT = [
  '**Danh sách lệnh nhanh AgentHub** *(lệnh hệ thống phản hồi tức thì, tốn 0 quota AI)*:',
  '',
  '**Phiên & giao việc**',
  '- `/help` — Hiện bảng lệnh này',
  '- `/new <tên-dự-án>` — Tạo thư mục dự án mới trong `AgentHub/projects` & mở phiên sạch',
  '- `/clear` (`/reset`) — Làm mới phiên hội thoại Lead (giữ nguyên dự án hiện tại)',
  '- `/dispatch <việc>` (`/giao`) — Giao thẳng công việc cho Executor',
  '- `/plan <việc>` — Yêu cầu Lead lập kế hoạch từng bước trước khi giao',
  '',
  '**Agent, Chế độ & Quyền Admin**',
  '- `/mode <advisory|supervised|autonomous>` — Đổi chế độ tự chủ',
  '- `/lead <agentId>` — Đổi Lead Agent (VD: `/lead codex-3`, `/lead claude`)',
  '- `/exec <target>` — Đổi Executor (VD: `/exec codex-pool`, `/exec claude`)',
  '- `/admin <on|off>` — Bật/tắt Chế độ Admin toàn quyền máy tính',
  '',
  '**Tác vụ, Quota & Hệ thống PC**',
  '- `/quota` — Xem % quota 5h & tuần của tất cả agent',
  '- `/status` (`/tasks`) — Xem trạng thái các tác vụ & thẻ chờ duyệt',
  '- `/stop [taskId]` (`/kill`) — Dừng ngay tác vụ đang chạy gần nhất (hoặc theo ID)',
  '- `/diff [taskId]` — Xem danh sách file thay đổi (`--stat`) của tác vụ',
  '- `/apply [merge|cherry-pick|push-pr] [taskId]` — Tạo thẻ duyệt áp dụng kết quả',
  '- `/skills [list|pin <tên[:mức]>|unpin <tên>]` — Đồng bộ skills & ghim skill mặc định (mặc định: `ponytail:full`)',
  '- `/pc` — Xem nhanh CPU, RAM và dung lượng trống các ổ đĩa PC',
].join('\n');

async function getPcStatsSummary(): Promise<string> {
  const totalMemGb = (os.totalmem() / 1024 ** 3).toFixed(1);
  const freeMemGb = (os.freemem() / 1024 ** 3).toFixed(1);
  const usedPct = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model?.trim() || 'CPU';
  const uptimeHours = (os.uptime() / 3600).toFixed(1);

  const lines = [
    '**Thông số PC hiện tại (trực tiếp, 0 quota):**',
    `- **CPU**: ${cpuModel} (${cpus.length} luồng)`,
    `- **RAM**: còn **${freeMemGb} GB** / ${totalMemGb} GB (đang dùng ${usedPct}%)`,
    `- **Uptime**: ${uptimeHours} giờ • **Daemon PID**: ${process.pid}`,
  ];

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { \"$($_.DeviceID)|$($_.VolumeName)|$([Math]::Round($_.FreeSpace/1GB,1))|$([Math]::Round($_.Size/1GB,1))\" }",
        ],
        { timeout: 5000, windowsHide: true },
      );
      const drives = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (drives.length > 0) {
        lines.push('- **Ổ đĩa**:');
        for (const row of drives) {
          const [id, label, freeGb, sizeGb] = row.split('|');
          lines.push(`  - \`${id}\`${label ? ` (${label})` : ''}: trống **${freeGb} GB** / ${sizeGb} GB`);
        }
      }
    } catch {
      lines.push('- **Ổ đĩa**: không đọc được thông số ổ đĩa lúc này.');
    }
  }
  return lines.join('\n');
}

export async function handleSlashCommand(
  rawMessage: string,
  deps: SlashCommandDeps,
  auth?: SlashChatAuthContext,
): Promise<SlashHandleResult> {
  const trimmed = rawMessage.trim();
  if (!trimmed.startsWith('/')) return { handled: false };

  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { handled: false };

  const cmd = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();

  // Keep /dispatch, /run, /giao handled by LeadOrchestrator directly
  if (cmd === 'dispatch' || cmd === 'run' || cmd === 'giao') {
    return { handled: false };
  }

  // /plan <request>: rewrite prompt and forward to Lead CLI
  if (cmd === 'plan') {
    if (!rest) {
      return { handled: true, reply: 'Cách dùng: `/plan <mô tả công việc muốn lập kế hoạch>`' };
    }
    return {
      handled: false,
      rewrittenPrompt:
        `[CHẾ ĐỘ LẬP KẾ HOẠCH] Hãy phân tích và lập kế hoạch chi tiết từng bước bằng tiếng Việt cho yêu cầu sau. ` +
        `CHƯA gọi dispatch_task hay sửa mã nguồn cho tới khi người dùng đồng ý.\n\nYêu cầu: ${rest}`,
    };
  }

  const { db, broadcast } = deps;
  const settings = db.getSettings();

  if (cmd === 'help' || cmd === 'commands') {
    return { handled: true, reply: SLASH_HELP_TEXT };
  }

  if (cmd === 'pc') {
    return { handled: true, reply: await getPcStatsSummary() };
  }

  if (cmd === 'quota') {
    const profiles = db.listProfiles();
    const snaps = deps.getQuotaSnapshots();
    const lines = ['**Quota các Agent hiện tại:**'];
    for (const p of profiles) {
      const s = snaps[p.id];
      if (!s || s.status === 'unknown' || s.confidence === 'none') {
        lines.push(`- **${p.name}** (\`${p.id}\`): chưa đo được`);
        continue;
      }
      const p5 = s.primaryRemainingPct != null ? `5h còn **${Math.round(s.primaryRemainingPct)}%**` : '5h: ?';
      const p7 = s.secondaryRemainingPct != null ? `Tuần còn **${Math.round(s.secondaryRemainingPct)}%**` : '';
      const cd = p.cooldownUntil && Date.parse(p.cooldownUntil) > Date.now() ? ' • *Cooldown*' : '';
      lines.push(`- **${p.name}** (\`${p.id}\`): ${[p5, p7].filter(Boolean).join(' • ')}${cd}`);
    }
    return { handled: true, reply: lines.join('\n') };
  }

  if (cmd === 'status' || cmd === 'tasks') {
    const tasks = db.listTasks(6);
    const pendingApprovals = db.listApprovals().filter((a) => a.status === 'pending');
    const lines = [
      `**Trạng thái hệ thống**: Mode \`${settings.autonomyMode}\` • Admin \`${settings.agentAdminMode ? 'BẬT' : 'TẮT'}\` • Lead \`${settings.leadAgentId}\` • Exec \`${settings.executorTarget}\``,
      `- Thẻ đang chờ duyệt: **${pendingApprovals.length}**`,
    ];
    if (tasks.length === 0) {
      lines.push('- Chưa có tác vụ nào.');
    } else {
      lines.push('- **Tác vụ gần nhất**:');
      for (const t of tasks) {
        lines.push(`  - \`${t.id}\` [${t.status}] ${t.title} (${t.executorAgentId})`);
      }
    }
    return { handled: true, reply: lines.join('\n') };
  }

  if (cmd === 'clear' || cmd === 'reset') {
    db.setKv(`lead_session_id:${settings.leadAgentId}`, null);
    db.clearChatMessages();
    broadcast({ type: 'chat_cleared' });
    return {
      handled: true,
      reply: `Đã xóa sạch lịch sử chat và làm mới phiên hội thoại cho Lead Agent \`${settings.leadAgentId}\`.`,
    };
  }

  if (cmd === 'skills' || cmd === 'reload-skills') {
    const parts = rest.split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? '').toLowerCase();
    const currentPinned = settings.alwaysOnSkills ?? DEFAULT_ALWAYS_ON_SKILLS;

    if (sub === 'list') {
      const catalog = listSharedSkillCatalog(true);
      const lines = [
        `**Skill luôn bật mặc định**: ${currentPinned.length > 0 ? currentPinned.map((s) => `\`${s}\``).join(', ') : '(không có)'}`,
        `**Toàn bộ ${catalog.length} skills đã cài**:`,
        ...catalog.map((s) => `- \`${s.name}\`: ${s.description.slice(0, 120)}`),
      ];
      return { handled: true, reply: lines.join('\n') };
    }

    if (sub === 'pin' || sub === 'default') {
      const spec = parts.slice(1).join(':').trim();
      if (!spec) {
        return {
          handled: true,
          reply: 'Cách dùng: `/skills pin <tên-skill[:mức]>` (VD: `/skills pin ponytail:full`, `/skills pin react-best-practices`).',
        };
      }
      const resolved = findSharedSkill(spec);
      if (!resolved) {
        return {
          handled: true,
          reply: `Không tìm thấy skill \`${spec}\` trong thư mục skills dùng chung. Gõ \`/skills list\` để xem tên đúng.`,
        };
      }
      const canonical = resolved.level ? `${resolved.meta.name}:${resolved.level}` : resolved.meta.name;
      const nextPinned = [
        ...currentPinned.filter((s) => s.split(':')[0].toLowerCase() !== resolved.meta.name.toLowerCase()),
        canonical,
      ];
      const updated: HubSettings = { ...settings, alwaysOnSkills: nextPinned };
      db.saveSettings(updated);
      db.setKv(`lead_session_id:${updated.leadAgentId}`, null);
      broadcast({ type: 'settings_updated', settings: updated });
      return {
        handled: true,
        reply: `Đã ghim skill mặc định **\`${canonical}\`** cho toàn bộ agent (Lead, Executor, Critic) và làm mới phiên Lead.\nDanh sách luôn bật hiện tại: ${nextPinned.map((s) => `\`${s}\``).join(', ')}.`,
      };
    }

    if (sub === 'unpin' || sub === 'remove') {
      const target = (parts[1] ?? '').trim().toLowerCase();
      if (!target) {
        return { handled: true, reply: 'Cách dùng: `/skills unpin <tên-skill>` (VD: `/skills unpin ponytail`).' };
      }
      const nextPinned = currentPinned.filter((s) => s.split(':')[0].toLowerCase() !== target);
      const updated: HubSettings = { ...settings, alwaysOnSkills: nextPinned };
      db.saveSettings(updated);
      db.setKv(`lead_session_id:${updated.leadAgentId}`, null);
      broadcast({ type: 'settings_updated', settings: updated });
      return {
        handled: true,
        reply: `Đã gỡ \`${target}\` khỏi danh sách skill luôn bật.\nCòn lại: ${nextPinned.length > 0 ? nextPinned.map((s) => `\`${s}\``).join(', ') : '(trống)'}.`,
      };
    }

    const result = syncSharedSkills(db.listProfiles());
    db.recordAudit({
      action: 'skills_reloaded',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      details: {
        via: '/skills',
        skillCount: result.skills.length,
        targetsSynced: result.targetsSynced,
        linked: result.linked,
        pruned: result.pruned,
      },
    });
    return {
      handled: true,
      reply:
        `Đã đồng bộ **${result.skills.length} skills** tới **${result.targetsSynced} profile** (+${result.linked} mới, -${result.pruned} cũ).\n` +
        `- **Skill luôn bật mặc định**: ${currentPinned.length > 0 ? currentPinned.map((s) => `\`${s}\``).join(', ') : '(không có)'}\n` +
        `- Dùng \`/skills list\`, \`/skills pin <tên[:mức]>\`, \`/skills unpin <tên>\` để quản lý.`,
    };
  }

  if (cmd === 'mode') {
    const modeMap: Record<string, AutonomyMode> = {
      advisory: 'advisory',
      tuvan: 'advisory',
      supervised: 'supervised',
      duyet: 'supervised',
      autonomous: 'autonomous',
      tulai: 'autonomous',
    };
    const nextMode = modeMap[rest.toLowerCase()];
    if (!nextMode) {
      return {
        handled: true,
        reply: `Chế độ hiện tại: \`${settings.autonomyMode}\`. Dùng: \`/mode advisory\`, \`/mode supervised\`, hoặc \`/mode autonomous\`.`,
      };
    }
    const updated: HubSettings = { ...settings, autonomyMode: nextMode };
    db.saveSettings(updated);
    db.recordAudit({
      action: 'session_roles_updated',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      details: { via: '/mode', autonomyMode: nextMode },
    });
    broadcast({ type: 'settings_updated', settings: updated });
    return { handled: true, reply: `Đã chuyển chế độ tự chủ sang **\`${nextMode}\`**.` };
  }

  if (cmd === 'lead') {
    const profiles = db.listProfiles();
    const target = profiles.find((p) => p.id.toLowerCase() === rest.toLowerCase());
    if (!target) {
      return {
        handled: true,
        reply: `Lead hiện tại: \`${settings.leadAgentId}\`. Chọn 1 trong: ${profiles.map((p) => `\`${p.id}\``).join(', ')}.`,
      };
    }
    const updated: HubSettings = { ...settings, leadAgentId: target.id };
    db.saveSettings(updated);
    db.recordAudit({
      action: 'session_roles_updated',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      details: { via: '/lead', leadAgentId: target.id },
    });
    broadcast({ type: 'settings_updated', settings: updated });
    return { handled: true, reply: `Đã chuyển **Lead Agent** sang **${target.name}** (\`${target.id}\`).` };
  }

  if (cmd === 'exec' || cmd === 'executor') {
    const profiles = db.listProfiles();
    const normalized = rest.toLowerCase();
    const targetId =
      normalized === 'codex-pool' || normalized === 'pool'
        ? 'codex-pool'
        : profiles.find((p) => p.id.toLowerCase() === normalized)?.id;
    if (!targetId) {
      return {
        handled: true,
        reply: `Executor hiện tại: \`${settings.executorTarget}\`. Chọn \`codex-pool\` hoặc: ${profiles.map((p) => `\`${p.id}\``).join(', ')}.`,
      };
    }
    const updated: HubSettings = { ...settings, executorTarget: targetId };
    db.saveSettings(updated);
    db.recordAudit({
      action: 'session_roles_updated',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      details: { via: '/exec', executorTarget: targetId },
    });
    broadcast({ type: 'settings_updated', settings: updated });
    return { handled: true, reply: `Đã chuyển **Executor** sang **\`${targetId}\`**.` };
  }

  if (cmd === 'admin') {
    const arg = rest.toLowerCase();
    if (arg !== 'on' && arg !== 'off' && arg !== 'bat' && arg !== 'tat') {
      return {
        handled: true,
        reply: `Chế độ Admin toàn quyền máy tính hiện đang **${settings.agentAdminMode ? 'BẬT' : 'TẮT'}**. Dùng \`/admin on\` hoặc \`/admin off\`.`,
      };
    }
    const nextAdmin = arg === 'on' || arg === 'bat';
    if (nextAdmin && auth?.scope === 'remote' && auth.hasShellPin && !auth.hasShellUnlock) {
      return {
        handled: true,
        reply:
          'Từ chối bật Chế độ Admin từ xa: tài khoản đã đặt Shell PIN. Vui lòng bật bằng nút **Bật Admin** trong thanh chọn Agent (để nhập Shell PIN) hoặc mở khóa Shell PIN trước.',
      };
    }
    const updated: HubSettings = { ...settings, agentAdminMode: nextAdmin };
    db.saveSettings(updated);
    db.setKv(`lead_session_id:${updated.leadAgentId}`, null);
    db.recordAudit({
      action: nextAdmin ? 'agent_admin_mode_enabled' : 'agent_admin_mode_disabled',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      details: { via: '/admin', agentAdminMode: nextAdmin },
    });
    broadcast({ type: 'settings_updated', settings: updated });
    return {
      handled: true,
      reply: nextAdmin
        ? '⚠️ **ĐÃ BẬT CHẾ ĐỘ ADMIN TOÀN QUYỀN MÁY TÍNH** (và làm mới phiên Lead). Agent có toàn quyền PowerShell, tệp/thư mục và điều khiển máy tính.'
        : 'Đã **TẮT** Chế độ Admin toàn quyền máy tính (quay về chỉ thao tác trong thư mục dự án).',
    };
  }

  if (cmd === 'stop' || cmd === 'kill') {
    const targetId =
      rest ||
      db.listTasks(20).find((t) => t.status === 'running' || t.status === 'fixing' || t.status === 'reviewing')
        ?.id;
    if (!targetId) {
      return { handled: true, reply: 'Hiện không có tác vụ nào đang chạy để dừng.' };
    }
    const res = await deps.killTask(targetId);
    db.recordAudit({
      action: 'task_killed',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      targetId,
      details: { via: '/stop', killed: res.killed, pid: res.pid },
    });
    return {
      handled: true,
      taskId: targetId,
      reply: res.killed
        ? `Đã dừng tác vụ \`${targetId}\` (PID: ${res.pid ?? 'n/a'}).`
        : `Tác vụ \`${targetId}\` không còn đang chạy.`,
    };
  }

  if (cmd === 'diff') {
    const targetTask = rest
      ? db.getTask(rest)
      : db.listTasks(20).find((t) => Boolean(t.worktreePath));
    if (!targetTask) {
      return { handled: true, reply: 'Không tìm thấy tác vụ nào có git worktree để xem diff.' };
    }
    const files = await deps.readTaskDiffStat(targetTask.id);
    if (files.length === 0) {
      return {
        handled: true,
        taskId: targetTask.id,
        reply: `Tác vụ \`${targetTask.id}\` (**${targetTask.title}**) hiện chưa có file thay đổi nào.`,
      };
    }
    const lines = [`**Diff của \`${targetTask.id}\`** (${files.length} file):`];
    for (const f of files.slice(0, 30)) {
      lines.push(`- \`${f.path}\` (+${f.additions} / -${f.deletions}${f.tooLarge ? ', quá lớn' : ''})`);
    }
    if (files.length > 30) lines.push(`… và ${files.length - 30} file khác (xem chi tiết ở tab Tasks → Git Diff).`);
    return { handled: true, taskId: targetTask.id, reply: lines.join('\n') };
  }

  if (cmd === 'apply') {
    const tokens = rest.split(/\s+/).filter(Boolean);
    let mode: ApplyResultMode = 'merge';
    let taskArg = '';
    for (const tok of tokens) {
      if (tok === 'merge' || tok === 'cherry-pick' || tok === 'push-pr') {
        mode = tok;
      } else if (!taskArg) {
        taskArg = tok;
      }
    }
    const targetTask = taskArg
      ? db.getTask(taskArg)
      : db.listTasks(20).find((t) => Boolean(t.worktreePath && t.branchName));
    if (!targetTask) {
      return { handled: true, reply: 'Không tìm thấy tác vụ nào có nhánh worktree để áp dụng kết quả.' };
    }
    const approval = await deps.requestApplyResult(targetTask.id, mode);
    return {
      handled: true,
      taskId: targetTask.id,
      approvalId: approval.id,
      reply: `Đã tạo thẻ duyệt **Áp dụng kết quả (${mode})** cho \`${targetTask.id}\`. Vui lòng bấm **Duyệt & Chạy** trên thẻ duyệt.`,
    };
  }

  if (cmd === 'new') {
    const rawName = rest.trim();
    if (!rawName || rawName.length > 80) {
      return { handled: true, reply: 'Cách dùng: `/new <tên-dự-án>` (1–80 ký tự).' };
    }
    if (/[<>:"/\\|?*\x00-\x1f]/.test(rawName) || rawName === '.' || rawName === '..' || rawName.includes('..')) {
      return { handled: true, reply: 'Tên dự án không được chứa ký tự đường dẫn (`/`, `\\`, `..`, `:`, `*`, `?`, `"`, `<`, `>`, `|`).' };
    }
    const projectsRoot = process.env.AGENTHUB_PROJECTS_ROOT?.trim() || path.resolve(process.cwd(), 'projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    const projectDir = path.resolve(projectsRoot, rawName);
    const rel = path.relative(projectsRoot, projectDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { handled: true, reply: 'Tên dự án không hợp lệ.' };
    }
    fs.mkdirSync(projectDir, { recursive: true });
    if (!fs.existsSync(path.join(projectDir, '.git'))) {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: projectDir, windowsHide: true });
      await execFileAsync('git', ['config', 'user.email', 'agenthub@local'], { cwd: projectDir, windowsHide: true });
      await execFileAsync('git', ['config', 'user.name', 'AgentHub'], { cwd: projectDir, windowsHide: true });
      const readmePath = path.join(projectDir, 'README.md');
      if (!fs.existsSync(readmePath)) {
        fs.writeFileSync(readmePath, `# ${rawName}\n`, 'utf8');
      }
      await execFileAsync('git', ['add', '.'], { cwd: projectDir, windowsHide: true });
      await execFileAsync('git', ['commit', '-m', `Init project ${rawName}`], { cwd: projectDir, windowsHide: true });
    }
    const existing = settings.repos.find((r) => path.resolve(r.path).toLowerCase() === projectDir.toLowerCase());
    const repoEntry = existing ?? {
      id: `proj_${crypto.randomBytes(4).toString('hex')}`,
      name: rawName,
      path: projectDir,
      defaultBranch: 'main',
    };
    const nextRepos = existing ? settings.repos : [repoEntry, ...settings.repos];
    const nextAllowed = settings.allowedWorkspaceRoots.some(
      (root) => path.resolve(root).toLowerCase() === path.resolve(projectsRoot).toLowerCase(),
    )
      ? settings.allowedWorkspaceRoots
      : [...settings.allowedWorkspaceRoots, projectsRoot];
    const updated: HubSettings = {
      ...settings,
      repos: nextRepos,
      activeRepoId: repoEntry.id,
      allowedWorkspaceRoots: nextAllowed,
    };
    db.saveSettings(updated);
    db.setKv(`lead_session_id:${updated.leadAgentId}`, null);
    db.recordAudit({
      action: 'project_created',
      actor: auth?.actor ?? 'chat-command',
      scope: auth?.scope ?? 'admin',
      deviceId: auth?.deviceId ?? null,
      targetId: repoEntry.id,
      details: { via: '/new', name: repoEntry.name, path: repoEntry.path },
    });
    broadcast({ type: 'settings_updated', settings: updated });
    return {
      handled: true,
      reply: `Đã mở phiên dự án mới **${repoEntry.name}** tại \`${repoEntry.path}\` (đã khởi tạo git và làm mới phiên Lead).`,
    };
  }

  // Unknown /command -> pass through to Lead CLI (e.g. /agent-desktop or custom skills!)
  return { handled: false };
}
