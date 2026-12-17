import BackgroundTasks
import SwiftUI
import UserNotifications
import WebKit

private let defaultServerURL = "https://djnik.tailfa060c.ts.net"
private let bgRefreshTaskId = "com.agenthub.mobile.refresh"
private let kServerUrlKey = "agenthub_server_url"
private let kRemoteTokenKey = "agenthub_remote_token_native"
private let kNotifiedIdsKey = "agenthub_notified_event_ids"

/// Manages native iOS UNUserNotificationCenter local notifications & BGAppRefresh background polling.
/// Works with any personal Apple signing certificate (no paid APNs entitlement required).
final class AgentHubNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AgentHubNotificationManager()

    private override init() {
        super.init()
    }

    func configure() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
    }

    func requestPermission(completion: ((Bool) -> Void)? = nil) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            DispatchQueue.main.async {
                completion?(granted)
            }
        }
    }

    func clearBadge() {
        UNUserNotificationCenter.current().setBadgeCount(0) { _ in }
    }

    func postNotification(title: String, body: String, id: String? = nil) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default

        let identifier = (id?.isEmpty == false ? id! : UUID().uuidString)
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 0.2, repeats: false)
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
        UNUserNotificationCenter.current().add(req) { _ in }
    }

    func syncAuth(serverUrl: String?, token: String?) {
        let defaults = UserDefaults.standard
        if let url = serverUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty {
            defaults.set(url, forKey: kServerUrlKey)
        }
        if let tok = token?.trimmingCharacters(in: .whitespacesAndNewlines), !tok.isEmpty {
            defaults.set(tok, forKey: kRemoteTokenKey)
        }
    }

    func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: bgRefreshTaskId)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // Ignored on simulator or when Background App Refresh is disabled in iOS Settings
        }
    }

    func handleBackgroundRefresh(task: BGAppRefreshTask) {
        scheduleBackgroundRefresh()

        let defaults = UserDefaults.standard
        let baseUrl = (defaults.string(forKey: kServerUrlKey) ?? defaultServerURL)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        guard let token = defaults.string(forKey: kRemoteTokenKey),
              !token.isEmpty,
              let url = URL(string: "\(baseUrl)/api/state") else {
            task.setTaskCompleted(success: true)
            return
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let dataTask = URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            defer { task.setTaskCompleted(success: true) }
            guard let self = self,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return
            }

            var seen = Set(defaults.stringArray(forKey: kNotifiedIdsKey) ?? [])
            var changed = false

            if let approvals = json["approvals"] as? [[String: Any]] {
                for apr in approvals {
                    guard let id = apr["id"] as? String,
                          let status = apr["status"] as? String,
                          status == "pending" else { continue }
                    let key = "apr:\(id)"
                    if !seen.contains(key) {
                        seen.insert(key)
                        changed = true
                        let title = (apr["title"] as? String) ?? "Có yêu cầu cần duyệt"
                        let summary = (apr["summary"] as? String) ?? "Mở AgentHub để xem chi tiết."
                        self.postNotification(title: "AgentHub — Cần duyệt", body: "\(title)\n\(summary)", id: key)
                    }
                }
            }

            if let tasks = json["tasks"] as? [[String: Any]] {
                let recentCutoff = Date().addingTimeInterval(-30 * 60)
                let isoFmt = ISO8601DateFormatter()
                isoFmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let isoFmtBasic = ISO8601DateFormatter()

                for item in tasks.prefix(10) {
                    guard let id = item["id"] as? String,
                          !id.hasPrefix("lead_chat_"),
                          let status = item["status"] as? String,
                          status == "completed" || status == "failed" else { continue }
                    if let updatedStr = (item["completedAt"] as? String) ?? (item["updatedAt"] as? String) {
                        let dt = isoFmt.date(from: updatedStr) ?? isoFmtBasic.date(from: updatedStr)
                        if let dt = dt, dt < recentCutoff { continue }
                    }
                    let key = "task:\(id):\(status)"
                    if !seen.contains(key) {
                        seen.insert(key)
                        changed = true
                        let title = (item["title"] as? String) ?? id
                        let agent = (item["executorAgentId"] as? String) ?? "Executor"
                        let prefix = status == "completed" ? "Hoàn tất" : "Gặp lỗi"
                        self.postNotification(
                            title: "AgentHub — \(prefix) (\(agent))",
                            body: title,
                            id: key
                        )
                    }
                }
            }

            if changed {
                let trimmed = Array(seen.suffix(120))
                defaults.set(trimmed, forKey: kNotifiedIdsKey)
            }
        }

        task.expirationHandler = {
            dataTask.cancel()
        }
        dataTask.resume()
    }

    // Always display banner + play sound even when AgentHub is in the foreground
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound, .badge])
    }
}

