import LocalAuthentication
import SwiftUI

struct ContentView: View {
    @StateObject private var settings = AppSettings()
    @StateObject private var webStore = WebViewStore()
    @Environment(\.scenePhase) private var scenePhase

    @State private var showSettings: Bool = false
    @State private var isUnlocked: Bool = false
    @State private var authError: String? = nil
    @State private var buttonOffsetY: CGFloat = 0
    @GestureState private var dragOffsetY: CGFloat = 0

    var body: some View {
        ZStack {
            Color(red: 11/255, green: 14/255, blue: 23/255)
                .ignoresSafeArea()

            if let targetURL = settings.normalizedURL {
                WebViewContainer(
                    store: webStore,
                    url: targetURL,
                    onThreeFingerTap: { showSettings = true }
                )
                .ignoresSafeArea()
            } else {
                emptyServerView
            }

            if webStore.isLoading && webStore.progress < 1.0 && webStore.loadError == nil {
                VStack {
                    ProgressView(value: max(0.1, webStore.progress))
                        .progressViewStyle(.linear)
                        .tint(Color(red: 56/255, green: 189/255, blue: 248/255))
                    Spacer()
                }
            }

            if let errorMessage = webStore.loadError {
                offlineOverlay(message: errorMessage)
            }

            if settings.showFloatingButton && webStore.loadError == nil {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        Button {
                            showSettings = true
                        } label: {
                            Image(systemName: "slider.horizontal.3")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.75))
                                .frame(width: 30, height: 42)
                                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(.white.opacity(0.14), lineWidth: 1)
                                )
                        }
                        .offset(y: buttonOffsetY + dragOffsetY)
                        .gesture(
                            DragGesture()
                                .updating($dragOffsetY) { value, state, _ in
                                    state = value.translation.height
                                }
                                .onEnded { value in
                                    buttonOffsetY = min(max(buttonOffsetY + value.translation.height, -240), 200)
                                }
                        )
                        .padding(.trailing, 4)
                    }
                    Spacer()
                }
            }

            if settings.biometricLockEnabled && !isUnlocked {
                biometricLockOverlay
            }
        }
        .preferredColorScheme(.dark)
        .sheet(isPresented: $showSettings) {
            SettingsSheet(settings: settings, webStore: webStore)
        }
        .onAppear {
            settings.applyIdleTimer()
            if settings.biometricLockEnabled {
                authenticateBiometrics()
            } else {
                isUnlocked = true
            }
        }
        .onChange(of: scenePhase) { phase in
            if phase == .active {
                settings.applyIdleTimer()
                webStore.dispatchHostResume()
                if settings.biometricLockEnabled && !isUnlocked {
                    authenticateBiometrics()
                }
            } else if phase == .background && settings.biometricLockEnabled {
                isUnlocked = false
            }
        }
    }

    private var emptyServerView: some View {
        VStack(spacing: 16) {
            Image(systemName: "server.rack")
                .font(.system(size: 44))
                .foregroundStyle(.cyan)
            Text("Chưa có địa chỉ máy chủ")
                .font(.headline)
                .foregroundStyle(.white)
            Button("Cài đặt Server") { showSettings = true }
                .buttonStyle(.borderedProminent)
        }
        .padding()
    }

    private func offlineOverlay(message: String) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 44))
                .foregroundStyle(.cyan)
            Text("Không kết nối được Antigravity Cloud")
                .font(.title3.bold())
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
            Text("Hãy kiểm tra bạn đã bật kết nối trong ứng dụng Tailscale trên iPhone chưa.\n\nChi tiết: \(message)")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal)

            HStack(spacing: 12) {
                if let tsURL = URL(string: "tailscale://"), UIApplication.shared.canOpenURL(tsURL) {
                    Button {
                        UIApplication.shared.open(tsURL)
                    } label: {
                        Label("Mở Tailscale", systemImage: "network")
                    }
                    .buttonStyle(.bordered)
                }

                Button {
                    webStore.reload()
                } label: {
                    Label("Thử lại", systemImage: "arrow.clockwise")
                }
                .buttonStyle(.borderedProminent)
            }

            Button("Đổi địa chỉ Server") { showSettings = true }
                .font(.footnote)
                .foregroundStyle(.cyan)
                .padding(.top, 4)
        }
        .padding(24)
        .frame(maxWidth: 360)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .padding()
    }

    private var biometricLockOverlay: some View {
        ZStack {
            Color(red: 11/255, green: 14/255, blue: 23/255).ignoresSafeArea()
            VStack(spacing: 18) {
                Image(systemName: "faceid")
                    .font(.system(size: 48))
                    .foregroundStyle(.cyan)
                Text("Antigravity đang khóa")
                    .font(.title3.bold())
                    .foregroundStyle(.white)
                if let authError {
                    Text(authError)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                Button("Mở khóa bằng Face ID") {
                    authenticateBiometrics()
                }
                .buttonStyle(.borderedProminent)
            }
            .padding()
        }
    }

    private func authenticateBiometrics() {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            isUnlocked = true
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Mở khóa Antigravity") { success, err in
            Task { @MainActor in
                if success {
                    self.isUnlocked = true
                    self.authError = nil
                } else {
                    self.authError = err?.localizedDescription
                }
            }
        }
    }
}
