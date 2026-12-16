# Hướng dẫn Windows, Đường dẫn dài & Chẩn đoán Hệ thống

## 1. Bật Windows Long Paths (> 260 ký tự)
AgentHub đã đặt worktree ra đường dẫn ngắn (`%LOCALAPPDATA%\AgentHub\wt\...`), tuy nhiên các repo JS/TS lồng nhiều `node_modules` vẫn có thể vượt 260 ký tự trên Windows. Khuyến nghị bật **LongPathsEnabled**:

### Cách 1: PowerShell (Run as Administrator)
```powershell
New-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" `
  -Name "LongPathsEnabled" -Value 1 -PropertyType DWORD -Force
```
Và bật hỗ trợ trong Git:
```powershell
git config --global core.longpaths true
```
Khởi động lại máy (hoặc đăng xuất/đăng nhập lại) để áp dụng.

### Cách 2: Group Policy (`gpedit.msc`)
Mở `Computer Configuration -> Administrative Templates -> System -> Filesystem -> Enable Win32 long paths` → chọn **Enabled**.

## 2. Hỗ trợ Đường dẫn có Dấu cách & Tiếng Việt có dấu
- Mọi lời gọi CLI đều truyền đường dẫn qua `node:path` và không dùng `shell: true` với chuỗi chứa prompt.
- Bộ kiểm thử CI trên `windows-latest` kiểm tra tự động với thư mục repo chứa dấu cách và ký tự tiếng Việt có dấu (VD: `Dự án Tiếng Việt có dấu cách`).

## 3. Quan sát, Log có cấu trúc & Chẩn đoán
- **Structured Logging (`pino`)**: ghi log JSON vào `%LOCALAPPDATA%\AgentHub\logs\daemon-structured.log` (Linux/macOS: `~/.local/share/agenthub/logs/daemon-structured.log`), tự xoay vòng khi đạt 5 MB (`daemon-structured.log.1`).
- **Tự động ẩn bí mật (Redaction)**: mọi trường `authorization`, `token`, `refreshToken`, `localAdminToken`, `agentToken`, `shellToken`, `pin`, `shellPin`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AGENTHUB_AGENT_TOKEN` đều được thay bằng `[REDACTED]`.
- **Trang Chẩn đoán (`GET /api/diagnostics` & mục Cài đặt → Chẩn đoán Hệ thống)**: hiển thị PID daemon, cổng đang nghe, phiên bản Node, phiên bản từng CLI (`codex`, `claude`, `agy`), thư mục dữ liệu, thư mục worktree, trạng thái endpoint MCP và số kết nối WebSocket.
- **Nhật ký Bảo mật (`GET /api/audit-log` & mục Cài đặt → Audit Log)**: lưu mọi hành động quan trọng (duyệt/từ chối Approval, Kill Task, Kill Switch, cập nhật Settings, ghép/thu hồi thiết bị, áp dụng worktree) kèm người thực hiện (`actor`), quyền (`scope`), `deviceId` và thời gian.
