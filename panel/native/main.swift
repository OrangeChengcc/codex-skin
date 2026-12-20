import Cocoa
import WebKit

private let panelURL = URL(string: "http://127.0.0.1:9342/?native=1")!

final class DragView: NSView {
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }

    override var mouseDownCanMoveWindow: Bool { true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate {
    private let frameDefaultsKey = "CodexSkinPanelFrame"
    private var window: NSPanel!
    private var webView: WKWebView!
    private var retryItem: DispatchWorkItem?
    private var retryToken = 0
    private var serviceProcess: Process?
    private var codexLaunchProcess: Process?
    private var showingOffline = false
    private var autoStartOnLaunch = true
    private var isTerminating = false
    private var serviceConnected = false
    private var healthFailures = 0
    private var healthTimer: Timer?
    private var statusItem: NSStatusItem!
    private var statusMenu: NSMenu!
    private enum ServiceCheck {
        case current
        case unavailable
        case stale
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        buildMenu()
        buildStatusItem()
        buildPanel()
        loadPanel()
        showPanel()
        startServiceMonitor()
    }

    private func buildPanel() {
        let configuration = WKWebViewConfiguration()
        configuration.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 12.0, *) {
            webView.underPageBackgroundColor = NSColor(calibratedRed: 0.02, green: 0.027, blue: 0.047, alpha: 1)
        }

        window = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 1040, height: 760),
            styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Codex Skin"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.backgroundColor = NSColor(calibratedRed: 0.02, green: 0.027, blue: 0.047, alpha: 1)
        window.minSize = NSSize(width: 820, height: 620)
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.managed, .moveToActiveSpace]
        window.delegate = self

        let contentFrame = window.contentRect(forFrameRect: window.frame)
        let container = NSView(frame: NSRect(origin: .zero, size: contentFrame.size))
        container.autoresizingMask = [.width, .height]
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)

        let dragView = DragView(
            frame: NSRect(
                x: 0,
                y: max(0, container.bounds.height - 70),
                width: max(0, container.bounds.width - 260),
                height: 70
            )
        )
        dragView.autoresizingMask = [.width, .minYMargin]
        container.addSubview(dragView)

        window.contentView = container

        if let saved = UserDefaults.standard.string(forKey: frameDefaultsKey) {
            let frame = NSRectFromString(saved)
            let isOnScreen = NSScreen.screens.contains { $0.visibleFrame.intersects(frame) }
            if frame.width >= 820, frame.height >= 620, isOnScreen {
                window.setFrame(frame, display: false)
            } else {
                window.setFrame(defaultPanelFrame(), display: false)
            }
        } else {
            window.setFrame(defaultPanelFrame(), display: false)
        }
    }

    private func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "sparkles", accessibilityDescription: "Codex Skin")
            button.image?.isTemplate = true
            button.toolTip = "Codex Skin"
            button.target = self
            button.action = #selector(statusItemClicked(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        statusMenu = NSMenu()
        let panelItem = NSMenuItem(title: "打开控制面板", action: #selector(showPanelAction), keyEquivalent: "")
        panelItem.target = self
        statusMenu.addItem(panelItem)

        let codexItem = NSMenuItem(title: "以调试模式打开 Codex", action: #selector(launchCodexDebug), keyEquivalent: "")
        codexItem.target = self
        statusMenu.addItem(codexItem)

        statusMenu.addItem(.separator())
        let quitItem = NSMenuItem(title: "退出 Codex Skin", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        statusMenu.addItem(quitItem)
    }

    @objc private func statusItemClicked(_ sender: Any?) {
        if NSApp.currentEvent?.type == .rightMouseUp {
            showStatusMenu()
        } else {
            togglePanel()
        }
    }

    private func showStatusMenu() {
        guard let button = statusItem.button else { return }
        statusMenu.popUp(
            positioning: nil,
            at: NSPoint(x: 0, y: button.bounds.height + 4),
            in: button
        )
    }

    @objc private func showPanelAction() {
        showPanel()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !isTerminating else { return .terminateNow }
        isTerminating = true
        stopService {
            DispatchQueue.main.async {
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    private func stopService(_ completion: @escaping () -> Void) {
        let project = projectDirectory()
        let script = project.appendingPathComponent("stop.command")
        guard FileManager.default.isExecutableFile(atPath: script.path) else {
            completion()
            return
        }
        var finished = false
        let finish = {
            guard !finished else { return }
            finished = true
            DispatchQueue.main.async { completion() }
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = [script.path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { _ in finish() }
        do {
            try process.run()
        } catch {
            finish()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { finish() }
    }

    private func showPanel() {
        ensurePanelVisible()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func togglePanel() {
        if window.isVisible && window.isKeyWindow {
            window.orderOut(nil)
        } else {
            showPanel()
        }
    }

    private func defaultPanelFrame() -> NSRect {
        guard let screen = NSScreen.main else { return window.frame }
        let visible = screen.visibleFrame
        let size = window.frame.size
        let x = max(visible.minX + 12, visible.maxX - size.width - 16)
        let y = max(visible.minY + 12, visible.maxY - size.height - 12)
        return NSRect(origin: NSPoint(x: x, y: y), size: size)
    }

    private func ensurePanelVisible() {
        let frame = window.frame
        let isOnScreen = NSScreen.screens.contains { $0.visibleFrame.intersects(frame) }
        if !isOnScreen {
            window.setFrame(defaultPanelFrame(), display: false)
        }
    }

    func windowDidMove(_ notification: Notification) {
        UserDefaults.standard.set(NSStringFromRect(window.frame), forKey: frameDefaultsKey)
    }

    func windowDidResize(_ notification: Notification) {
        UserDefaults.standard.set(NSStringFromRect(window.frame), forKey: frameDefaultsKey)
    }

    private func buildMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(
            withTitle: "关于 Codex Skin",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Codex Skin", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Codex Skin", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel()
        return true
    }

    private func loadPanel() {
        showingOffline = false
        cancelScheduledRetry()
        checkServiceProject { [weak self] result in
            guard let self else { return }
            switch result {
            case .current:
                self.webView.load(URLRequest(url: panelURL))
            case .unavailable, .stale:
                self.startInjector()
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !showingOffline, webView.url?.host == "127.0.0.1" {
            serviceConnected = true
            healthFailures = 0
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !showingOffline else { return }
        let nsError = error as NSError
        guard nsError.domain != NSURLErrorDomain || nsError.code != NSURLErrorCancelled else { return }
        if autoStartOnLaunch {
            autoStartOnLaunch = false
            startInjector()
            return
        }
        showOffline("没有连上皮肤服务。点下面的按钮重新启动。")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showOffline("页面加载失败：\(error.localizedDescription)")
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, url.scheme == "codexskin" else {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        switch url.host {
        case "start":
            startInjector()
        case "launch-codex":
            launchCodexDebug()
        case "retry":
            loadPanel()
        default:
            loadPanel()
        }
    }

    private func startInjector() {
        if serviceProcess?.isRunning == true {
            showOffline("正在启动皮肤服务…", waiting: true)
            schedulePanelReload(attempt: 0)
            return
        }
        let project = projectDirectory()
        let script = project.appendingPathComponent("panel/start-injector.command")
        guard FileManager.default.isExecutableFile(atPath: script.path) else {
            showOffline("找不到启动脚本：\(script.path)")
            return
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = [script.path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async {
                guard let self else { return }
                self.serviceProcess = nil
                if finished.terminationStatus != 0 {
                    self.cancelScheduledRetry()
                    self.showOffline("皮肤服务没有启动。点“重试”再试一次，或查看 logs/injector.log。")
                }
            }
        }
        serviceProcess = process
        do {
            try process.run()
        } catch {
            serviceProcess = nil
            showOffline("启动失败：\(error.localizedDescription)")
            return
        }
        showOffline("正在启动皮肤服务…", waiting: true)
        schedulePanelReload(attempt: 0)
    }

    @objc private func launchCodexDebug() {
        showPanel()
        guard codexLaunchProcess?.isRunning != true else { return }
        let project = projectDirectory()
        let script = project.appendingPathComponent("panel/start-service.command")
        guard FileManager.default.isExecutableFile(atPath: script.path) else {
            return
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = [script.path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async {
                guard let self else { return }
                self.codexLaunchProcess = nil
                self.loadPanel()
                if finished.terminationStatus != 0 {
                    let alert = NSAlert()
                    alert.messageText = "无法以调试模式打开 Codex"
                    alert.informativeText = "请查看 logs/injector.log，或手动重启 Codex 后重试。"
                    alert.alertStyle = .warning
                    alert.runModal()
                } else {
                    self.window.orderOut(nil)
                }
            }
        }
        codexLaunchProcess = process
        do {
            try process.run()
        } catch {
            codexLaunchProcess = nil
            let alert = NSAlert()
            alert.messageText = "无法启动 Codex"
            alert.informativeText = error.localizedDescription
            alert.alertStyle = .warning
            alert.runModal()
        }
    }

    private func cancelScheduledRetry() {
        retryToken += 1
        retryItem?.cancel()
        retryItem = nil
    }

    private func schedulePanelReload(attempt: Int) {
        cancelScheduledRetry()
        let token = retryToken
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.serviceIsReady { ready in
                guard token == self.retryToken else { return }
                if ready {
                    self.loadPanel()
                } else if attempt < 80 {
                    self.schedulePanelReload(attempt: attempt + 1)
                } else {
                    self.showOffline("皮肤服务启动超时。请点重试，或查看 logs/injector.log。")
                }
            }
        }
        retryItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + (attempt == 0 ? 0.8 : 0.75), execute: item)
    }

    private func serviceIsReady(_ completion: @escaping (Bool) -> Void) {
        checkServiceProject { result in
            completion(result == .current)
        }
    }

    private func checkServiceProject(_ completion: @escaping (ServiceCheck) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:9342/api/state") else {
            completion(.unavailable)
            return
        }
        let expectedProject = canonicalPath(projectDirectory())
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 0.8
        configuration.timeoutIntervalForResource = 0.8
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: configuration)
        var request = URLRequest(url: url)
        request.timeoutInterval = 0.8
        request.cachePolicy = .reloadIgnoringLocalCacheData
        session.dataTask(with: request) { data, response, error in
            defer {
                session.finishTasksAndInvalidate()
            }
            guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
                  let data,
                  let json = try? JSONSerialization.jsonObject(with: data),
                  let object = json as? [String: Any] else {
                DispatchQueue.main.async { completion(.unavailable) }
                return
            }
            guard let projectDir = object["projectDir"] as? String else {
                DispatchQueue.main.async { completion(.stale) }
                return
            }
            let servedProject = URL(fileURLWithPath: projectDir)
            let result: ServiceCheck = self.canonicalPath(servedProject) == expectedProject ? .current : .stale
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    private func startServiceMonitor() {
        healthTimer?.invalidate()
        let timer = Timer(timeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.checkServiceHealth()
        }
        RunLoop.main.add(timer, forMode: .common)
        healthTimer = timer
    }

    private func checkServiceHealth() {
        guard !isTerminating,
              serviceConnected,
              !showingOffline,
              serviceProcess?.isRunning != true else { return }
        serviceIsReady { [weak self] ready in
            guard let self, !self.isTerminating else { return }
            if ready {
                self.healthFailures = 0
                return
            }
            self.healthFailures += 1
            guard self.healthFailures >= 2 else { return }
            self.isTerminating = true
            self.healthTimer?.invalidate()
            NSApp.terminate(nil)
        }
    }

    private func projectDirectory() -> URL {
        let bundleParent = Bundle.main.bundleURL.deletingLastPathComponent()
        if looksLikeProject(bundleParent) {
            return bundleParent
        }
        if let resource = Bundle.main.resourceURL?.appendingPathComponent("project-path.txt"),
           let text = try? String(contentsOf: resource, encoding: .utf8) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let configured = URL(fileURLWithPath: trimmed)
                if looksLikeProject(configured) {
                    return configured
                }
            }
        }
        return bundleParent
    }

    private func canonicalPath(_ directory: URL) -> String {
        directory.standardizedFileURL.resolvingSymlinksInPath().path
    }

    private func looksLikeProject(_ directory: URL) -> Bool {
        let fileManager = FileManager.default
        return fileManager.fileExists(atPath: directory.appendingPathComponent("injector.mjs").path)
            && fileManager.fileExists(atPath: directory.appendingPathComponent("launch.command").path)
    }

    private func showOffline(_ message: String, waiting: Bool = false) {
        showingOffline = true
        if !waiting {
            cancelScheduledRetry()
        }
        let title = waiting ? "正在连接" : "皮肤服务未启动"
        let actions = waiting
            ? "<div class=\"spin\"></div>"
            : "<div class=\"row\"><a href=\"codexskin://retry\">重试</a><a class=\"primary\" href=\"codexskin://start\">启动皮肤服务</a><a href=\"codexskin://launch-codex\">以调试模式打开 Codex</a></div>"
        let html = """
        <!doctype html>
        <html lang="zh-CN"><head><meta charset="utf-8">
        <style>
          :root { color-scheme: dark; }
          * { box-sizing: border-box; }
          body {
            margin: 0; min-height: 100vh; display: grid; place-items: center;
            background:
              radial-gradient(700px 420px at 20% -10%, rgba(90,140,255,.2), transparent 65%),
              radial-gradient(700px 420px at 90% 10%, rgba(167,139,250,.14), transparent 65%),
              #05070c;
            color: #eef2f8; font-family: -apple-system, "PingFang SC", sans-serif;
            -webkit-font-smoothing: antialiased;
          }
          .card {
            width: min(440px, 82vw); padding: 30px 30px 26px; text-align: center;
            border: 1px solid rgba(255,255,255,.09); border-radius: 20px;
            background: rgba(255,255,255,.04); backdrop-filter: blur(24px);
            box-shadow: 0 30px 80px rgba(0,0,0,.45);
          }
          .mark {
            width: 46px; height: 46px; margin: 0 auto 17px; display: grid; place-items: center;
            border-radius: 14px; font-size: 21px; color: #071018;
            background: linear-gradient(135deg, #8ad8ff, #a78bfa);
            box-shadow: 0 12px 34px rgba(120,170,255,.28);
          }
          h1 { margin: 0 0 9px; font-size: 17px; font-weight: 640; }
          p { margin: 0 0 22px; font-size: 12.5px; line-height: 1.65; color: #8d97a8; }
          .row { display: flex; justify-content: center; gap: 10px; }
          a {
            display: inline-block; padding: 9px 15px; border-radius: 9px; text-decoration: none;
            font-size: 12px; color: #dbe6f7; border: 1px solid rgba(255,255,255,.12);
            background: rgba(255,255,255,.045);
          }
          a.primary { color: #071018; border: 0; background: linear-gradient(135deg, #8ad8ff, #a78bfa); }
          .spin {
            width: 18px; height: 18px; margin: 0 auto 18px; border-radius: 50%;
            border: 2px solid rgba(255,255,255,.2); border-top-color: #fff;
            animation: spin .8s linear infinite;
          }
          @keyframes spin { to { transform: rotate(360deg); } }
        </style></head>
        <body><div class="card">
          <div class="mark">✦</div>
          <h1>\(title)</h1>
          <p>\(message)</p>
          \(actions)
        </div></body></html>
        """
        webView.loadHTMLString(html, baseURL: panelURL.deletingLastPathComponent())
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
