# Hướng dẫn điều khiển AgentHub từ xa trên iPhone (PWA)

AgentHub hỗ trợ giao diện **Progressive Web App (PWA)** tối ưu cảm ứng cho iPhone Safari với 4 tab dưới (`Chat`, `Tasks`, `Quota`, `Duyệt`), ghép nối nhanh bằng **QR Code**, phiên **JWT 24 giờ + Refresh Token gắn thiết bị**, vé **WebSocket 30 giây dùng 1 lần**, và bảo vệ Terminal bằng **Shell PIN tối thiểu 6 chữ số**.

---

## Bước 1: Thiết lập Shell PIN & Ghép nối QR trên PC Windows

1. Khởi chạy **AgentHub Desktop (Tauri)** trên PC Windows (daemon mặc định lắng nghe `127.0.0.1:4789` và đọc Local Admin Token tại `%LOCALAPPDATA%\AgentHub\local.token`).
2. Vào mục **iPhone QR** trên thanh điều hướng (chỉ phiên `admin` trên PC mới truy cập được các mục quản trị `profiles`, `settings`, `pairing`, `shell-pin`, `devices`).
3. Thiết lập **Shell PIN** (**tối thiểu 6 chữ số**, chỉ gồm ký tự `0-9`) để bảo vệ quyền gửi lệnh trực tiếp vào Terminal từ xa.
   - Sau khi đã đặt PIN, mọi lần đổi PIN mới đều bắt buộc nhập chính xác **Shell PIN cũ**.
4. Nhập **URL công khai** (`remotePublicUrl`) theo 1 trong 3 phương án mạng bên dưới. URL này đồng thời được thêm vào danh sách allowlist cho `Origin` và `Host` header (chống CORS độc hại & DNS rebinding).
5. Bấm **Tạo mã QR mới**, dùng Camera iPhone quét mã QR → mở bằng **Safari**.
6. Trong Safari, bấm nút **Chia sẻ (Share)** → chọn **Thêm vào Màn hình chính (Add to Home Screen)** để dùng như ứng dụng độc lập toàn màn hình.

> **Lưu ý cho iPhone đã ghép nối ở phiên bản cũ (JWT 30 ngày):**
> Để nâng cấp bảo mật, JWT từ xa nay có thời hạn **24 giờ** kết hợp **Refresh Token gắn thiết bị** (tự động làm mới qua `POST /api/remote/refresh`). Các thiết bị iPhone cũ đang giữ token 30 ngày hoặc token đã hết hạn sẽ nhận thông báo lỗi rõ ràng (`code: "REPAIR_REQUIRED"`) và tự xóa phiên cũ — bạn chỉ cần mở mục **iPhone QR** trên PC, tạo mã QR mới và quét lại 1 lần duy nhất.

---

## Bước 2: Chọn phương án kết nối mạng an toàn

Mặc định daemon chỉ lắng nghe `127.0.0.1:4789`. Khi dùng reverse proxy chạy trên cùng PC (Caddy, Tailscale Serve, Cloudflare Tunnel), bạn **không cần** bật `enableRemoteBind`. Chỉ bật `settings.enableRemoteBind = true` và `settings.bindHost = "0.0.0.0"` nếu thực sự cần truy cập trực tiếp qua LAN/Tailscale IP (không qua proxy cục bộ).

### Phương án A — Tailscale (Khuyên dùng, đơn giản & bảo mật nhất)
Không cần mở cổng router hay mua tên miền:
1. Cài **Tailscale** trên cả PC Windows và iPhone, đăng nhập cùng 1 tài khoản.
2. Khuyên dùng **Tailscale Serve HTTPS** trỏ về `127.0.0.1:4789`:
   ```powershell
   tailscale serve --bg 4789
   ```
   (Hoặc bật `enableRemoteBind: true` nếu muốn truy cập trực tiếp qua IP Tailscale `http://100.x.y.z:4789`.)
3. Điền URL HTTPS của Tailscale vào ô **URL công khai** (`remotePublicUrl`) trong AgentHub, tạo mã QR và quét trên iPhone.

### Phương án B — Cloudflare Tunnel (HTTPS miễn phí, không cần mở port router)
1. Cài `cloudflared` trên Windows.
2. Chạy tunnel trỏ về cổng nội bộ `127.0.0.1:4789`:
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:4789
   ```
   (Hoặc gắn vào tên miền riêng với Cloudflare Zero Trust Named Tunnel.)
3. Dán URL `https://...` vừa tạo vào ô **URL công khai** (`remotePublicUrl`) trong mục **iPhone QR**, tạo mã QR và quét trên iPhone.

### Phương án C — Port Forwarding + Caddy HTTPS (Tên miền riêng)
Nếu bạn muốn tự mở port trực tiếp trên router nhà:
1. Trên Router: Forward cổng `443` (TCP) và `80` (TCP) về IP LAN cố định của PC Windows. **Không mở trực tiếp cổng HTTP `4789` ra Internet không mã hóa.**
2. Trỏ bản ghi DNS `A` của tên miền (VD: `hub.tenmien.com`) về IP WAN của bạn (hoặc dùng DDNS).
3. Cài **Caddy** trên Windows và tạo file `Caddyfile`:
   ```caddyfile
   hub.tenmien.com {
       reverse_proxy 127.0.0.1:4789
   }
   ```
