import SwiftUI

@MainActor
final class AppSettings: ObservableObject {
    static let defaultServerURL = "https://antigravity-cloud.tail9ac5b6.ts.net/"

    @AppStorage("agy_server_url") var serverURL: String = AppSettings.defaultServerURL
    @AppStorage("agy_keep_awake") var keepScreenAwake: Bool = false
    @AppStorage("agy_biometric_lock") var biometricLockEnabled: Bool = false
    @AppStorage("agy_show_floating_btn") var showFloatingButton: Bool = true

    var normalizedURL: URL? {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            return URL(string: trimmed)
        }
        return URL(string: "https://" + trimmed)
    }

    func applyIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled = keepScreenAwake
    }
}
