# Trợ lý giọng nói ZiK

ZiK dùng cùng Lead và lịch sử chat AgentHub. Câu trả lời đầy đủ xuất hiện trong chat, còn lời đọc là bản tiếng Việt ngắn. Trên Windows 10, khi chủ máy bật chế độ admin, ZiK có thể mở ứng dụng, tìm tệp, báo trạng thái PC và đặt lời nhắc. Với thao tác như tắt máy, di chuyển tệp hoặc đổi cài đặt, ZiK sẽ hỏi xác nhận trong chat trước khi làm.

## Rảnh tay trong chat

1. Mở AgentHub trên Safari iPhone, PWA hoặc trình duyệt desktop hỗ trợ nhận giọng nói. Mở cuộc trò chuyện cần dùng.
2. Chạm **Rảnh tay** và cấp quyền micro. Đợi trạng thái **Đang nghe**, rồi nói tiếng Việt. Khi bạn ngừng nói, AgentHub tự gửi lời vừa nhận dạng.
3. ZiK đọc câu trả lời của lượt đó, rồi bật nghe lại. Chạm nút micro lúc **Đang đọc** để ngắt lời. Nói **dừng**, **thôi** hoặc **tắt** khi đang nghe, hoặc chạm **Rảnh tay** để kết thúc.

Nếu trình duyệt thiếu giọng đọc tiếng Việt, bạn vẫn có thể nói và xem câu trả lời trong chat. Khi mở lại cuộc trò chuyện, chạm **Tiếp tục rảnh tay** để cấp thao tác chạm mà trình duyệt cần cho micro và giọng đọc.

## Phím tắt Siri “Hỏi ZiK”

iPhone cần truy cập được địa chỉ HTTPS của daemon từ xa. Hãy thiết lập kết nối và ghép đôi theo [hướng dẫn AgentHub từ xa trên iPhone](REMOTE_IPHONE.md).

### Lấy token thiết bị cho Phím tắt

1. Trong AgentHub Desktop, mở **iPhone QR** và tạo một mã ghép đôi mới dành riêng cho Phím tắt. Phần sau `?pair=` trong liên kết dưới mã QR là mã dùng một lần. Dùng mã đó trong bước tiếp theo trước khi hết hạn.
2. Trong ứng dụng **Phím tắt**, chạy một phím tắt tạm với tác vụ **Lấy nội dung của URL** (*Get Contents of URL*). Chọn `POST` tới `https://<địa chỉ AgentHub từ xa>/api/remote/pair` và chọn thân yêu cầu **JSON**. Thêm `code` kiểu Văn bản chứa mã ghép đôi và `deviceName` kiểu Văn bản với giá trị `Siri ZiK`.
3. Dùng **Lấy giá trị từ điển** (*Get Dictionary Value*) với khóa `token` trong kết quả ghép đôi. Thêm **Sao chép vào bảng nhớ tạm** (*Copy to Clipboard*) để dán giá trị đó vào header của **Hỏi ZiK**. Giữ phím tắt chứa token ở chế độ riêng tư. Token truy cập hết hạn sau 24 giờ. Khi cần thay token, lặp lại bước ghép đôi với mã mới. PWA tự làm mới phiên của PWA.

### Tạo phím tắt Hỏi ZiK

1. Tạo phím tắt có tên **Hỏi ZiK**. Thêm **Đọc chính tả văn bản** (*Dictate Text*) và chọn **Tiếng Việt**. Chọn dừng khi ngừng nói.
2. Thêm **Lấy nội dung của URL** với URL `https://<địa chỉ AgentHub từ xa>/api/assistant/ask`. Chọn phương thức **POST**, thân yêu cầu **JSON** và thêm khóa `text` kiểu Văn bản. Chọn biến kết quả của **Đọc chính tả văn bản** làm giá trị.
3. Trong mục **Header**, thêm `Authorization` với giá trị `Bearer <token thiết bị đã ghép đôi>` và `Content-Type` với giá trị `application/json`.
4. Thêm **Lấy giá trị từ điển**. Chọn kết quả của **Lấy nội dung của URL** làm từ điển và nhập khóa `spokenReply`.
5. Thêm **Đọc văn bản** (*Speak Text*), chọn kết quả `spokenReply` và chọn giọng tiếng Việt. Chạy thử, sau đó gọi Siri và nói **Hỏi ZiK**.

Các lượt Siri mặc định xuất hiện trong cuộc trò chuyện **Trợ lý giọng nói**. Nếu ZiK báo vẫn đang xử lý, câu trả lời sẽ xuất hiện ở đó khi hoàn tất. Nếu ZiK đọc các lựa chọn, mở thẻ câu hỏi trong chat và chọn câu trả lời.

