# Lệnh giao Codex — AgentHub v1.1 + app iPhone điều khiển từ xa

**Trạng thái:** bản nháp, CHƯA chạy. Chờ anh duyệt từng giai đoạn.

## Cách chạy (theo CLAUDE.md)
- Repo `nikvn2105/agenthub`. Hiện repo chỉ có `README.md` (Initial commit), nên giai đoạn 0 phải đưa code v1 vào trước.
- Mỗi giai đoạn chạy trong một worktree riêng tạo từ `origin/main`, chạy nền và ghi log ra file:
  `CODEX_HOME=~/.codex-N codex exec --dangerously-bypass-approvals-and-sandbox "<prompt>" < /dev/null`
- Nhánh được phép đẩy là `nik/jolly-cerf-55ltp5`. Các giai đoạn phụ thuộc nhau nên chạy **lần lượt** trên nhánh này, cùng một draft PR. Muốn mỗi giai đoạn một PR riêng thì anh cần cho phép tạo thêm nhánh.
- Tài khoản: trước mỗi giai đoạn em đọc `rate_limits` của 4 tài khoản rồi báo anh. Em chỉ tự chọn khi chắc tài khoản còn đủ hạn mức.
- Môi trường Linux không build hay chạy được app Windows và iOS. Vì vậy:
  - Rust: kiểm tra bằng `cargo check --target x86_64-pc-windows-msvc` và `cargo test` (host Linux, chỉ phần logic thuần).
  - Frontend: kiểm tra bằng `tsc`.
  - iOS: kiểm tra bằng CI macOS trên GitHub.

---

## Giai đoạn 0 — Đưa code v1 vào repo
```
Bạn đang ở trong worktree của repo nikvn2105/agenthub, trên nhánh nik/jolly-cerf-55ltp5.
Giải nén /root/.claude/uploads/f345daaa-9348-5bcd-8ea1-cf3b177f8881/9d1530ab-AgentHub-v1-Windows.zip vào một thư mục tạm.
Chép nội dung thư mục AgentHub/ bên trong ra gốc repo. Giữ README.md của zip.
Thêm .gitignore: node_modules/, dist/, src-tauri/target/, src-tauri/gen/.
KHÔNG sửa logic.
Chạy `npm ci || npm install`, `npx tsc --noEmit`, và `cd src-tauri && cargo check --target x86_64-pc-windows-msvc`
(chạy `rustup target add x86_64-pc-windows-msvc` trước nếu cần; tạo dist/index.html giả nếu tauri cần).
Commit "Import AgentHub v1 source", push nhánh nik/jolly-cerf-55ltp5, mở draft PR vào main.
Cuối cùng báo kết quả từng lệnh kiểm tra.
```

## Giai đoạn 1 — Sửa blocker và lỗi an toàn của v1
```
Repo nikvn2105/agenthub (Tauri v2 + Rust + React), nhánh nik/jolly-cerf-55ltp5. Ứng dụng chạy trên Windows.
Sửa đúng các mục dưới đây. Mỗi mục một commit nhỏ. Không thêm tính năng khác.

1. src-tauri/src/runner.rs: bỏ hoàn toàn việc gọi CLI qua `cmd /C`.
   - Viết resolve_cli(cli): dò PATH theo các đuôi "", ".exe", ".cmd", ".bat".
   - Chạy thẳng file tìm được, giữ CREATE_NO_WINDOW.
   - Prompt KHÔNG được truyền qua đối số. Ghi prompt vào stdin (Stdio::piped), ghi xong thì đóng stdin.
     - Codex: `exec <cờ> -`.
     - Claude: `-p` không kèm chuỗi prompt.
     - Agy: giữ `-p`, nhưng prompt chỉ là một dòng ngắn, nội dung đầy đủ gửi qua stdin.
   - System prompt dài của Claude: nếu `claude --help` có `--append-system-prompt-file` thì ghi ra tệp tạm trong data_dir và dùng cờ này; không thì thay mọi "\n" bằng " ".
   - Áp dụng cho dispatch_worker_task, send_direct_chat và run_single_readonly_opinion.
2. send_direct_chat: thêm `--allowedTools mcp__agenthub` cho Claude. Đọc thêm trường `is_error` trong output JSON.
3. tauri.conf.json: đổi resources thành { "../mcp-bridge/index.mjs": "mcp-bridge/index.mjs" }.
   resolve_mcp_bridge_path: không tìm thấy file thì ghi log lỗi, không trả về đường dẫn tương đối im lặng.
4. Nút Dừng: trên Windows, trước child.kill() phải chạy `taskkill /PID <pid> /T /F` (dùng CREATE_NO_WINDOW).
5. Codex: thay `--full-auto` bằng `--sandbox workspace-write --skip-git-repo-check`.
6. dispatch_worker_task: với task ghi (read_only=false), nếu workspace_path rỗng hoặc prepare_worktree thất bại
   thì trả Err và KHÔNG chạy agent.
7. Worktree: đặt ở <data_dir>/worktrees/<8 ký tự đầu sha256 của đường dẫn repo>/<agent>-<short_id>, không đặt trong repo.
   - Thêm lệnh Tauri discard_task: chạy `git worktree remove --force` rồi `git branch -D`.
   - Khi khởi động: chạy `git worktree prune`.
   - merge_task_worktree: kiểm tra `git status --porcelain` của repo chính trước khi merge; merge lỗi thì chạy `git merge --abort` và trả Err.
8. state.rs:
   - save() ghi ra state.json.tmp rồi rename đè lên state.json.
   - Đọc lỗi thì đổi tên file thành state.json.bak-<timestamp> trước khi dùng trạng thái mặc định.
   - Khi nạp: task đang Running → Failed("AgentHub đã thoát giữa chừng"); agent Running → Idle, active_task_id = None.
9. open_login_terminal: dùng `set "CODEX_HOME=<dir>"` (có dấu ngoặc kép).
10. Xóa claude-mcp-config.json khi app thoát (RunEvent::Exit).
11. mcp_http.rs: đọc request theo vòng lặp cho đến hết header, rồi đọc đủ Content-Length.
    Giới hạn header 64 KB, body 1 MB.
12. detect_rate_limit: chỉ xét dòng stderr.
    Mẫu khớp: "429 Too Many Requests", "usage limit", "rate limit reached", "RESOURCE_EXHAUSTED".
    Bỏ việc khớp chuỗi "429" đứng một mình.
13. Giảm tần suất emit_state:
    - Mỗi dòng log phát event riêng "task-log" {taskId, line}.
    - Snapshot đầy đủ gửi tối đa 1 lần mỗi 500 ms.
    - Frontend (src/api.ts + TaskInspector) nghe thêm event "task-log".

Viết cargo test cho: resolve_cli (với PATH giả trong thư mục tạm), detect_rate_limit, parser HTTP (header và body đến thành 2 gói),
và đặt lại trạng thái khi nạp state.json.
Phải qua: `cargo check --target x86_64-pc-windows-msvc`, `cargo test` (host), `npx tsc --noEmit`.
Commit, push, cập nhật mô tả draft PR. Báo những gì chưa kiểm được vì không có Windows.
```

