# AgentHub

**AgentHub** là trung tâm điều phối đa tài khoản AI CLI Agent (**Codex Pool 5 tài khoản**, **AGY**, **Claude Code**) tích hợp **Lead Agent** (Tư vấn + Điều phối qua Local MCP Server & `agenthub-ctl`), **Quota Engine 3 tầng thời gian thực**, cô lập **Git Worktree**, **Desktop App Windows (Tauri v2)** và **điều khiển từ xa qua iPhone PWA**.

---

## Tính năng cốt lõi

1. **Đa tài khoản CLI Agent & Codex Pool thông minh**:
   - Hỗ trợ sẵn **5 tài khoản Codex cô lập** (`codex-1`..`codex-5`) qua biến môi trường `CODEX_HOME` riêng biệt (`%LOCALAPPDATA%\AgentHub\profiles\codex-N` trên Windows, `~/.local/share/agenthub/profiles/codex-N` trên Linux/macOS).
   - Chọn tài khoản thông minh theo điểm (`% còn lại × hệ số độ khẩn − số task đang chạy`), hỗ trợ giữ 1 tài khoản dự phòng (`reserveBackupAccount`), tự động chuyển sang **Cooldown** đến đúng `resetsAt` khi đạt ngưỡng hoặc gặp `429`.
   - Hỗ trợ sẵn **AGY (`agy`)**, **Claude (`claude`)**, cùng khả năng thêm/sửa/tắt hồ sơ với allowlist `cliCommand` (`codex`, `claude`, `agy`).

2. **Lead Agent (Tư vấn + Điều phối) qua Local MCP Server + CLI Fallback**:
   - Chọn bất kỳ agent nào làm **Lead Agent**, **Executor** (hoặc `codex-pool`), và **Critic**.
   - Cung cấp 8 công cụ chuẩn MCP (`@modelcontextprotocol/sdk` Streamable HTTP tại `/mcp`) và CLI fallback `agenthub-ctl` (kèm cầu nối `agenthub-ctl mcp-stdio`):
     - `list_agents_and_quota`, `dispatch_task`, `get_task_status`, `read_task_diff`, `send_followup`, `ask_critic`, `request_approval`, `apply_task_result`.
   - **3 Chế độ Tự chủ (Autonomy Modes)**:
     - **Chỉ Tư vấn (`advisory`)**: Chỉ đọc, chặn hoàn toàn `dispatch_task`.
     - **Hỏi trước khi giao (`supervised` — mặc định)**: `dispatch_task` tạo thẻ `ApprovalRequest` đầy đủ thông tin (prompt, repoPath, agent, chế độ, ước lượng quota, diff `--stat`) chờ người dùng bấm Duyệt.
     - **Tự lái có rào chắn (`autonomous`)**: Tự giao Executor → Critic thật → vòng lặp sửa tối đa `maxHandoffLoops` (mặc định `3`, bị kẹp cứng `1..5`), kèm **Kill Switch 2 bước/giữ 1s** và trần quota (`quotaCeilingPct`).
   - **Git Worktree ngoài Repo & Luồng Áp dụng an toàn**: Mỗi task chạy trong worktree cô lập tại `%LOCALAPPDATA%\AgentHub\wt\<repoHash8>\<shortTaskId>`, hỗ trợ repo bẩn (`head` / `snapshot`), dọn rác tự động và áp dụng kết quả (`merge --no-ff` / `cherry-pick` / `push-pr`) qua duyệt. Xem [docs/worktree-and-apply.md](./docs/worktree-and-apply.md).

3. **Quota Engine 3 tầng (3-Layer Hybrid)**:
   - **Tầng 1 (Pre-check)**: Probe `codex usage` / `agy status` / Claude `/usage` với cache TTL ngắn (mặc định 45 giây).
   - **Tầng 2 (Real-time Watcher)**: Theo dõi `$CODEX_HOME/sessions/**/*.jsonl`, log `~/.claude/` và stream stdout JSON (`input_tokens`, `cache_read_input_tokens`, `output_tokens`, `total_cost_usd`), đẩy cập nhật tức thời qua WebSocket.
   - **Tầng 3 (Post-check & Delta)**: Probe lại ngay sau khi task kết thúc/dừng, tính chính xác `after - before` delta và lưu lịch sử vào SQLite.

