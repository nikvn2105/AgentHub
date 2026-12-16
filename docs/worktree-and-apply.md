# Git Worktree Cô lập & Luồng Áp dụng Kết quả

## 1. Vị trí Worktree ngoài Repo (Chống tràn giới hạn 260 ký tự Windows)
Thay vì tạo thư mục `.agenthub/worktrees/` ngay bên trong repo mã nguồn, AgentHub tạo worktree ngoài repo với đường dẫn ngắn:
- **Windows**: `%LOCALAPPDATA%\AgentHub\wt\<repoHash8>\<taskIdNgắn>`
- **Linux / macOS**: `~/.local/share/agenthub/wt/<repoHash8>/<taskIdNgắn>`
- Có thể ghi đè qua biến môi trường `AGENTHUB_DATA_DIR`.

Nếu repo còn thư mục `.agenthub/` cũ từ phiên bản trước, AgentHub tự thêm `.agenthub/` vào `.git/info/exclude` để không làm bẩn `git status`.

## 2. Xử lý Repo đang bẩn (Dirty Working Tree)
Khi repo chính có thay đổi chưa commit, `POST /api/tasks/dispatch` gắn cảnh báo `dirtyRepoWarning` và hỗ trợ 2 chiến lược `baseStrategy`:
- **`head` (mặc định cho Lead/MCP)**: tạo worktree từ commit `HEAD` hiện tại, không mang thay đổi chưa commit vào task.
- **`snapshot`**: dùng `git stash create` tạo commit snapshot ẩn (không thay đổi working tree đang làm dở của người dùng) rồi tạo worktree từ commit đó.

## 3. Dọn rác & Lưu trạng thái trong SQLite
- Trạng thái worktree được lưu bền vững trong bảng SQLite `worktrees` (không mất khi khởi động lại daemon).
- Khi daemon khởi động, hệ thống chạy `git worktree prune` và dọn các worktree đã `merged` / `completed` / `cancelled` quá số ngày `settings.worktreeRetentionDays` (mặc định `7` ngày, đặt `0` để dọn ngay).

## 4. Diff chính xác & Phân trang theo từng File
- Diff bao gồm cả commit do agent tạo (`git diff <baseCommit>...HEAD`) và file untracked mới.
- `GET /api/tasks/:id/diff/files`: trả danh sách file + `--stat`.
- `GET /api/tasks/:id/diff/file?path=<file>`: tải diff từng file khi người dùng bấm mở.
- File untracked vượt **256 KB** hoặc diff vượt **2 MB** được đánh dấu `tooLarge: true` kèm thông báo rõ ràng ("quá lớn"), không nuốt lỗi `maxBuffer`.

## 5. Luồng Áp dụng Kết quả (Apply Result)
Tool MCP `apply_task_result` và nút **Áp dụng** trên UI luôn đi qua bước phê duyệt (`ApprovalRequest` loại `apply_result` kèm `diff --stat` và xem diff từng file). Khi được duyệt, `POST /api/tasks/:id/apply` hỗ trợ 3 chế độ:
- **`merge`**: tạo worktree tạm, chạy `git merge --no-ff` vào nhánh đích. Nếu có conflict, tự chạy `git merge --abort`, xóa worktree tạm và trả danh sách file conflict lên UI (không tự giải quyết).
- **`cherry-pick`**: cherry-pick từng commit từ `baseCommit..branchName` trong worktree tạm, tự abort khi conflict.
- **`push-pr`**: chỉ chạy sau khi người dùng duyệt, đẩy nhánh lên `origin` và in lệnh `gh pr create` để tạo PR.

## 6. Thư mục không phải Git
Mặc định AgentHub **chặn** chạy task trong thư mục không có `.git` (để đảm bảo cô lập). Nếu muốn chạy, hệ thống tạo thẻ duyệt riêng loại `non_git_workspace` ghi rõ **"không cô lập"** để người dùng xác nhận thủ công.