## Giai đoạn 2 — Remote API cho iPhone (phía Windows)
```
Repo nikvn2105/agenthub, nhánh nik/jolly-cerf-55ltp5 (đã có giai đoạn 1).
Thêm "Remote API" để iPhone điều khiển AgentHub qua Tailscale. Yêu cầu:

- Module mới src-tauri/src/remote.rs, dùng axum (cùng runtime tokio). Listener TÁCH RIÊNG khỏi mcp_http.
- Mặc định TẮT. Cấu hình mới trong AppConfig:
  remote_enabled: bool (mặc định false), remote_port: u16 (mặc định 47900).
  Thêm #[serde(default)] để state.json cũ vẫn nạp được.
- Chỉ bind 127.0.0.1:<remote_port>. Truy cập từ xa qua `tailscale serve`. Ghi hướng dẫn vào docs/remote-iphone.md:
  `tailscale serve --bg --https=443 http://127.0.0.1:47900`.
- Xác thực: header `Authorization: Bearer <deviceKey>`.
  - deviceKey là 32 byte ngẫu nhiên, mã base64url.
  - Trên PC chỉ lưu sha256 của khóa trong state: remote_devices: Vec<{id, name, key_sha256, created_at, last_seen}>.
  - So sánh bằng hàm constant-time.
  - Sai khóa → 401. Sai quá 10 lần/phút → khóa 5 phút (đếm theo toàn server).
- Ghép đôi:
  - Lệnh Tauri start_pairing(name) sinh khóa mới, trả về chuỗi JSON {v:1, url, key, name}.
  - Mã QR là chuỗi JSON này. Thêm thư viện `qrcode` (npm) để vẽ QR trong SettingsModal.
  - Khóa chỉ hiện một lần.
  - Thêm lệnh list_remote_devices và revoke_remote_device(id).
- Route: POST /rpc/<lệnh>, body JSON giống đối số của lệnh Tauri tương ứng.
  Phủ đủ các lệnh trong src/api.ts TRỪ pickWorkspaceFolder và launchAgentLogin (cần màn hình PC).
  Gọi lại đúng các hàm trong runner/state mà lệnh Tauri đang gọi. Không lặp lại logic.
- GET /events: Server-Sent Events.
  - Event "snapshot" (gom tối đa 1 lần/giây), "task-log" {taskId, line}, "chat" (tin nhắn mới).
  - Gửi keep-alive mỗi 15 giây.
- Nhật ký: mọi request /rpc (trừ get_snapshot) ghi một dòng JSON vào <data_dir>/remote-audit.log
  gồm {ts, deviceId, rpc, ok}. KHÔNG ghi nội dung prompt.
- UI Settings:
  - Công tắc bật/tắt Remote.
  - Ô nhập port.
  - Nút "Ghép iPhone" (hiện QR).
  - Danh sách thiết bị kèm nút Thu hồi.
