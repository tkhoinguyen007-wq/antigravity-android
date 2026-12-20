# Antigravity iOS App (SwiftUI `.ipa`)

Ứng dụng iOS bản địa (SwiftUI + `WKWebView`) kết nối trực tiếp tới máy chủ **Antigravity Cloud** của bạn.

## Tính năng
- **Cấu hình sẵn máy chủ:** Trỏ mặc định tới `https://antigravity-cloud.tail9ac5b6.ts.net/` (có thể đổi sang bất kỳ máy chủ nào trong phần Cài đặt).
- **Toàn màn hình & tối ưu iPhone:** Hỗ trợ micro (Live Voice Mode), cử chỉ vuốt quay lại, tự phục hồi luồng stream (`agy:host-resume`) khi mở lại app.
- **Tiện ích gốc iOS:**
  - Giữ màn hình luôn sáng khi Agent chạy (`Keep Screen Awake`).
  - Khóa ứng dụng bằng **Face ID / Touch ID**.
  - Màn hình báo trạng thái kèm nút **Mở Tailscale** nhanh nếu quên bật VPN.
  - Chạm **3 ngón tay** bất cứ lúc nào (hoặc bấm nút bánh răng nổi) để mở Cài đặt / hộp thoại dán link Google OAuth.

## Cách tải & cài file `.ipa` lên iPhone
1. Tải file `Antigravity-iOS.ipa` mới nhất từ trang **GitHub Releases (`ios-latest`)** của repo này.
2. Cài lên iPhone bằng một trong các công cụ sau:
   - **SideStore** (khuyên dùng — tự gia hạn qua Wi-Fi ngay trên iPhone, không cần PC sau lần đầu).
   - **AltStore** hoặc **Sideloadly** (cài từ Windows/Mac qua cáp USB).
   - **ESign / Scarlet / TrollStore** (nếu máy bạn đã có chứng chỉ ký hoặc hỗ trợ TrollStore).
3. Đảm bảo đã bật **Tailscale** trên iPhone trước khi mở app.
