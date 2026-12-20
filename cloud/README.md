# Antigravity Cloud — Phiên bản iOS PWA (Chạy 24/7 không cần treo PC)

Triển khai trực tiếp lõi **Antigravity ARM64 (`core/language_server.tar.xz`)** cùng giao diện tối ưu cảm ứng mobile (**`web/`**) lên một máy chủ **Linux ARM64** (ví dụ: **Oracle Cloud Free Tier** miễn phí vĩnh viễn, Hetzner CAX, AWS Graviton, hoặc Raspberry Pi 5), rồi cài thành **Web App (PWA) toàn màn hình trên iPhone**.

## Tính năng chính
- **Không cần bật hay treo PC ở nhà:** Core chạy 24/7 trên Cloud VPS; khóa màn hình iPhone hay chuyển app, Agent vẫn tiếp tục code, chạy lệnh, build bình thường.
- **Tối ưu riêng cho iPhone Safari PWA:**
  - Chế độ toàn màn hình (`standalone`), tự động căn lề Dynamic Island / Notch & thanh Home (`safe-area-inset`).
  - Tự đồng bộ thanh trạng thái Dark/Light (`theme-color`), tối ưu bàn phím ảo (`visualViewport`), hỗ trợ Live Voice Mode (micro qua HTTPS) và Thông báo gốc Safari iOS 16.4+.
  - Tự phục hồi luồng ConnectRPC (`agy:host-resume`) ngay khi bạn mở khóa iPhone quay lại app.
- **Đăng nhập Google Antigravity trực tiếp trên iPhone (không cần SSH/PC):**
  - Tích hợp sẵn **OAuth Callback Relay**: khi nhấn đăng nhập Google, app tự mở bảng hướng dẫn để bạn đăng nhập trên Safari rồi dán URL `http://localhost:...` vào — Gateway sẽ tự chuyển tiếp mã xác thực vào Core trên VPS.
- **Bảo mật sẵn có:** Trang đăng nhập mật khẩu (`AGY_PASSWORD`), cookie phiên `HttpOnly` ký HMAC-SHA256, chống dò mật khẩu (rate-limit).
- **Preview ứng dụng web trực tiếp trên iPhone:** Các dev server do Agent khởi chạy trên VPS tại `http://localhost:<PORT>` được tự động chuyển qua `/proxy/<PORT>/`.

---

## Yêu cầu máy chủ
- **Kiến trúc:** Linux **ARM64 (`aarch64`)** — khuyến nghị **Oracle Cloud Always Free (Ampere A1: tối đa 4 vCPU, 24 GB RAM, miễn phí vĩnh viễn)** hoặc **Hetzner CAX11** (~4€/tháng).
- **Phần mềm:** Docker + Docker Compose v2 (hoặc Node.js 20+ nếu chạy trực tiếp).
- **HTTPS (bắt buộc trên iPhone** để dùng PWA, micro và đăng nhập an toàn): chọn **Cách A (Tailscale — miễn phí, không cần mua tên miền)** hoặc **Cách B (Caddy — dùng tên miền riêng)**.

---

## Bước 1: Cài đặt & chạy trên VPS Linux ARM64

Kết nối SSH vào VPS ARM64 của bạn và chạy:

```bash
git clone -b ios-cloud-pwa https://github.com/tkhoinguyen007-wq/antigravity-android.git
cd antigravity-android/cloud

cp .env.example .env
nano .env
```

Trong file `.env`, đặt một mật khẩu mạnh cho `AGY_PASSWORD`:

```env
AGY_PASSWORD=MatKhauManhCuaBan123!
```

### Cách A: Không cần tên miền — Dùng Tailscale HTTPS (Khuyên dùng, cài 2 phút)

1. Khởi chạy container Antigravity:
   ```bash
   docker compose up -d --build
   ```
2. Cài **Tailscale** trên VPS và bật HTTPS Serve (mã hóa đầu cuối riêng tư chỉ thiết bị của bạn mới truy cập được):
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   sudo tailscale serve --bg http://127.0.0.1:8080
   ```
3. Cài ứng dụng **Tailscale** trên iPhone (từ App Store) và đăng nhập cùng tài khoản Tailscale.
4. Tailscale sẽ cấp sẵn địa chỉ HTTPS riêng dạng `https://<ten-vps>.<tailnet>.ts.net` — mở địa chỉ này bằng **Safari trên iPhone**!

