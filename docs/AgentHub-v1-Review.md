# Review AgentHub v1 (Windows — Tauri v2)

Ngày: 2026-12-13 · Phạm vi: toàn bộ `src-tauri/src/*.rs`, `mcp-bridge/index.mjs`, `tauri.conf.json`, lướt frontend.

**Đã chạy:**
- `cargo check --target x86_64-pc-windows-msvc` → **qua** (biên dịch đúng kiểu, chưa link).
- `tsc --noEmit` → **qua**.

**Chưa kiểm tra:** chưa link/chạy app trên Windows thật. Các kết luận về `cmd.exe` dựa trên hành vi đã biết, chưa chạy thử. Các cờ CLI chưa đối chiếu với tài liệu mới nhất. Chưa đọc kỹ từng component React.

---

## 1. Blocker (sửa trước `npm run tauri:dev`)

### 1.1 Prompt nhiều dòng bị cắt qua `cmd /C` — `runner.rs::build_cli_command`
`cmd.exe` chỉ xử lý đến dấu xuống dòng đầu tiên trong chuỗi `/C`. Hậu quả:
- Worker chỉ nhận `"Shared War Room Context:"`, mất toàn bộ task.
- Claude: `--append-system-prompt` chứa `\n` → các đối số sau (`--resume`) bị rơi → mỗi tin nhắn là phiên mới.

**Sửa:** không dùng `cmd /C`. Tìm đường dẫn shim thật rồi đưa prompt qua stdin.

```rust
// Tìm codex.cmd / claude.cmd / agy.exe trên PATH (tương đương `where`)
fn resolve_cli(cli: &str) -> PathBuf {
    let p = Path::new(cli);
    if p.is_absolute() { return p.to_path_buf(); }
    let exts = ["", ".exe", ".cmd", ".bat"];
    for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        for e in exts {
            let c = dir.join(format!("{cli}{e}"));
            if c.is_file() { return c; }
        }
    }
    p.to_path_buf()
}

let mut cmd = Command::new(resolve_cli(cli));
cmd.args(args).stdin(Stdio::piped());
#[cfg(windows)] cmd.creation_flags(CREATE_NO_WINDOW);
let mut child = cmd.spawn()?;
child.stdin.take().unwrap().write_all(prompt.as_bytes()).await?; // rồi drop để đóng stdin
```
- Codex: `codex exec [cờ] -` (dấu `-` = đọc prompt từ stdin).
- Claude: `claude -p --output-format json ...` (không truyền prompt dạng đối số, ghi vào stdin).
- System prompt dài: ghi ra tệp tạm. Nếu bản `claude` đang dùng có `--append-system-prompt-file` thì dùng cờ này, không thì giữ chuỗi nhưng bỏ hết `\n`.
- Lưu ý: Rust ≥ 1.77 tự thoát đối số cho `.cmd`/`.bat` và **từ chối** đối số có ký tự không thoát được, nên đưa nội dung tự do qua stdin là đường an toàn duy nhất.

### 1.2 Claude không gọi được tool MCP ở chế độ `-p` — `runner.rs::send_direct_chat`
Ở chế độ print, tool MCP chưa được phép sẽ bị từ chối. Thêm:
```rust
args.push("--allowedTools".into());
args.push("mcp__agenthub".into());
```

### 1.3 Bản đóng gói không tìm thấy `index.mjs` — `tauri.conf.json` + `lib.rs`
Tauri v2 ánh xạ `../mcp-bridge/index.mjs` thành `resource_dir/_up_/mcp-bridge/index.mjs`. `resolve_mcp_bridge_path` không tìm ở đó, nên rơi về đường dẫn tương đối và sai.
```json
"resources": { "../mcp-bridge/index.mjs": "mcp-bridge/index.mjs" }
```
Giữ nhánh `res_dir.join("mcp-bridge/index.mjs")` hiện có. Nên ghi log và báo lỗi lên UI khi không tìm thấy, đừng âm thầm trả về đường dẫn tương đối. Cũng nên kiểm tra `node` có trên PATH lúc khởi động.