4. **Windows Desktop App (Tauri v2) + iPhone PWA & Kiến trúc Bảo mật P0**:
   - **Mặc định chỉ lắng nghe loopback (`127.0.0.1`)**: Chỉ bind ra địa chỉ khác (như `0.0.0.0`) khi bật rõ `settings.enableRemoteBind = true` và `settings.bindHost`.
   - **Loại bỏ hoàn toàn cơ chế tin cậy loopback**: Mọi request tới `/api/*` và `/mcp` (kể cả từ `127.0.0.1`) đều bắt buộc gửi `Authorization: Bearer <token>`.
   - **Local Admin Token (32-byte ngẫu nhiên)**:
     - Khi daemon khởi động sẽ sinh mới token 32-byte hex và ghi vào:
       - **Windows**: `%LOCALAPPDATA%\AgentHub\local.token` (tự chạy `icacls` giới hạn quyền truy cập cho user hiện tại).
       - **Linux / macOS**: `~/.agenthub/local.token` (quyền thư mục `0700`, file `0600`).
       - Hỗ trợ ghi đè đường dẫn qua biến môi trường `AGENTHUB_LOCAL_TOKEN_PATH`.
     - **Tauri Desktop** tự động đọc `local.token` thông qua lệnh `get_local_admin_token` ở phía Rust và đính kèm vào các request quản trị.
     - **CLI `agenthub-ctl`** tự đọc `AGENTHUB_AGENT_TOKEN` (khi chạy bên trong tiến trình agent), hoặc `AGENTHUB_LOCAL_TOKEN`, hoặc file `local.token` mặc định.
   - **Phân quyền theo Scope tập trung (Default-Deny)**:
     - `admin` (`local.token`): Toàn quyền quản trị (`profiles`, `settings`, `pairing`, `shell-pin`, `devices`, `test-probe`, phê duyệt, Kill Switch).
     - `remote` (iPhone JWT 24h + Refresh Token): Đọc trạng thái, chat, xem log/diff, duyệt/từ chối Approval, Kill Switch, mở khóa Shell PIN; bị chặn `403` với mọi route quản trị.
     - `agent` (`AGENTHUB_AGENT_TOKEN`): Chỉ được gọi MCP và các endpoint `dispatch`/`status`/`diff`/`critic`/`quota`; bị cấm tuyệt đối (`403`) tự phê duyệt (`POST /api/approvals/:id/resolve`) hoặc sửa cấu hình.
   - **Chống CORS độc hại, DNS Rebinding & WebSocket Hijacking**:
     - Kiểm tra chặt chẽ `Host` header và `Origin` allowlist (`tauri.localhost`, `127.0.0.1:<port>`, `localhost:<port>`, `remotePublicUrl`).
     - WebSocket `/ws` yêu cầu single-use ticket 30 giây từ `POST /api/ws-ticket` (truyền qua `Sec-WebSocket-Protocol`), loại bỏ hoàn toàn `?token=` trên URL.

---

## Cài đặt & Khởi chạy nhanh (Windows)

### Yêu cầu
- Node.js `>= 22.13` (dùng built-in `node:sqlite` với WAL mode)
- Git
- Rust stable (nếu build ứng dụng Desktop Tauri v2 từ mã nguồn)

### 1. Cài đặt & Build
```bash
git clone https://github.com/nikvn2105/AgentHub.git
cd AgentHub
npm install
npm run build
```

### 2. Chạy Daemon + Web UI
```bash
npm start
```
Daemon mặc định lắng nghe trên `http://127.0.0.1:4789` và ghi Local Admin Token vào `%LOCALAPPDATA%\AgentHub\local.token` (Windows) hoặc `~/.agenthub/local.token` (Linux/macOS).
- **Desktop App (Tauri)**: Tự động đọc `local.token` qua Tauri command `get_local_admin_token`.
- **Trình duyệt cục bộ / iPhone**: Bắt buộc ghép nối bằng mã QR (hoặc dùng token hợp lệ).
- **Endpoint MCP cục bộ**: `http://127.0.0.1:4789/mcp` (yêu cầu `Authorization: Bearer <token>`).
- **CLI fallback**: `node packages/daemon/dist/cli/agenthub-ctl.js list_agents_and_quota` (tự đọc `local.token`).
- **Lưu ý quan trọng**: Trước khi giao task, hãy cấu hình danh sách thư mục dự án được phép trong `settings.allowedWorkspaceRoots`.

### 3. Build Desktop App Windows (`.msi` / `.exe`)
```bash
cd packages/desktop
npm install
npx tauri build
```
Hoặc tải trực tiếp bộ cài `.msi` / `.exe` từ mục **GitHub Actions Artifacts** của workflow `AgentHub CI`.

### 4. Ghép nối iPhone (PWA)
Xem hướng dẫn chi tiết tại [docs/REMOTE_IPHONE.md](./docs/REMOTE_IPHONE.md).

---

## Kiểm thử tự động
```bash
npm run typecheck
npm run build
npm test
```

## Tài liệu chi tiết
- [Kiến trúc hệ thống (docs/ARCHITECTURE.md)](./docs/ARCHITECTURE.md)
- [Git Worktree ngoài repo & Luồng áp dụng kết quả (docs/worktree-and-apply.md)](./docs/worktree-and-apply.md)
- [Hướng dẫn gắn MCP vào Claude Code & Codex (docs/mcp.md)](./docs/mcp.md)
- [Hướng dẫn điều khiển từ xa trên iPhone & Web Push (docs/REMOTE_IPHONE.md)](./docs/REMOTE_IPHONE.md)
- [Windows Long Paths, Structured Logs & Chẩn đoán (docs/windows-and-diagnostics.md)](./docs/windows-and-diagnostics.md)