### Cách B: Dùng tên miền riêng — Tự động cấp SSL bằng Caddy

1. Trỏ bản ghi DNS `A` của tên miền (ví dụ `agy.yourdomain.com`) về IP của VPS, mở cổng `80` và `443` trên firewall.
2. Đặt `AGY_DOMAIN=agy.yourdomain.com` trong `cloud/.env`.
3. Chạy cả Antigravity + Caddy Auto-HTTPS:
   ```bash
   docker compose --profile https up -d --build
   ```
4. Mở `https://agy.yourdomain.com` bằng **Safari trên iPhone**.

*(Kiểm tra log khởi động bất kỳ lúc nào bằng: `docker compose logs -f antigravity-cloud`)*

---

## Bước 2: Cài thành App trên màn hình chính iPhone

1. Mở địa chỉ HTTPS ở Bước 1 bằng **Safari** trên iPhone.
2. Nhập mật khẩu `AGY_PASSWORD` để vào giao diện (có thể lưu vào iCloud Keychain để lần sau mở bằng **Face ID**).
3. Nhấn nút **Chia sẻ (Share)** ở thanh dưới Safari → chọn **Thêm vào Màn hình chính (Add to Home Screen)** → **Thêm (Add)**.
4. Từ giờ chỉ cần mở icon **Antigravity** ngoài màn hình chính như một ứng dụng iOS độc lập!

---

## Bước 3: Đăng nhập tài khoản Google Antigravity trên iPhone

1. Trong giao diện Antigravity, bấm **Sign in with Google**.
2. Hộp thoại **Đăng nhập Google Antigravity** sẽ tự bật lên:
   - Bấm **Mở trang đăng nhập Google** → đăng nhập tài khoản Google của bạn trên Safari.
   - Sau khi đăng nhập xong, Safari sẽ chuyển sang link `http://localhost:xxxxx/...` và báo *không thể kết nối tới máy chủ* — **đây là điều bình thường** vì Antigravity Core nằm trên VPS chứ không phải trên iPhone.
   - Bấm vào thanh địa chỉ Safari → **Sao chép (Copy)** toàn bộ URL `http://localhost:...` đó.
   - Quay lại app Antigravity, **Dán (Paste)** vào ô nhập rồi bấm **Hoàn tất đăng nhập**.
3. Phiên đăng nhập Google được lưu bền vững trong Docker volume `agy_data` (`/data/.gemini`), nên bạn chỉ cần làm bước này **một lần duy nhất**!

---

## Chạy trực tiếp trên Linux ARM64 không cần Docker (Tùy chọn)

```bash
# Yêu cầu: Node.js 20+, python3, bash, tar, xz-utils
cd antigravity-android
bash web/build.sh
AGY_DATA_DIR="$HOME/antigravity-cloud-data" \
AGY_PASSWORD="MatKhauManhCuaBan123!" \
PORT=8080 \
node cloud/server.mjs
```

## Cấu trúc thư mục `cloud/`
- [server.mjs](server.mjs): Node.js 20+ Gateway + Core Process Supervisor + ConnectRPC/WebSocket Reverse Proxy + Auth + OAuth Callback Relay + `/proxy/<port>` Preview Tunnel (không phụ thuộc thư viện npm ngoài).
- [public/ios-cloud-shim.js](public/ios-cloud-shim.js): Lớp cầu nối thay thế `AndroidBridge` bằng hành vi chuẩn Safari iOS / PWA.
- [public/manifest.json](public/manifest.json) & [public/sw.js](public/sw.js): Manifest & Service Worker tối ưu cho iOS PWA.
- [public/login.html](public/login.html): Màn hình đăng nhập bảo vệ Gateway.
- [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), [Caddyfile](Caddyfile), [entrypoint.sh](entrypoint.sh): Đóng gói & triển khai nhanh lên mọi VPS ARM64.
