# AgentHub — Tài liệu Bàn Giao & Ngữ Cảnh Dự Án cho Claude

Tệp này cung cấp toàn bộ ngữ cảnh kỹ thuật, quy ước vận hành và trạng thái hiện tại để Claude tiếp quản phát triển & bảo trì **AgentHub** mà không cần dò lại từ đầu.

## 1. Tổng quan & Kiến trúc
- **Repo:** `https://github.com/nikvn2105/AgentHub.git` (nhánh chính `main`)
- **Thư mục local:** `C:\Users\Administrator\AgentHub`
- **Mục tiêu:** Trung tâm điều phối đa tài khoản AI CLI (**Codex Pool 5 tài khoản**, **Claude CLI**, **Antigravity / AGY CLI**) với **Lead Agent MCP Orchestrator**, **3-Layer Quota Engine**, **Web UI / iPhone PWA**, **Tauri v2 Desktop**, và **iOS wrapper**.
- **Monorepo (`packages/`):**
  - `packages/shared` (`@agenthub/shared`): TypeScript types, model catalog (`gpt-6.2-sol`, `claude-opus-5-5`, `gemini-4-neon-high`), defaults.
  - `packages/daemon` (`@agenthub/daemon`): Express + WebSocket + MCP Streamable HTTP server (`127.0.0.1:4789`), SQLite (`node:sqlite`), `LeadOrchestrator`, `CodexPoolManager`, `HybridQuotaEngine`, `GitWorktreeManager`, `CliProcessRunner`.
  - `packages/web-ui` (`@agenthub/web-ui`): React + Vite + Tailwind UI, build ra `packages/web-ui/dist` và được daemon phục vụ trực tiếp.
  - `packages/desktop`: Tauri v2 desktop wrapper.
  - `packages/ios`: iOS WKWebView wrapper (`UNUserNotificationCenter`, `BGAppRefresh`, ký chứng chỉ cá nhân qua GitHub Actions / Sideload).
- **Tài liệu kiến trúc bổ sung trong repo:** `docs/ARCHITECTURE.md`, `docs/mcp.md`, `docs/worktree-and-apply.md`, `docs/REMOTE_IPHONE.md`, `docs/windows-and-diagnostics.md`.

## 2. Môi trường Máy Chủ (Windows)
- **OS & Shell:** Windows 10 (PowerShell 5.1 — không dùng `&&`/`||`, dùng `;` và kiểm tra `$LASTEXITCODE`).
- **Toolchain PATH:** Nếu shell thiếu PATH, thêm `C:\Users\Administrator\nodejs;C:\Program Files\Git\cmd`.
- **NPM/NPX trên Windows:** Luôn dùng `npm.cmd` và `npx.cmd` (tránh lỗi ExecutionPolicy với `.ps1`).
- **Git commit:** Máy chưa cấu hình global `user.name`/`user.email`; lấy từ commit gần nhất:
  ```powershell
  $an = git log -1 --format="%an"; $ae = git log -1 --format="%ae"
  git -c user.name="$an" -c user.email="$ae" commit -m "..."
  ```
- **File untracked cần giữ nguyên (KHÔNG `git add`):** `start-daemon-admin.cmd`.
- **Thư mục dữ liệu runtime:** `C:\Users\Administrator\AppData\Local\AgentHub\`
  - SQLite DB: `agenthub.sqlite` (WAL mode)
  - Local admin token: `local.token` (KHÔNG bao giờ in ra chat/log)
  - Media upload: `media/`, Logs: `logs/`, Worktrees: `wt/`
- **Chạy nền quyền Admin:** Windows Scheduled Task tên `AgentHubDaemon` (chạy `node packages\daemon\dist\index.js` lắng nghe `127.0.0.1:4789`).
- **Truy cập từ xa (iPhone):** Qua **Tailscale Funnel** (lắng nghe trên tailnet IP cổng `4789`, không chạm vào tiến trình `tailscaled.exe`).
- **Các dự án con trong `projects/`:** `XCity` (game Unity/C#), `ADMIN`, v.v.

## 3. Quy tắc Vận hành Bắt buộc
1. **Ngôn ngữ & Phong cách:** Trả lời người dùng bằng **tiếng Việt**, ngắn gọn, đúng trọng tâm, theo phong cách **Ponytail (full)** — thay đổi nhỏ nhất giải quyết triệt để vấn đề, không over-engineer.
2. **AN TOÀN KHI RESTART DAEMON:** Trước khi dừng/khởi động lại `AgentHubDaemon`, **BẮT BUỘC** kiểm tra SQLite xem có task đang hoạt động hay không:
   ```powershell
   @'
   const { DatabaseSync } = require('node:sqlite');
   const db = new DatabaseSync('C:/Users/Administrator/AppData/Local/AgentHub/agenthub.sqlite', { readOnly: true });
   const rows = db.prepare("SELECT id, status, updated_at FROM tasks WHERE status IN ('running','queued','fixing','reviewing')").all();
   console.log('ACTIVE_TASKS=' + rows.length);
   db.close();
   '@ | node
   ```
   - Nếu `ACTIVE_TASKS > 0`: **KHÔNG** restart daemon; báo người dùng chờ hoặc hỏi ý kiến trước.
   - Nếu `ACTIVE_TASKS = 0`: Chỉ kill đúng PID `node.exe` đang listen ở `127.0.0.1:4789` (KHÔNG kill `tailscaled.exe`), rồi chạy `schtasks /Run /TN "AgentHubDaemon"`, sau đó kiểm tra `http://127.0.0.1:4789/api/health`.
