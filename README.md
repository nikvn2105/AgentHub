# AgentHub

**AgentHub** là trung tâm điều phối đa tài khoản AI CLI Agent (**Codex Pool 5 tài khoản**, **AGY**, **Claude Code**) tích hợp **Lead Agent** (Tư vấn + Điều phối qua Local MCP Server & `agenthub-ctl`), **Quota Engine 3 tầng thời gian thực**, cô lập **Git Worktree**, **Desktop App Windows (Tauri v2)** và **điều khiển từ xa qua iPhone PWA**.

---

## Tính năng cốt lõi

1. **Đa tài khoản CLI Agent & Codex Pool thông minh**:
   - Hỗ trợ sẵn **5 tài khoản Codex cô lập** (`codex-1`..`codex-5`) qua biến môi trường `CODEX_HOME` riêng biệt (`%LOCALAPPDATA%\AgentHub\profiles\codex-N` trên Windows, `~/.local/share/agenthub/profiles/codex-N` trên Linux/macOS).
   - 3 chiến lược chọn tài khoản trong Codex Pool: `highest_remaining` (còn nhiều quota nhất), `soonest_reset` (reset sớm nhất), `round_robin` (xoay vòng).
   - Tự động chuyển sang trạng thái **Cooldown** đến đúng `resetsAt` khi quota đạt ngưỡng (mặc định `90%`) hoặc gặp lỗi `429`, tự động chuyển sang tài khoản dự phòng.
   - Hỗ trợ sẵn **AGY (`agy`)**, **Claude (`claude`)**, cùng khả năng thêm/sửa/tắt hồ sơ và tùy chỉnh lệnh CLI/probe trong Cài đặt.

2. **Lead Agent (Tư vấn + Điều phối) qua Local MCP Server + CLI Fallback**:
   - Chọn bất kỳ agent nào làm **Lead Agent**, **Executor** (hoặc `codex-pool`), và **Critic**.
   - Cung cấp 7 công cụ chuẩn MCP JSON-RPC 2.0 (`POST /mcp`) và CLI fallback `agenthub-ctl`:
     - `list_agents_and_quota`, `dispatch_task`, `get_task_status`, `read_task_diff`, `send_followup`, `ask_critic`, `request_approval`.
   - **3 Chế độ Tự chủ (Autonomy Modes)**:
     - **Chỉ Tư vấn (`advisory`)**: Chỉ đọc, chặn hoàn toàn `dispatch_task`.
     - **Hỏi trước khi giao (`supervised` — mặc định)**: `dispatch_task` tạo thẻ `ApprovalRequest` chờ người dùng bấm Duyệt.
     - **Tự lái có rào chắn (`autonomous`)**: Tự giao Executor → Critic → vòng lặp sửa tối đa `maxHandoffLoops` (mặc định `3`), kèm **Kill Switch** và trần quota (`quotaCeilingPct`).
   - **Git Worktree Isolation**: Mỗi task chạy trong worktree riêng `.agenthub/worktrees/<taskId>`, xem `git diff` trực tiếp và dọn dẹp gọn gàng.

3. **Quota Engine 3 tầng (3-Layer Hybrid)**:
   - **Tầng 1 (Pre-check)**: Probe `codex usage` / `agy status` / Claude `/usage` với cache TTL ngắn (mặc định 45 giây).
   - **Tầng 2 (Real-time Watcher)**: Theo dõi `$CODEX_HOME/sessions/**/*.jsonl`, log `~/.claude/` và stream stdout JSON (`input_tokens`, `cache_read_input_tokens`, `output_tokens`, `total_cost_usd`), đẩy cập nhật tức thời qua WebSocket.
   - **Tầng 3 (Post-check & Delta)**: Probe lại ngay sau khi task kết thúc/dừng, tính chính xác `after - before` delta và lưu lịch sử vào SQLite.

4. **Windows Desktop App (Tauri v2) + iPhone PWA bảo mật**:
   - Vỏ Tauri v2 gọn nhẹ với **System Tray**, **OS Notifications**, và quản lý vòng đời Daemon tự động.
   - Giao diện tối 3 cột trên máy tính và **PWA tối ưu cảm ứng cho iPhone** (thanh điều hướng dưới: `Chat`, `Tasks`, `Quota`, `Duyệt`).
   - Bảo mật từ xa nhiều lớp: **QR Pairing 1 lần** → **JWT có chữ ký**, chống brute-force rate limit, thu hồi thiết bị tức thời, và **Shell PIN riêng biệt** khóa quyền nhập lệnh trực tiếp vào PTY Terminal.

---

## Cài đặt & Khởi chạy nhanh (Windows)

### Yêu cầu
- Node.js `>= 18` (khuyến nghị Node 20 LTS)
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
Mở trình duyệt tại `http://localhost:4789`.
- Endpoint MCP cục bộ: `http://127.0.0.1:4789/mcp`
- CLI fallback: `node packages/daemon/dist/cli/agenthub-ctl.js list_agents_and_quota`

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
- [Hướng dẫn điều khiển từ xa trên iPhone (docs/REMOTE_IPHONE.md)](./docs/REMOTE_IPHONE.md)