- Test:
  - Thiếu hoặc sai token → 401.
  - Token đúng → get_snapshot trả 200.
  - Thiết bị đã thu hồi → 401.
  - Vượt giới hạn sai khóa thì bị khóa.
  Viết bằng tokio::test + reqwest dev-dependency hoặc axum test helper.
Phải qua: cargo check (target windows-msvc), cargo test, tsc. Commit, push, cập nhật PR.
```

## Giai đoạn 3 — App iPhone SwiftUI, bản tối thiểu (IPA chưa ký)
```
Repo nikvn2105/agenthub, nhánh nik/jolly-cerf-55ltp5 (đã có Remote API ở giai đoạn 2, xem docs/remote-iphone.md và src-tauri/src/remote.rs).
Tạo app iOS SwiftUI trong thư mục ios/. Bundle id: com.nikstudio.agenthub.remote. iOS 17+.

Tham khảo (chỉ đọc) repo anh đã có tại /home/user/nikaudio:
- ios/project.yml (XcodeGen).
- ios/Sources/LANPairing.swift, PairedPC.swift (lưu khóa vào Keychain).
- .github/workflows/build.yml, job macOS build IPA chưa ký: xcodegen → xcodebuild với
  CODE_SIGNING_ALLOWED=NO → đóng gói Payload → zip thành .ipa.
Chép và đổi tên những gì cần. KHÔNG sửa repo nikaudio.

Chức năng bản tối thiểu:
1. Ghép đôi:
   - Quét QR bằng camera (AVFoundation; thêm NSCameraUsageDescription), hoặc dán chuỗi JSON.
   - Lưu {url, key, name} vào Keychain với kSecAttrAccessibleWhenUnlockedThisDeviceOnly.
   - Chỉ chấp nhận url bắt đầu bằng https://.
2. Face ID (LocalAuthentication):
   - Bắt buộc khi mở app và khi quay lại từ nền sau hơn 60 giây.
   - Không có sinh trắc học thì dùng mật mã máy.
3. Client:
   - Lớp AgentHubClient: hàm rpc<T: Decodable>(name, body) và luồng events() đọc SSE bằng URLSession.bytes.
   - Mất kết nối thì tự nối lại (backoff 1s → 30s).
   - Model Codable khớp src/types.ts.
4. Màn hình (TabView):
   - Tổng quan: thẻ hạn mức, cooldown, nút xóa cooldown.
   - Chat: Direct với Claude, có @mention; tab War Room chọn thành viên và số vòng.
   - Tasks: danh sách, live log theo task-log, nút Dừng, xem diff (chỉ đọc).
   - Cài đặt: thông tin PC đã ghép, nút Hủy ghép.
   - Hỗ trợ Dynamic Type và VoiceOver label cho các nút.
5. Workflow .github/workflows/build-ios.yml:
   - Chạy khi workflow_dispatch và khi push thay đổi ios/**.
   - Chạy trên macOS, build IPA chưa ký, upload artifact AgentHubRemote.ipa.
Không thêm thư viện Swift bên ngoài.
Không build được trên Linux, nên đẩy lên và báo link run CI. Nếu CI lỗi thì sửa cho đến khi xanh.
Commit, push, cập nhật PR.
```

## Giai đoạn 4 — Thao tác nhạy cảm và hoàn thiện
```
Repo nikvn2105/agenthub, nhánh nik/jolly-cerf-55ltp5 (đã có ios/ ở giai đoạn 3).
1. iOS: thêm nút Merge và Bỏ task (discard_task) trong màn hình chi tiết task.
   Mỗi lần bấm phải qua Face ID lần nữa (LAContext mới, không dùng lại phiên đang mở) và hộp xác nhận ghi rõ tên nhánh.
2. iOS: tab Board xem và sửa Shared Board. Lưu thì gọi update_shared_board.
3. iOS: sửa cấu hình agent (update_agent_profile, update_config).
   Đổi `command` hoặc `extraArgs` phải qua Face ID và hiện cảnh báo
   "Lệnh này sẽ chạy trên máy Windows với quyền của anh".
4. Windows remote.rs: các RPC merge_task, discard_task, update_agent_profile, update_config
   phải có header `X-Confirm: 1`. Thiếu → 428. App iOS chỉ gửi header này sau khi Face ID thành công.
   Ghi audit kèm cờ sensitive=true.
5. Thông báo cục bộ (UNUserNotificationCenter): khi app đang mở hoặc vừa ở nền và nhận event task chuyển sang
   Completed/Failed thì báo. Không dùng APNs.
Thêm test Rust cho quy tắc 428. CI iOS phải xanh. Commit, push, cập nhật PR.
```

---

## Ghi chú cho anh
- **Cài IPA:** dùng Sideloadly hoặc AltStore với Apple ID miễn phí, ký lại mỗi 7 ngày.
- **Tailscale:** cài trên cả PC và iPhone, cùng tài khoản. Chạy lệnh `tailscale serve` một lần như hướng dẫn trong `docs/remote-iphone.md`.
- **Mỗi giai đoạn đều phải được anh duyệt** trước khi em giao Codex. Giai đoạn 1 bắt buộc xong trước giai đoạn 2.
