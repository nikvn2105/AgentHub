import SwiftUI
import WebKit

private let defaultServerURL = "https://djnik.tailfa060c.ts.net"

@main
struct AgentHubApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
        }
    }
}

struct ContentView: View {
    @AppStorage("agenthub_server_url") private var serverURL: String = defaultServerURL
    @State private var reloadToken = UUID()
    @State private var loadError: String? = nil
    @State private var isLoading: Bool = true
    @State private var showServerSheet: Bool = false
    @State private var draftURL: String = ""

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color(red: 9.0/255.0, green: 13.0/255.0, blue: 22.0/255.0)
                .ignoresSafeArea()

            AgentHubWebView(
                urlString: serverURL,
                reloadToken: reloadToken,
                isLoading: $isLoading,
                loadError: $loadError
            )
            .ignoresSafeArea(.container, edges: .bottom)

            if let errorText = loadError {
                VStack(spacing: 16) {
                    Image(systemName: "wifi.exclamationmark")
                        .font(.system(size: 42))
                        .foregroundColor(.orange)
                    Text("Không thể kết nối AgentHub")
                        .font(.headline)
                        .foregroundColor(.white)
                    Text(serverURL)
                        .font(.caption.monospaced())
                        .foregroundColor(.gray)
                        .multilineTextAlignment(.center)
                    Text(errorText)
                        .font(.caption)
                        .foregroundColor(.orange.opacity(0.9))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal)

                    HStack(spacing: 12) {
                        Button("Thử lại") {
                            loadError = nil
                            reloadToken = UUID()
                        }
                        .buttonStyle(.borderedProminent)

                        Button("Đổi Server") {
                            draftURL = serverURL
                            showServerSheet = true
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(red: 9.0/255.0, green: 13.0/255.0, blue: 22.0/255.0))
            }

            // Subtle floating server settings button (long-press or tap when needed)
            Button {
                draftURL = serverURL
                showServerSheet = true
            } label: {
                Image(systemName: "server.rack")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(.white.opacity(0.65))
                    .padding(7)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .padding(.top, 6)
            .padding(.trailing, 8)
            .opacity(loadError == nil ? 0.55 : 0)
        }
        .sheet(isPresented: $showServerSheet) {
            NavigationStack {
                Form {
                    Section("Địa chỉ AgentHub Daemon") {
                        TextField("https://djnik.tailfa060c.ts.net", text: $draftURL)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.system(.body, design: .monospaced))
                    }
                    Section {
                        Button("Dùng mặc định (Tailscale Funnel)") {
                            draftURL = defaultServerURL
                        }
                    }
                }
                .navigationTitle("Cấu hình Server")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Hủy") { showServerSheet = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Lưu & Tải lại") {
                            let cleaned = draftURL.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !cleaned.isEmpty {
                                serverURL = cleaned
                                loadError = nil
                                reloadToken = UUID()
                            }
                            showServerSheet = false
                        }
                    }
                }
            }
            .preferredColorScheme(.dark)
        }
    }
}

struct AgentHubWebView: UIViewRepresentable {
    let urlString: String
    let reloadToken: UUID
    @Binding var isLoading: Bool
    @Binding var loadError: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 9.0/255.0, green: 13.0/255.0, blue: 22.0/255.0, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor

        let refresh = UIRefreshControl()
        refresh.tintColor = .systemBlue
        refresh.addTarget(context.coordinator, action: #selector(Coordinator.handleRefresh(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh

        context.coordinator.webView = webView
        context.coordinator.load(urlString: urlString)
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        if context.coordinator.lastReloadToken != reloadToken || context.coordinator.lastURLString != urlString {
            context.coordinator.lastReloadToken = reloadToken
            context.coordinator.load(urlString: urlString)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: AgentHubWebView
        weak var webView: WKWebView?
        var lastReloadToken: UUID
        var lastURLString: String = ""

        init(_ parent: AgentHubWebView) {
            self.parent = parent
            self.lastReloadToken = parent.reloadToken
        }

        func load(urlString: String) {
            lastURLString = urlString
            guard let url = URL(string: urlString) else {
                DispatchQueue.main.async {
                    self.parent.loadError = "URL không hợp lệ: \(urlString)"
                    self.parent.isLoading = false
                }
                return
            }
            let req = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 20)
            webView?.load(req)
        }

        @objc func handleRefresh(_ sender: UIRefreshControl) {
            webView?.reload()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                sender.endRefreshing()
            }
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.parent.isLoading = true
                self.parent.loadError = nil
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.parent.isLoading = false
                self.parent.loadError = nil
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            handleError(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            handleError(error)
        }

        private func handleError(_ error: Error) {
            let nsErr = error as NSError
            if nsErr.code == NSURLErrorCancelled { return }
            DispatchQueue.main.async {
                self.parent.isLoading = false
                self.parent.loadError = error.localizedDescription
            }
        }

        // Support window.alert / window.confirm / window.prompt (used for Shell PIN unlock)
        private func topViewController() -> UIViewController? {
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                  let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
                return nil
            }
            var top = root
            while let presented = top.presentedViewController {
                top = presented
            }
            return top
        }

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            guard let vc = topViewController() else { completionHandler(); return }
            let alert = UIAlertController(title: "AgentHub", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            vc.present(alert, animated: true)
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            guard let vc = topViewController() else { completionHandler(false); return }
            let alert = UIAlertController(title: "AgentHub", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "Đồng ý", style: .default) { _ in completionHandler(true) })
            vc.present(alert, animated: true)
        }

        func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
            guard let vc = topViewController() else { completionHandler(nil); return }
            let alert = UIAlertController(title: "AgentHub", message: prompt, preferredStyle: .alert)
            alert.addTextField { tf in
                tf.text = defaultText
                if prompt.lowercased().contains("pin") {
                    tf.isSecureTextEntry = true
                    tf.keyboardType = .numberPad
                }
            }
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "Xác nhận", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            vc.present(alert, animated: true)
        }
    }
}
