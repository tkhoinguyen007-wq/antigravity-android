import SwiftUI

struct SettingsSheet: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var webStore: WebViewStore
    @Environment(\.dismiss) private var dismiss

    @State private var draftURL: String = ""
    @State private var cacheCleared: Bool = false

    var body: some View {
        NavigationStack {
            Form {
                Section(header: Text("Máy chủ Antigravity Cloud"), footer: Text("Mặc định dùng địa chỉ Tailscale HTTPS của bạn. Chạm 3 ngón tay vào màn hình bất cứ lúc nào để mở lại bảng cài đặt này.")) {
                    TextField("https://antigravity-cloud.tail....ts.net/", text: $draftURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    Button {
                        settings.serverURL = draftURL.trimmingCharacters(in: .whitespacesAndNewlines)
                        if let url = settings.normalizedURL {
                            webStore.load(url: url)
                            dismiss()
                        }
                    } label: {
                        Label("Lưu & Kết nối lại", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .disabled(draftURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                Section(header: Text("Thao tác nhanh")) {
                    Button {
                        webStore.reload()
                        dismiss()
                    } label: {
                        Label("Tải lại giao diện", systemImage: "arrow.clockwise")
                    }

                    Button {
                        dismiss()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                            webStore.openOAuthHelper()
                        }
                    } label: {
                        Label("Mở hộp thoại dán link Google OAuth", systemImage: "key.fill")
                    }

                    if let tsURL = URL(string: "tailscale://"), UIApplication.shared.canOpenURL(tsURL) {
                        Button {
                            UIApplication.shared.open(tsURL)
                        } label: {
                            Label("Mở ứng dụng Tailscale", systemImage: "network")
                        }
                    }
                }

                Section(header: Text("Tùy chọn iPhone")) {
                    Toggle("Giữ màn hình luôn sáng", isOn: $settings.keepScreenAwake)
                        .onChange(of: settings.keepScreenAwake) { _ in
                            settings.applyIdleTimer()
                        }

                    Toggle("Khóa app bằng Face ID / Touch ID", isOn: $settings.biometricLockEnabled)

                    Toggle("Hiện nút cài đặt nổi trên góc", isOn: $settings.showFloatingButton)
                }

                Section(header: Text("Bảo trì")) {
                    Button(role: .destructive) {
                        webStore.clearCache {
                            cacheCleared = true
                            webStore.reload()
                        }
                    } label: {
                        Label(cacheCleared ? "Đã xóa cache!" : "Xóa bộ nhớ đệm (Cache)", systemImage: "trash")
                    }
                }
            }
            .navigationTitle("Antigravity iOS")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Xong") { dismiss() }
                }
            }
            .onAppear {
                draftURL = settings.serverURL
            }
        }
    }
}
