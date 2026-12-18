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

Phần 2 sẽ bổ sung chương trình nghe **“hey ZiK”** hoặc phím **Ctrl+Alt+Z** để gửi câu hỏi từ laptop.
