# Hướng dẫn điều khiển AgentHub từ xa trên iPhone (PWA)

AgentHub hỗ trợ giao diện **Progressive Web App (PWA)** tối ưu cảm ứng cho iPhone Safari với 4 tab dưới (`Chat`, `Tasks`, `Quota`, `Duyệt`), ghép nối nhanh bằng **QR Code** và bảo vệ Terminal bằng **Shell PIN**.

---

## Bước 1: Thiết lập Shell PIN & Ghép nối QR trên PC Windows

1. Khởi chạy **AgentHub** trên PC Windows (mặc định cổng `4789`).
2. Vào mục **iPhone QR** trên thanh điều hướng.
3. Thiết lập **Shell PIN** (tối thiểu 4 ký tự) để bảo vệ quyền gõ lệnh trực tiếp vào Terminal từ xa.
4. Nhập **URL công khai** theo 1 trong 3 phương án mạng bên dưới, rồi bấm **Tạo mã QR mới**.
5. Dùng Camera iPhone quét mã QR → mở bằng **Safari**.
6. Trong Safari, bấm nút **Chia sẻ (Share)** → chọn **Thêm vào Màn hình chính (Add to Home Screen)** để dùng như ứng dụng độc lập toàn màn hình.

---

## Bước 2: Chọn phương án kết nối mạng an toàn

### Phương án A — Tailscale (Khuyên dùng, đơn giản & bảo mật nhất)
Không cần mở cổng router hay mua tên miền:
1. Cài **Tailscale** trên cả PC Windows và iPhone, đăng nhập cùng 1 tài khoản.
2. Lấy địa chỉ IP Tailscale của PC Windows (dạng `100.x.y.z`).
3. Điền URL công khai trong AgentHub là `http://100.x.y.z:4789` (hoặc bật Tailscale Serve HTTPS: `tailscale serve --bg 4789`).
4. Quét mã QR trên iPhone là sử dụng được ngay mọi nơi (4G/5G/Wi-Fi).

### Phương án B — Cloudflare Tunnel (HTTPS miễn phí, không cần mở port router)
1. Cài `cloudflared` trên Windows.
2. Chạy tunnel trỏ về cổng nội bộ:
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:4789
   ```
   (Hoặc gắn vào tên miền riêng với Cloudflare Zero Trust Named Tunnel.)
3. Dán URL `https://...` vừa tạo vào ô **URL công khai** trong mục **iPhone QR**, tạo mã QR và quét trên iPhone.

### Phương án C — Port Forwarding + Caddy HTTPS (Tên miền riêng)
Nếu bạn muốn tự mở port trực tiếp trên router nhà:
1. Trên Router: Forward cổng `443` (TCP) và `80` (TCP) về IP LAN cố định của PC Windows. **Không nên mở trực tiếp cổng HTTP `4789` ra Internet không mã hóa.**
2. Trỏ bản ghi DNS `A` của tên miền (VD: `hub.tenmien.com`) về IP WAN của bạn (hoặc dùng DDNS).
3. Cài **Caddy** trên Windows và tạo file `Caddyfile`:
   ```caddyfile
   hub.tenmien.com {
       reverse_proxy 127.0.0.1:4789
   }
   ```
4. Chạy `caddy run` — Caddy sẽ tự động cấp chứng chỉ SSL Let's Encrypt và proxy cả REST API lẫn WebSocket (`/ws`).
5. Điền `https://hub.tenmien.com` vào AgentHub → tạo mã QR → quét trên iPhone.

---

## Bảo mật & Quản lý thiết bị
- **Thu hồi tức thời**: Nếu làm mất iPhone, vào **iPhone QR → Thiết bị đã ghép nối** trên PC và bấm **Thu hồi** — JWT của máy đó sẽ bị vô hiệu hóa ngay lập tức.
- **Chống dò mã**: Mọi yêu cầu nhập sai mã ghép nối hoặc Shell PIN nhiều lần liên tiếp sẽ tự động bị khóa tạm thời (HTTP `429`).
- **Kill Switch trên iPhone**: Nút **Kill Switch** màu đỏ luôn nằm ở góc trên cùng bên phải để bạn ngắt toàn bộ agent ngay lập tức từ xa nếu cần.