3. **Bảo mật:** Tuyệt đối không hiển thị hoặc commit token (`local.token`, OAuth credentials, pairing secret).

## 4. Lệnh Build & Kiểm thử Chuẩn
```powershell
$env:PATH = "C:\Users\Administrator\nodejs;C:\Program Files\Git\cmd;$env:PATH"
Set-Location "C:\Users\Administrator\AgentHub"

# Build (chạy shared trước nếu sửa types trong packages/shared)
npm.cmd run build --workspace=@agenthub/shared
npm.cmd run build --workspace=@agenthub/daemon
npm.cmd run build --workspace=@agenthub/web-ui

# Chạy bộ test chính
npx.cmd --workspace=@agenthub/daemon vitest run
```

## 5. Các Tính năng & Lưu ý Kỹ thuật Quan trọng (Đã Hoàn thiện)
- **Lead Auto-Wakeup (`fb597e9`):**
  - `packages/daemon/src/orchestrator/lead-orchestrator.ts` + `mcp-server.ts` (`dispatch_task` gắn `notifyLeadOnComplete: true`).
  - Theo dõi `leadTrackedTaskIds` + `pendingLeadReports`; chỉ đánh thức Lead **1 lần** sau khi toàn bộ batch Executor song song hoàn tất (và lượt Lead hiện tại đã xong), tối đa 4 lượt auto-wakeup liên tiếp, hủy khi nhấn Kill Switch.
- **Steer vs Queue Follow-up (`4b02754`):**
  - `POST /api/chat` nhận `mode: 'steer' | 'queue'` (`packages/daemon/src/server/app.ts`, `lead-orchestrator.ts`).
  - Chế độ **Chuyển hướng (`steer`)** chỉ ngắt task `lead_chat_*` đang chạy (giữ nguyên phiên Lead & không kill các Executor đang chạy ngầm), thêm chỉ thị chuyển hướng vào prompt mới.
  - UI trong `packages/web-ui/src/components/CenterChat.tsx`: lưu chế độ vào `localStorage` (`agenthub:followup-mode`), dùng `inFlightCountRef` tránh race condition khi request cũ bị hủy, hỗ trợ nút `⚡` đẩy tin từ hàng đợi sang chuyển hướng ngay.
  - Các lệnh đọc nhanh (`/help`, `/quota`, `/status`, `/pc`, `/diff`, `/skills`) không ngắt lượt Lead.
- **Critic Strict Schema & AGY Headless (`e8d9a7b`, `1301e85`):**
  - `packages/daemon/src/orchestrator/lead-critic-cli.ts`: `CRITIC_JSON_SCHEMA` tuân thủ OpenAI strict (`required` đủ mọi key kể cả nullable `file`/`line`, không dùng `minLength`/`minimum`), capture lỗi `stderr` & `turn.failed` thay vì báo `Unexpected end of JSON input`.
  - `packages/daemon/src/agents/adapters.ts`: Tự động thêm `--dangerously-skip-permissions` cho `agy` headless.
- **Claude Quota Auto-Refresh (`3cd4f28`):**
  - `packages/daemon/src/quota/quota-engine.ts`: `probeClaudeOAuthUsage` tự gọi `claude doctor` (0 token, throttle 60s) để làm mới OAuth token trong `C:\Users\Administrator\.claude\.credentials.json` khi hết hạn hoặc gặp `401`, và poll live Claude trong `refreshAllCodex()`.
- **UI & iPhone PWA (`665b733`, `f8119be`, `2dec8db`):**
  - Phản hồi Executor lồng thành nhánh thu gọn bên dưới tin Lead cha.
  - Header Task Switcher + Inspector gộp gọn 1 dòng (`68px`).
  - iOS standalone PWA dùng `visualViewport` / `--app-h` để tránh lẹm thanh trạng thái và khoảng trống dưới.

## 6. Trạng thái Bàn giao (2026-12-18)
- **Commit mới nhất trước tệp này:** `4b02754` trên `origin/main`.
- **Test:** Bộ `orchestrator-mcp.test.ts` (9/9) và `quota` (10/10) pass; `@agenthub/daemon` và `@agenthub/web-ui` build sạch 0 lỗi.
- **Daemon:** Đang chạy ổn định bản build mới nhất với quyền Admin (`AgentHubDaemon`), `0` tác vụ treo.
- **Không có lỗi tồn đọng.**