@main
struct AgentHubApp: App {
    @Environment(\.scenePhase) private var scenePhase

    init() {
        AgentHubNotificationManager.shared.configure()
        BGTaskScheduler.shared.register(forTaskWithIdentifier: bgRefreshTaskId, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            AgentHubNotificationManager.shared.handleBackgroundRefresh(task: refreshTask)
        }
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
        }
        .onChange(of: scenePhase) { newPhase in
            if newPhase == .active {
                AgentHubNotificationManager.shared.clearBadge()
            } else if newPhase == .background {
                AgentHubNotificationManager.shared.scheduleBackgroundRefresh()
            }
        }
    }
}

struct ContentView: View {
    @AppStorage(kServerUrlKey) private var serverURL: String = defaultServerURL
    @State private var reloadToken = UUID()
    @State private var loadError: String? = nil
    @State private var isLoading: Bool = true
    @State private var showServerSheet: Bool = false
    @State private var draftURL: String = ""

    private let bgColor = Color(red: 11.0/255.0, green: 13.0/255.0, blue: 18.0/255.0)

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            bgColor.ignoresSafeArea()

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
                .background(bgColor)
            }

            // Subtle server settings button tucked above bottom nav left edge (never overlaps header Kill Switch)
            Button {
                draftURL = serverURL
                showServerSheet = true
            } label: {
                Image(systemName: "server.rack")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(.white.opacity(0.6))
                    .padding(6)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .padding(.leading, 10)
            .padding(.bottom, 64)
            .opacity(loadError == nil ? 0.35 : 0)
        }
        .onAppear {
            AgentHubNotificationManager.shared.requestPermission()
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
                        Button("Gửi thử thông báo iOS") {
                            AgentHubNotificationManager.shared.requestPermission { granted in
                                if granted {
                                    AgentHubNotificationManager.shared.postNotification(
                                        title: "AgentHub iOS",
                                        body: "Thông báo trực tiếp từ app iOS đang hoạt động tốt!"
                                    )
                                }
                            }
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

        // Inject native iOS bridge flag + message handler for direct UNUserNotificationCenter alerts
        let userContent = WKUserContentController()
        let flagScript = WKUserScript(
            source: "window.__AGENTHUB_IOS_NATIVE__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(flagScript)
        userContent.add(context.coordinator, name: "agenthubNative")
        config.userContentController = userContent

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11.0/255.0, green: 13.0/255.0, blue: 18.0/255.0, alpha: 1.0)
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

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: AgentHubWebView
        weak var webView: WKWebView?
        var lastReloadToken: UUID
        var lastURLString: String = ""

        init(_ parent: AgentHubWebView) {
            self.parent = parent
            self.lastReloadToken = parent.reloadToken
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "agenthubNative",
                  let payload = message.body as? [String: Any],
                  let action = payload["action"] as? String else {
                return
            }

            switch action {
            case "requestPermission":
                AgentHubNotificationManager.shared.requestPermission { [weak self] granted in
                    let js = "window.__agenthubIosNotifyPermission && window.__agenthubIosNotifyPermission(\(granted ? "true" : "false"));"
                    self?.webView?.evaluateJavaScript(js, completionHandler: nil)
                }
            case "notify":
                let title = (payload["title"] as? String) ?? "AgentHub"
                let body = (payload["body"] as? String) ?? ""
                let id = payload["id"] as? String
                AgentHubNotificationManager.shared.postNotification(title: title, body: body, id: id)
            case "syncAuth":
                let serverUrl = payload["serverUrl"] as? String
                let token = payload["token"] as? String
                AgentHubNotificationManager.shared.syncAuth(serverUrl: serverUrl, token: token)
            case "clearBadge":
                AgentHubNotificationManager.shared.clearBadge()
            default:
                break
            }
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
                tf.isSecureTextEntry = prompt.lowercased().contains("pin")
            }
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "Xác nhận", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            vc.present(alert, animated: true)
        }
    }
}