### 1.4 Nút Dừng không giết tiến trình con — `runner.rs` (nhánh `cancel_rx`)
`child.kill()` chỉ giết `cmd.exe`; `node`/`codex` vẫn chạy và vẫn tốn hạn mức.
```rust
#[cfg(windows)]
if let Some(pid) = child.id() {
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW).status();
}
let _ = child.kill().await;
```
(`std::os::windows::process::CommandExt` cần được import cho `std::process::Command`.) Bền hơn thì dùng Job Object với `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.

### 1.5 `--full-auto` — `runner.rs::build_worker_args`
Theo ghi chú của chủ dự án, bản Codex hiện tại đã bỏ cờ này. Đổi sang:
```rust
args.extend(["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"].map(String::from));
```
(AgentHub tự commit khi merge nên sandbox khóa `.git` không gây trở ngại.)

---

## 2. Bảo mật & an toàn dữ liệu

| # | Vấn đề | Vị trí | Đề xuất |
|---|---|---|---|
| 2.1 | **Chèn lệnh qua `cmd /C`**: Rust thoát `"` thành `\"`, cmd không hiểu → `"` + `& lệnh` chạy được lệnh tùy ý; `%VAR%` luôn bị bung. Prompt do Claude sinh, có thể bị nội dung repo dắt mũi. | `build_cli_command` | Sửa theo 1.1 (stdin, không dùng cmd). |
| 2.2 | Không tạo được worktree thì **âm thầm chạy task ghi ở repo chính**; chưa chọn repo thì `cwd` = thư mục chạy app. | `dispatch_worker_task` | Task ghi: `workspace_path` rỗng hoặc `prepare_worktree` trả `None` → trả `Err`, không chạy. |
| 2.3 | `.agenthub-worktrees/` nằm trong repo → hiện là untracked, dễ bị `git add -A` gom vào; task Failed/Cancelled không bao giờ được dọn. | `prepare_worktree` | Đặt worktree ở `%LOCALAPPDATA%\AgentHub\worktrees\<repo-hash>\`; nút "Bỏ task" chạy `git worktree remove --force` + `git branch -D`; `git worktree prune` khi khởi động. |
| 2.4 | `state.json` ghi không nguyên tử; đọc lỗi thì `unwrap_or_else(default_state)` **xóa trắng** cấu hình/task. | `state.rs::save`, `load_or_init` | Ghi `state.json.tmp` rồi `rename`; đọc lỗi thì đổi tên thành `state.json.bak-<ts>` trước khi dùng mặc định. |
| 2.5 | Sau khi app sập, agent/task vẫn kẹt ở `Running` → hiển thị sai, `pick_best_codex` bỏ qua slot. | `load_or_init` | Khi nạp: task `Running` → `Failed("app đã thoát")`, agent `Running` → `Idle`, `active_task_id = None`. |
| 2.6 | `set CODEX_HOME=... &&` dính khoảng trắng cuối giá trị. | `open_login_terminal` | `set "CODEX_HOME={dir}" && ...` |
| 2.7 | `claude-mcp-config.json` chứa token phiên, không bao giờ bị xóa. | `write_mcp_config` | Xóa trong `RunEvent::Exit`. Token đổi mỗi phiên nên rủi ro thấp. |
| 2.8 | Parser HTTP đọc một lần, có thể thiếu body nếu TCP chia gói. | `mcp_http.rs` | Đọc vòng lặp đến hết header, rồi đủ `Content-Length` (giới hạn ~1 MB). |

Phần token MCP: chặn header `X-AgentHub-Token` + không trả CORS là đủ cho localhost (trình duyệt không gửi được header tùy biến khi chưa qua preflight).

Mẫu sửa 2.8:
```rust
let mut buf = Vec::with_capacity(8192);
let mut tmp = [0u8; 8192];
let header_end = loop {
    let n = stream.read(&mut tmp).await.ok().filter(|&n| n > 0)?;
    buf.extend_from_slice(&tmp[..n]);
    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
    if buf.len() > 64 * 1024 { return None; }
};
let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
let len: usize = headers.lines()
    .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length")))
    .and_then(|(_, v)| v.trim().parse().ok()).unwrap_or(0).min(1 << 20);