4. Chạy `caddy run` — Caddy sẽ tự động cấp chứng chỉ SSL Let's Encrypt và proxy cả REST API lẫn WebSocket (`/ws`).
5. Điền `https://hub.tenmien.com` vào `remotePublicUrl` → tạo mã QR → quét trên iPhone.

---

## Cấu hình bảo mật nâng cao (`settings`)

- **`trustProxy` & `trustedProxies`**:
  - Mặc định `trustProxy: false` — daemon **bỏ qua hoàn toàn** header `X-Forwarded-For` để chống kẻ tấn công giả mạo IP nhằm né khóa brute-force.
  - Chỉ bật `trustProxy: true` khi bạn chạy reverse proxy (Caddy/Nginx/Cloudflare) và khai báo đúng IP proxy trong `trustedProxies` (mặc định `["127.0.0.1", "::1", "::ffff:127.0.0.1"]`). Khi bật, daemon trích xuất IP **ngoài cùng bên phải** không nằm trong danh sách proxy tin cậy.
- **`allowedWorkspaceRoots`**:
  - Danh sách các thư mục gốc được phép chạy task code (VD: `["D:\\Projects", "C:\\Users\\Ban\\Work"]`).
  - Mọi `repoPath` nằm ngoài danh sách này, chứa `..`, hoặc dùng symlink trỏ ra ngoài đều bị từ chối.

---

## Bảo mật phiên & Quản lý thiết bị
- **JWT ngắn hạn (24h) + Refresh Token xoay vòng**: Web UI trên iPhone tự động gọi `POST /api/remote/refresh` khi access JWT hết hạn.
- **Thu hồi tức thời**: Nếu làm mất iPhone, vào **iPhone QR → Thiết bị đã ghép nối** trên PC và bấm **Thu hồi** — cả access JWT lẫn refresh token của thiết bị đó sẽ bị vô hiệu hóa ngay lập tức.
- **Khóa lũy tiến lưu SQLite**: Nhập sai Shell PIN 5 lần sẽ bị khóa 5 phút (nhân đôi thời gian khóa ở các lần tái phạm tiếp theo) theo cặp `deviceId + clientIp`, **giữ nguyên trạng thái khóa ngay cả khi khởi động lại daemon**.
- **WebSocket bảo mật**: Kết nối `/ws` dùng ticket đơn lần có hiệu lực 30 giây (cấp qua `POST /api/ws-ticket` và gửi qua `Sec-WebSocket-Protocol`), tuyệt đối không đưa token lên query string.
- **Phân quyền hạn chế cho iPhone (`remote`)**: iPhone có thể xem trạng thái, chat với Lead, xem log/diff, phê duyệt/từ chối Approval (có ghi audit log theo `deviceId`), và bấm **Kill Switch**, nhưng không thể sửa `settings`, `profiles`, `cliCommand`, tạo mã QR mới hoặc đổi Shell PIN.
- **Tùy chọn yêu cầu Shell PIN cho mỗi lần duyệt từ xa**: Bật `settings.requirePinForRemoteApproval = true` (trong mục Cài đặt) để yêu cầu thiết bị từ xa xác nhận Shell PIN trước khi duyệt bất kỳ `ApprovalRequest` nào.
- **Kill Switch an toàn 2 bước / giữ 1 giây**: Nút Kill Switch trên cả Desktop và iPhone yêu cầu bấm xác nhận lần 2 hoặc nhấn giữ 1 giây để tránh bấm nhầm.

---

## Thông báo đẩy (Web Push trên iOS 16.4+) & Chế độ Ngoại tuyến

1. Trên iPhone (iOS 16.4 trở lên), bắt buộc phải bấm **Chia sẻ → Thêm vào Màn hình chính (Add to Home Screen)** trước và mở AgentHub từ icon trên màn hình chính (ứng dụng chạy ở chế độ `standalone` với `apple-touch-icon.png` 180×180).
2. Vào mục **iPhone QR → Thông báo Đẩy (Web Push)** và bấm **Bật thông báo đẩy** (cần thao tác chạm tay của người dùng để iOS Safari hiển thị hộp thoại xin quyền thông báo).
3. Khóa VAPID được sinh tự động và lưu cục bộ trong SQLite của daemon (`GET /api/push/vapid-public-key`, `POST /api/push/subscribe` yêu cầu token hợp lệ). Khi có thẻ phê duyệt mới (`approval_created`), daemon gửi thông báo hiển thị trực tiếp tới iPhone.
4. **Chế độ chỉ-đọc khi mất mạng & WebSocket nối lại thông minh**:
   - Service Worker (`/sw.js`) chỉ cache các tài nguyên tĩnh giao diện để mở được vỏ ứng dụng khi mất mạng; **tuyệt đối không cache** `/api/*`, `/mcp`, `/ws` hay dữ liệu chứa token.
   - WebSocket gắn số thứ tự sự kiện (`seq`). Khi mở khóa iPhone (`visibilitychange`) hoặc có mạng lại (`online`), ứng dụng nối lại ngay với `?lastSeq=<n>` để nhận bù sự kiện bị lỡ hoặc tự đồng bộ lại `/api/state` nếu khoảng trống quá lớn.
