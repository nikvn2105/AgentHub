# Kiến trúc hệ thống AgentHub

Xem [hướng dẫn trợ lý ZiK](VOICE_ASSISTANT.md) để dùng chat rảnh tay hoặc gọi ZiK qua Siri.

## 1. Cấu trúc Monorepo

```text
AgentHub/
├── packages/
│   ├── shared/          # Kiểu dữ liệu dùng chung, cấu hình mặc định, chuẩn hóa CODEX_HOME đa nền tảng
│   ├── daemon/          # Backend Node.js/TypeScript: SQLite, Codex Pool, Quota Engine 3 tầng, Worktree, MCP Server, Remote Auth, REST + WebSocket
│   ├── web-ui/          # Frontend React 18 + Vite + Tailwind CSS + PWA (Desktop 3 cột & Mobile iPhone)
│   └── desktop/         # Vỏ Desktop Windows Tauri v2 (Rust): System Tray, OS Notification, quản lý tiến trình Daemon
├── docs/
│   ├── ARCHITECTURE.md
│   └── REMOTE_IPHONE.md
└── .github/workflows/ci.yml
```

---

## 2. Cơ chế cô lập đa tài khoản & Codex Pool

- Mỗi hồ sơ Codex (`codex-1`..`codex-5`) có một thư mục `CODEX_HOME` riêng:
  - Windows: `%LOCALAPPDATA%\AgentHub\profiles\codex-N`
  - Linux / macOS: `~/.local/share/agenthub/profiles/codex-N`
- Khi chạy probe (`codex usage`) hoặc chạy tác vụ (`codex exec`), `adapters.ts` tiêm `CODEX_HOME` vào biến môi trường con, đảm bảo phiên đăng nhập, lịch sử session và quota của 5 tài khoản không bao giờ ghi đè lẫn nhau.
- `CodexPoolManager` quản lý 3 chiến lược:
  1. `highest_remaining` tính điểm từ cửa sổ còn ít quota nhất, độ khẩn cấp, số tác vụ đang chạy và điểm cộng khi cửa sổ giới hạn sắp reset.
  2. `soonest_reset`: Ưu tiên tài khoản sắp đến giờ reset nhất để tận dụng tối đa hạn mức.
  3. `round_robin`: Xoay vòng tuần tự qua các tài khoản đang khỏe.
- Khi quota 5h hoặc tuần đạt `quotaThresholdPct` (mặc định `95%`), tài khoản vào `Cooldown` đến giờ reset. Nếu bật `autoCooldownOn429`, HTTP `429` cũng đưa tài khoản vào `Cooldown`. Khi chuyển tài khoản sau `429`, tác vụ tiếp tục ở cùng vòng bàn giao.
- Nếu pool hết quota khi giao việc hoặc sau HTTP `429`, tác vụ chờ trong hàng đợi và thử chạy lại sau giờ reset sớm nhất một phút, miễn là giờ reset cách hiện tại tối đa 24 giờ. Dừng tác vụ hoặc bật Kill Switch sẽ hủy lượt chạy đã hẹn.
- Lịch chờ quota nằm trong bộ nhớ daemon. Khi tắt daemon theo quy trình thông thường, Kill Switch hủy tác vụ đang chờ. Khi khởi động lại sau gián đoạn, daemon đánh dấu các tác vụ còn chờ là thất bại và ghi lý do vào chat và nhật ký tác vụ.

---

## 3. Quota Engine 3 tầng (3-Layer Hybrid)

1. **Tầng 1 — Pre-check (Cache TTL ngắn)**:
   - Trước khi điều phối task, `HybridQuotaEngine.preCheck()` chạy lệnh probe tương ứng (`codex usage`, `agy status`, `claude /usage`) và phân tích định dạng text/ANSI/JSON.
   - Kết quả được lưu cache theo `quotaCacheTtlSec` (mặc định `45s`) để tránh gọi probe thừa.
2. **Tầng 2 — Real-time Watcher**:
   - `QuotaRealtimeWatcher` theo dõi byte-offset tăng dần của `$CODEX_HOME/sessions/**/*.jsonl` và `~/.claude/*.jsonl`.
   - Đồng thời phân tích trực tiếp từng dòng stdout JSON của tiến trình đang chạy (`input_tokens`, `cache_read_input_tokens`, `output_tokens`, `total_cost_usd`, thông báo `429`) và đẩy sự kiện `quota_updated` qua WebSocket.
3. **Tầng 3 — Post-check & Delta**:
   - Ngay khi task hoàn tất, lỗi hoặc bị ngắt bởi Kill Switch, `postCheckAndComputeDelta()` chạy probe mới (bỏ qua cache), hợp nhất số token live, tính chính xác `after - before` (`QuotaDelta`) và lưu vào bảng `quota_deltas` trong SQLite.

---

## 4. Lead Agent MCP Orchestrator & 3 Chế độ Tự chủ

- `LocalMcpServer` phục vụ giao thức JSON-RPC 2.0 tại `POST /mcp` với 7 công cụ:
  `list_agents_and_quota`, `dispatch_task`, `get_task_status`, `read_task_diff`, `send_followup`, `ask_critic`, `request_approval`.
- Công cụ dòng lệnh `agenthub-ctl` đóng vai trò CLI fallback gọi thẳng vào `/mcp` cho các agent không hỗ trợ MCP gốc.
- **Rào chắn theo Autonomy Mode**:
  - `advisory`: Chặn cứng `dispatch_task`.
  - `supervised`: Tạo task ở trạng thái `pending_approval` + thẻ `ApprovalRequest` và chỉ chạy khi người dùng duyệt.
  - `autonomous`: Kiểm tra trần `quotaCeilingPct`, tạo Git Worktree `.agenthub/worktrees/<taskId>`, chạy vòng lặp `Executor → Critic → Fix` không vượt quá `maxHandoffLoops` (mặc định `3`), có thể ngắt tức thời bằng **Kill Switch**.

---

## 5. Bảo mật điều khiển từ xa

- Kết nối từ `127.0.0.1` / `::1` không qua proxy được tin cậy cục bộ cho Desktop App & CLI.
- Mọi kết nối từ xa (qua LAN/WAN/Reverse Proxy) bắt buộc có JWT ký HMAC-SHA256 cấp qua **mã QR dùng 1 lần** (hết hạn sau 5 phút).
- Cơ chế chống dò mã (**Brute-force Rate Limiter**) tạm khóa IP sau nhiều lần thử sai liên tiếp.
- Quyền gửi lệnh trực tiếp vào PTY Terminal (`POST /api/tasks/:id/input`) bị khóa bởi một **Shell PIN độc lập** (băm `scrypt` + salt ngẫu nhiên); máy khách từ xa phải mở khóa PIN để nhận `shellToken` ngắn hạn.