while buf.len() < header_end + len {
    let n = stream.read(&mut tmp).await.ok().filter(|&n| n > 0)?;
    buf.extend_from_slice(&tmp[..n]);
}
let body = String::from_utf8_lossy(&buf[header_end..header_end + len]).to_string();
```

---

## 3. Tương thích CLI

**Claude (`claude`)**
- `-p`, `--output-format json`, `--mcp-config`, `--resume`, `--append-system-prompt` và các trường `result` / `session_id` / `usage.input_tokens` / `usage.output_tokens`: khớp.
- Thiếu `--allowedTools mcp__agenthub` (xem 1.2).
- Nên đọc thêm `is_error` để hiển thị lỗi đúng; với các phiên `--resume`, `usage.cache_read_input_tokens` cũng nên được tính vào.
- Hai tin nhắn gửi liên tiếp khi lần trước chưa xong sẽ chạy song song trên cùng phiên `--resume` → nên khóa nút gửi khi Claude đang `Running`.

**Codex (`codex`)**
- `--full-auto` → `--sandbox workspace-write` (xem 1.5); thêm `--skip-git-repo-check`.
- Đăng nhập: `codex login`, hoặc `codex login --device-auth` khi không mở được trình duyệt.
- **Hạn mức hiện là giả:** token = số ký tự / 4, mức `40 req/5h` là số tự đặt. Số liệu thật nằm ở dòng `rate_limits` (primary 5h / secondary tuần, `used_percent`, `resets_at`) trong `CODEX_HOME/sessions/**/rollout-*.jsonl` mới nhất.

**Agy (`agy`)**
- `agy -p "<việc>"` khớp ghi chú của chủ dự án. **Chưa xác minh** cờ read-only và lệnh `auth login`. Nên để hai giá trị này cấu hình được trong Settings, đừng viết cứng.

**`detect_rate_limit`** (`state.rs`): bắt `"429"` hoặc `"rate limit"` ở **mọi dòng log**, kể cả dòng Codex in ra khi đọc code hoặc dòng nhắc lại prompt → cooldown 15 phút oan. Nên chỉ xét `stderr`, khớp mẫu chặt hơn (`"429 Too Many Requests"`, `"usage limit reached"`, `"You've hit your usage limit"`) và ưu tiên đọc `rate_limits` từ rollout.

---

## 4. Nâng cấp đáng giá cho v1.1

1. **Truyền prompt qua stdin, bỏ `cmd /C`.** Một thay đổi sửa được 1.1, 2.1 và giới hạn 8191 ký tự.
2. **Đọc hạn mức thật từ rollout JSONL** (Codex) và log của Agy. Repo `Usage-Codex` đã có `parseRateLimits` / `parseAgyUsage` để chuyển sang Rust hoặc gọi lại. `pick_best_codex` khi đó chọn theo `% tuần` + `% 5h` thật.
3. **Streaming chat** với `--output-format stream-json --verbose`, đọc từng dòng như worker đang làm.
4. **Giảm tần suất `emit_state`:** hiện mỗi dòng log lại gửi **toàn bộ** snapshot (mọi log task, 250 tin nhắn) sang WebView. Nên gom lại tối đa ~4 lần/giây, hoặc phát event `task-log` riêng chỉ chứa dòng mới.
5. **Vòng đời worktree:** đặt ngoài repo, dọn khi Cancelled/Failed/Merged, prune khi khởi động. Merge xung đột thì `git merge --abort` và báo lên UI, đừng để repo kẹt ở trạng thái MERGING.

---

## Phụ lục — điểm nhỏ
- `pick_best_codex` có race khi hai lệnh dispatch đến cùng lúc (cả hai chọn cùng slot). Nên giữ lock và đánh dấu `Running` ngay trong lúc chọn.
- Nhánh fallback cho phép giao task cho slot đang bận. Khi task đầu xong, `set_agent_status(Idle)` sẽ ghi đè trạng thái của task thứ hai.
- `merge_task_worktree` merge vào **nhánh đang checkout** của repo chính, không kiểm tra repo có sạch không. Nên kiểm tra `git status --porcelain` trước khi merge.
- `bridge` cố định `protocolVersion: "2024-11-05"`. Hiện chạy được, nhưng nên trả lại đúng phiên bản client gửi lên nếu được hỗ trợ.
