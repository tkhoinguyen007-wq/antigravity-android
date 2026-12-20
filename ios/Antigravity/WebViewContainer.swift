import SwiftUI
import WebKit

struct WebViewContainer: UIViewRepresentable {
    @ObservedObject var store: WebViewStore
    let url: URL
    let onThreeFingerTap: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onThreeFingerTap: onThreeFingerTap)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = store
        webView.uiDelegate = store
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11/255, green: 14/255, blue: 23/255, alpha: 1)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false

        let threeFingerTap = UITapGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleThreeFingerTap)
        )
        threeFingerTap.numberOfTouchesRequired = 3
        webView.addGestureRecognizer(threeFingerTap)

        store.attach(webView)
        store.load(url: url)
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.onThreeFingerTap = onThreeFingerTap
    }

    final class Coordinator: NSObject {
        var onThreeFingerTap: () -> Void

        init(onThreeFingerTap: @escaping () -> Void) {
            self.onThreeFingerTap = onThreeFingerTap
        }

        @objc func handleThreeFingerTap() {
            onThreeFingerTap()
        }
    }
}
