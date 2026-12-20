import Foundation
import UIKit
@preconcurrency import WebKit

@MainActor
final class WebViewStore: NSObject, ObservableObject {
    weak var webView: WKWebView?

    @Published var isLoading: Bool = true
    @Published var progress: Double = 0
    @Published var loadError: String? = nil
    @Published var currentURL: URL? = nil

    private var progressObservation: NSKeyValueObservation?
    private var lastLoadedURLString: String = ""

    func attach(_ webView: WKWebView) {
        self.webView = webView
        progressObservation?.invalidate()
        progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
            Task { @MainActor in
                self?.progress = wv.estimatedProgress
            }
        }
    }

    func loadIfNeeded(url: URL) {
        let str = url.absoluteString
        if lastLoadedURLString == str && webView?.url != nil && loadError == nil {
            return
        }
        load(url: url)
    }

    func load(url: URL) {
        lastLoadedURLString = url.absoluteString
        loadError = nil
        isLoading = true
        let request = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 25)
        webView?.load(request)
    }

    func reload() {
        loadError = nil
        isLoading = true
        if let webView = webView, webView.url != nil {
            webView.reload()
        } else if let url = URL(string: lastLoadedURLString) {
            load(url: url)
        }
    }

    func dispatchHostResume() {
        let js = "window.dispatchEvent(new CustomEvent('agy:host-resume',{detail:{source:'ios-native'}}));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func openOAuthHelper() {
        let js = "if(typeof window.__agyOpenOAuthHelper==='function'){window.__agyOpenOAuthHelper();}"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func clearCache(completion: @escaping () -> Void) {
        let types: Set<String> = [
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache,
            WKWebsiteDataTypeFetchCache,
            WKWebsiteDataTypeOfflineWebApplicationCache
        ]
        WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) {
            Task { @MainActor in
                completion()
            }
        }
    }

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let keyWindow = scenes.flatMap { $0.windows }.first(where: { $0.isKeyWindow })
        var top = keyWindow?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }

    nonisolated private func isExternalAuthURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        if host == "accounts.google.com" || host.hasSuffix(".accounts.google.com") || host == "oauth2.googleapis.com" {
            return true
        }
        if (host == "google.com" || host.hasSuffix(".google.com")) && url.path.contains("/o/oauth2") {
            return true
        }
        return false
    }
}

extension WebViewStore: WKNavigationDelegate {
    nonisolated func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        Task { @MainActor in
            self.isLoading = true
            self.loadError = nil
        }
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in
            self.isLoading = false
            self.loadError = nil
            self.currentURL = webView.url
        }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error)
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error)
    }

    nonisolated private func handleLoadError(_ error: Error) {
        let nsErr = error as NSError
        // Ignore benign cancellation errors (e.g., redirect / fast navigation)
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        if nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 {
            return
        }
        Task { @MainActor in
            self.isLoading = false
            self.loadError = error.localizedDescription
        }
    }

    nonisolated func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = url.scheme?.lowercased() ?? ""
        if scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data" {
            DispatchQueue.main.async {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }

        if isExternalAuthURL(url) || navigationAction.targetFrame == nil {
            DispatchQueue.main.async {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.allow)
    }
}

extension WebViewStore: WKUIDelegate {
    nonisolated func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            Task { @MainActor in
                UIApplication.shared.open(url)
            }
        }
        return nil
    }

    nonisolated func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.grant)
    }

    nonisolated func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        Task { @MainActor in
            guard let vc = self.topViewController() else {
                completionHandler()
                return
            }
            let alert = UIAlertController(title: "Antigravity", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            vc.present(alert, animated: true)
        }
    }

    nonisolated func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        Task { @MainActor in
            guard let vc = self.topViewController() else {
                completionHandler(false)
                return
            }
            let alert = UIAlertController(title: "Antigravity", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "Đồng ý", style: .default) { _ in completionHandler(true) })
            vc.present(alert, animated: true)
        }
    }

    nonisolated func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        Task { @MainActor in
            guard let vc = self.topViewController() else {
                completionHandler(nil)
                return
            }
            let alert = UIAlertController(title: "Antigravity", message: prompt, preferredStyle: .alert)
            alert.addTextField { tf in tf.text = defaultText }
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            vc.present(alert, animated: true)
        }
    }
}
