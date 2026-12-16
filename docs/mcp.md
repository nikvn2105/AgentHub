# Hướng dẫn gắn AgentHub MCP Server & bật Lead Agent thật

AgentHub Daemon cung cấp MCP Server chuẩn **Streamable HTTP** (dùng `@modelcontextprotocol/sdk`) tại:

```text
http://127.0.0.1:4789/mcp
```

Endpoint hỗ trợ đầy đủ `POST` (JSON-RPC, `initialize`, `notifications/initialized` → `202`, `ping`, `tools/list`, `tools/call`), `GET` (SSE khi có `Mcp-Session-Id`), và `DELETE` (đóng phiên). Mọi request đều yêu cầu Bearer token (`AGENTHUB_AGENT_TOKEN` hoặc `local.token`) và kiểm tra `Host` / `Origin` allowlist.

## 1. Danh sách 7 công cụ MCP

1. `list_agents_and_quota` — xem trạng thái profile, Codex Pool, cooldown và quota.
2. `dispatch_task` — giao task code vào git worktree riêng (tuân thủ `autonomyMode`, `allowedWorkspaceRoots`, quota và semaphore).
3. `get_task_status` — xem trạng thái, review Critic và quota delta của task.
4. `read_task_diff` — đọc git diff trong worktree của task.
5. `send_followup` — gửi chỉ thị bổ sung vào stdin của task đang chạy (chế độ `advisory` tạo approval thay vì gửi thẳng).
6. `ask_critic` — gọi Critic đánh giá diff & đuôi log lỗi.
7. `request_approval` — tạo thẻ phê duyệt gửi lên Desktop & iPhone PWA.

> **Bảo mật:** Token scope `agent` chỉ được gọi các công cụ điều phối; không thể đổi `settings`, `profiles`, hay tự duyệt `approvals`.

## 2. Gắn vào Claude Code

### Cách A: Qua lệnh CLI
```bash
claude mcp add --transport http agenthub http://127.0.0.1:4789/mcp
```

### Cách B: Qua file cấu hình `.mcp.json` hoặc `--mcp-config` (truyền token qua biến môi trường, không lưu cứng token vào repo)
```json
{
  "mcpServers": {
    "agenthub": {
      "type": "http",
      "url": "http://127.0.0.1:4789/mcp",
      "headers": {
        "Authorization": "Bearer ${AGENTHUB_AGENT_TOKEN}"
      }
    }
  }
}
```

Khởi chạy Claude Code với biến môi trường `AGENTHUB_AGENT_TOKEN` đã thiết lập:
```bash
claude -p "Kiểm tra quota các tài khoản Codex" --mcp-config mcp-agenthub.json --strict-mcp-config
```

## 3. Gắn vào Codex CLI

Theo `codex mcp add --help` của OpenAI Codex CLI, đăng ký Streamable HTTP MCP kèm biến môi trường token:

```bash
codex mcp add agenthub --url http://127.0.0.1:4789/mcp --bearer-token-env-var AGENTHUB_AGENT_TOKEN
```

Hoặc cấu hình trực tiếp trong `$CODEX_HOME/config.toml`:
```toml
[mcp_servers.agenthub]
url = "http://127.0.0.1:4789/mcp"
bearer_token_env_var = "AGENTHUB_AGENT_TOKEN"
```

## 4. Cầu nối MCP stdio (`agenthub-ctl mcp-stdio`)

Với các client chỉ hỗ trợ MCP qua `stdio`, dùng cầu nối có sẵn trong `agenthub-ctl` (tự đọc token từ `AGENTHUB_AGENT_TOKEN` hoặc file `local.token`, timeout 30s):

```bash
agenthub-ctl mcp-stdio
```

*(Lưu ý: khả năng gắn MCP stdio của `agy` chưa được xác minh trên bản CLI hiện tại.)*

## 5. Bật và sử dụng Lead Agent thật

1. Trong **Cài đặt**, thêm ít nhất một thư mục dự án vào **`allowedWorkspaceRoots`** (bắt buộc để ngăn `repoPath` ngoài phạm vi).
2. Chọn **`leadAgentId`** là `claude` (mặc định) hoặc một profile `codex` đã đăng nhập.
3. Chọn chế độ tự chủ **`autonomyMode`**:
   - `advisory`: Lead tư vấn, mọi `dispatch_task` / `send_followup` đều tạo thẻ **cần duyệt** thay vì chạy.
   - `supervised`: mọi `dispatch_task` tạo `ApprovalRequest` chờ bạn bấm Duyệt trên Desktop / iPhone.
   - `autonomous`: tự chạy vòng `Executor → Critic → Fix` (tối đa `maxHandoffLoops <= 5`, kiểm quota trước mỗi vòng, dừng nếu cùng lỗi lặp 2 lần liên tiếp, giới hạn song song qua semaphore).
4. Nhắn tin trực tiếp trong khung Chat — daemon sẽ tự gắn MCP tạm thời cho Lead CLI, truyền `AGENTHUB_AGENT_TOKEN` qua biến môi trường và tự động `--resume` (Claude) hoặc `exec resume` (Codex) theo `session_id` lưu trong SQLite. Bạn vẫn có thể gõ `/dispatch <yêu cầu>` như lối tắt thủ công.