## Trợ lý trên laptop

### Cài đặt trên Windows

Cài Python 3.13 x64 và bảo đảm lệnh `python` có trong `PATH`. Chạy từ thư mục gốc của repo bằng PowerShell 5.1.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\packages\voice\install.ps1
Start-ScheduledTask -TaskName AgentHubVoice
```

Trình cài đặt lưu chương trình, môi trường Python và các mô hình trong `%LOCALAPPDATA%\AgentHub\voice\`. Tác vụ `AgentHubVoice` tự chạy ẩn khi người dùng hiện tại đăng nhập. Lệnh `Start-ScheduledTask` ở trên cho phép dùng ngay trong phiên hiện tại. Windows cần cho phép ứng dụng desktop sử dụng micro.

Chạy `uninstall.ps1` để gỡ tác vụ. Thêm `-RemoveFiles` để xóa cả thư mục cài đặt, gồm cấu hình và mô hình đã tải.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\packages\voice\uninstall.ps1
# Gỡ tác vụ và xóa cả thư mục cài đặt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\packages\voice\uninstall.ps1 -RemoveFiles
```

### Sử dụng và chỉnh cấu hình

Nói **“hey ZiK”** hoặc nhấn **Ctrl+Alt+Z**, đợi tiếng ding rồi nói tiếng Việt. Khi ZiK đọc xong, bạn có 6 giây để bắt đầu câu tiếp theo. Nói **dừng**, **thôi** hoặc **hủy** lúc ZiK đang nghe để kết thúc. Nhấn phím tắt để ngắt lời và nghe ngay. Khi dùng loa, ZiK tạm dừng nhận dạng câu đánh thức trong lúc phát âm thanh và nghe lại trong các khoảng nghỉ giữa câu.

Sửa `%LOCALAPPDATA%\AgentHub\voice\config.json`, rồi khởi động lại tác vụ `AgentHubVoice` để áp dụng. Các đường dẫn tương đối tính từ thư mục của `zik.py`.

| Tùy chọn | Mặc định và cách dùng |
| --- | --- |
| `daemonUrl` | `http://127.0.0.1:4789`, địa chỉ daemon nhận câu hỏi. |
| `tokenFile` | `%LOCALAPPDATA%\AgentHub\local.token`, tệp xác thực mà ZiK đọc khi gửi yêu cầu. |
| `modelsDir` | `models`, thư mục chứa mô hình đã tải. |
| `inputDevice`, `outputDevice` | `null` dùng thiết bị mặc định. Có thể đặt chỉ số hoặc tên thiết bị từ `.\.venv\Scripts\python.exe -m sounddevice` trong thư mục cài đặt. Đặt AirPods làm thiết bị phát mặc định trong Windows để ZiK đọc qua tai nghe. |
| `keywordsThreshold`, `keywordsScore` | `0.25` và `1.0`. Tăng ngưỡng nếu ZiK thường thức nhầm, giảm nếu bỏ sót. Thử thay đổi `0.05` mỗi lần với cùng micro. Tăng điểm nếu cần ưu tiên mạnh hơn cho câu đánh thức. |
| `hotkey` | `ctrl+alt+z`, phím tắt dùng được kể cả khi đang mở ứng dụng khác. |
| `followUpSeconds` | `6`, số giây chờ bắt đầu câu tiếp theo. Đặt `0` để tắt nghe nối tiếp. |
| `conversationId`, `waitMs` | `assistant` và `120000`. Dùng cuộc trò chuyện khác bằng ID đã có. `waitMs` từ `1000` đến `300000` và giới hạn thời gian daemon chờ phản hồi. |
| `logFile` | `%LOCALAPPDATA%\AgentHub\logs\voice.log`, nhật ký xoay vòng ở khoảng 1 MiB và giữ một bản trước đó. |
| `wakeDuringPlayback` | `false`. Bật `true` khi dùng tai nghe để câu đánh thức có thể ngắt ZiK ngay trong lúc đọc. |

ZiK nhận dạng câu đánh thức, chuyển lời nói thành chữ và đọc câu trả lời hoàn toàn ngoại tuyến trên laptop. Chỉ văn bản đã nhận dạng được gửi đến daemon cục bộ, kèm thông tin xác thực và tùy chọn của yêu cầu. Nhật ký cục bộ có lưu văn bản nhận dạng.

Để kiểm tra bằng tệp âm thanh, chạy từ thư mục cài đặt. Đặt câu hỏi sau câu đánh thức và một khoảng nghỉ ngắn trong WAV PCM 16 bit.

```powershell
.\.venv\Scripts\python.exe .\zik.py --test-wav C:\duong-dan\kiem-tra.wav --no-ask
```
