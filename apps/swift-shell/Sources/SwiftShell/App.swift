import AppKit
import Combine
import SwiftUI
import WebKit



@main
struct SwiftShellApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var status = ShellStatus.shared

    init() {
        Notifications.shared.requestAuthorization()
    }

    var body: some Scene {
        MenuBarExtra {
            Text(status.daemonConnected ? "内核已连接" : "内核未连接")
                .foregroundStyle(.secondary)
            Divider()
            Button("显示主窗口") { AppDelegate.shared?.showMainWindow() }
            Toggle("显示桌宠", isOn: Binding(
                get: { status.petVisible },
                set: { _ in ShellActions.togglePet() }
            ))
            Toggle("灵动岛", isOn: Binding(
                get: { status.islandVisible },
                set: { _ in ShellActions.toggleIsland() }
            ))
            Divider()
            Picker("主题", selection: Binding(
                get: { status.themeMode },
                set: { ShellActions.setThemeMode($0) }
            )) {
                Text("跟随系统").tag("system")
                Text("浅色").tag("light")
                Text("深色").tag("dark")
            }
            Divider()
            Button("设置…") { ShellActions.openSettings() }
            Button("打开日志") { ShellActions.openLogsFolder() }
            Button("关于 AetherOS") { ShellActions.showAboutPanel() }
            Divider()
            Button("退出 AetherOS") { ShellActions.quit() }
        } label: {
            if let tray = Self.trayImage {
                Image(nsImage: tray)
            } else {
                Image(systemName: "circle.hexagongrid")
            }
        }
    }
}

/// Owns the main window. A SwiftUI WindowGroup silently stopped opening once the
/// menu bar extra was added, and a closed window could never be reopened; an
/// AppKit window is deterministic and `applicationShouldHandleReopen` restores it.
final class AppDelegate: NSObject, NSApplicationDelegate {
    static weak var shared: AppDelegate?
    static let mainWindowAutosaveName = "AetherOS.MainWindow"

    private var mainWindow: NSWindow?
    private var mainController: ShellController?
    private var statusCancellables: Set<AnyCancellable> = []
    private var shellMenu: NSMenu?
    private var mainMenuObservation: NSKeyValueObservation?
    private var editShortcutMonitor: Any?

    override init() { super.init(); Self.shared = self }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installShellMainMenu()
        observeMainMenu()
        installEditShortcutMonitor()
        ShellMenu.refreshStates(in: shellMenu)
        observeShellStatus()
        showMainWindow()
        ShellActions.refreshThemeModeFromSettings()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applicationBecameActive),
            name: NSApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    /// SwiftUI owns `NSApp.mainMenu` for scene-based apps: assigning our menu in
    /// `applicationDidFinishLaunching` alone was silently undone and the running
    /// app showed the stock App/View/Window/Help bar. Install ours and keep
    /// re-installing it whenever SwiftUI (or anything else) swaps it back.
    private func installShellMainMenu() {
        let menu = shellMenu ?? ShellMenu.build()
        shellMenu = menu
        if NSApp.mainMenu !== menu { NSApp.mainMenu = menu }
        if let services = menu.items.first?.submenu?.item(withTitle: "服务")?.submenu,
           NSApp.servicesMenu !== services {
            NSApp.servicesMenu = services
        }
        if let windows = menu.item(withTitle: "窗口")?.submenu, NSApp.windowsMenu !== windows {
            NSApp.windowsMenu = windows
        }
    }

    /// WKWebView does not always claim the standard edit selectors through the
    /// menu responder chain. Keep a local Cmd+C/V/X/A/Z monitor as a fallback and
    /// send the standard action to the first responder first; if nothing handles
    /// it, use the web editing commands directly.
    private func installEditShortcutMonitor() {
        guard editShortcutMonitor == nil else { return }
        editShortcutMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self,
                  event.modifierFlags.contains(.command),
                  !event.modifierFlags.contains(.control),
                  !event.modifierFlags.contains(.option),
                  let key = event.charactersIgnoringModifiers?.lowercased()
            else { return event }
            let shift = event.modifierFlags.contains(.shift)
            let selector: Selector?
            switch key {
            case "c": selector = Selector(("copy:"))
            case "v": selector = Selector(("paste:"))
            case "x": selector = Selector(("cut:"))
            case "a": selector = Selector(("selectAll:"))
            case "z": selector = Selector((shift ? "redo:" : "undo:"))
            default: selector = nil
            }
            guard let selector else { return event }
            if NSApp.sendAction(selector, to: nil, from: self) { return nil }
            self.fallbackWebEdit(key: key)
            return nil
        }
    }

    private func fallbackWebEdit(key: String) {
        guard let webView = mainController?.webView else { return }
        switch key {
        case "c":
            webView.evaluateJavaScript("document.execCommand('copy')", completionHandler: nil)
        case "x":
            webView.evaluateJavaScript("document.execCommand('cut')", completionHandler: nil)
        case "a":
            webView.evaluateJavaScript("document.execCommand('selectAll')", completionHandler: nil)
        case "z":
            webView.evaluateJavaScript("document.execCommand('undo')", completionHandler: nil)
        case "v":
            let text = NSPasteboard.general.string(forType: .string) ?? ""
            guard !text.isEmpty else { return }
            let encoded = (try? JSONSerialization.data(withJSONObject: [text], options: []))
                .flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
            let json = String(encoded.dropFirst().dropLast()) // extract the quoted JSON string
            webView.evaluateJavaScript("document.execCommand('insertText', false, \(json))", completionHandler: nil)
        default: break
        }
    }

    private func observeMainMenu() {
        guard mainMenuObservation == nil else { return }
        mainMenuObservation = NSApp.observe(\.mainMenu, options: [.new]) { [weak self] _, _ in
            guard let self, let menu = self.shellMenu, NSApp.mainMenu !== menu else { return }
            self.installShellMainMenu()
        }
    }

    /// The web settings page can change the theme while the native menu is
    /// closed; re-read the persisted mode so the checkmark follows it.
    @objc private func applicationBecameActive() {
        installShellMainMenu()
        ShellActions.refreshThemeModeFromSettings()
    }

    /// Keep main-menu checkmarks and 显示/隐藏 verbs in step with ShellStatus.
    private func observeShellStatus() {
        let status = ShellStatus.shared
        let refresh: () -> Void = { [weak self] in
            ShellMenu.refreshStates(in: self?.shellMenu ?? NSApp.mainMenu)
        }
        status.$themeMode.sink { _ in refresh() }.store(in: &statusCancellables)
        status.$petVisible.sink { _ in refresh() }.store(in: &statusCancellables)
        status.$islandVisible.sink { _ in refresh() }.store(in: &statusCancellables)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showMainWindow() }
        return true
    }

    func showMainWindow(navigateTo view: String? = nil) {
        if let window = mainWindow {
            if let view, let controller = mainController { controller.navigate(to: view) }
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let controller = ShellController()
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1440, height: 960),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        window.title = "AetherOS"
        window.minSize = NSSize(width: 900, height: 640)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.titlebarSeparatorStyle = .none
        window.tabbingMode = .disallowed
        window.isReleasedWhenClosed = false
        window.contentView = controller.webView
        // The WKWebView starts at .zero: assigning it shrinks the window unless it is
        // resized to the content rect and made to follow the window.
        controller.webView.frame = window.contentLayoutRect
        controller.webView.autoresizingMask = [.width, .height]
        // Restore the last frame; only a first launch gets the default size and center.
        let hadSavedFrame = UserDefaults.standard.string(forKey: "NSWindow Frame \(Self.mainWindowAutosaveName)") != nil
        window.setFrameAutosaveName(Self.mainWindowAutosaveName)
        if !hadSavedFrame {
            window.setContentSize(NSSize(width: 1440, height: 960))
            window.center()
        }
        window.backgroundColor = NSColor.windowBackgroundColor
        controller.load()
        if let view { controller.navigate(to: view) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        mainController = controller
        mainWindow = window
    }

    func reloadMainWindow() {
        mainController?.webView.reload()
    }

    /// HUD channel: hide a visible main window, otherwise bring it forward.
    func toggleMainWindowVisibility() -> Bool {
        guard let window = mainWindow else { showMainWindow(); return true }
        if window.isVisible {
            window.orderOut(nil)
        } else {
            showMainWindow()
        }
        return true
    }
}

/// Menu bar template icon shipped in Contents/Resources (trayTemplate.png + @2x).
extension SwiftShellApp {
    static var trayImage: NSImage? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("trayTemplate.png") else { return nil }
        let image = NSImage(contentsOf: url)
        image?.isTemplate = true
        return image
    }
}

final class ShellController: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let webView: WKWebView
    let router: BridgeRouter
    let query: String
    private var webServer: LocalWebServer?
    private var pendingNavigation: String?

    /// `startWebServer`, retained for app lifetime.
    func startWebServer(root: URL) -> LocalWebServer? {
        let server = LocalWebServer(root: root)
        do { _ = try server.start(); webServer = server; return server } catch { return nil }
    }

    init(query: String = "", transparent: Bool = false) {
        let userContent = WKUserContentController()
        let config = WKWebViewConfiguration()
        let script = WKUserScript(source: bridgeJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        userContent.addUserScript(script)
        config.userContentController = userContent
        let webView = WKWebView(frame: .zero, configuration: config)
        if transparent {
            // The pet floats over the wallpaper: an opaque webview paints a white box.
            webView.setValue(false, forKey: "drawsBackground")
            webView.underPageBackgroundColor = .clear
        }
        self.webView = webView
        self.router = BridgeRouter.shared
        self.query = query
        super.init()
        userContent.add(self, name: "aetherInvoke")
        userContent.add(self, name: "aetherEmit")
        userContent.add(self, name: "aetherListen")
        userContent.add(self, name: "aetherWindowDrag")
        webView.navigationDelegate = self
    }

    /// Navigate the web UI to a view; queued until the bundle has finished loading.
    func navigate(to view: String) {
        pendingNavigation = view
        flushPendingNavigationIfReady()
    }

    private var isWebReady = false

    private func flushPendingNavigationIfReady() {
        guard isWebReady, let view = pendingNavigation, query.isEmpty else { return }
        pendingNavigation = nil
        router.push(channel: "aether:navigate", payload: .object(["view": .string(view)]))
    }

    func load() {
        if query.isEmpty, ProcessInfo.processInfo.environment["SWIFTSHELL_DEV"] == "1" {
            webView.load(URLRequest(url: URL(string: "http://127.0.0.1:5180/")!))
        } else if query.isEmpty, let urlString = ProcessInfo.processInfo.environment["SWIFTSHELL_URL"], let url = URL(string: urlString) {
            webView.load(URLRequest(url: url))
        } else if let index = ShellPaths.webIndex() {
            // WKWebView blocks ES modules on file://; serve the bundle over loopback HTTP.
            let webRoot = index.deletingLastPathComponent()
            if let server = startWebServer(root: webRoot) {
                let base = "http://127.0.0.1:\(server.port)/"
                let target = query.isEmpty ? base : base + query   // e.g. `?window=pet`
                webView.load(URLRequest(url: URL(string: target)!))
            } else {
                webView.loadFileURL(index, allowingReadAccessTo: webRoot)   // fallback
            }
        } else if let url = URL(string: "http://127.0.0.1:5180/") {
            webView.load(URLRequest(url: url))
        }
        if query.isEmpty { router.attach(webView: webView) }
        if query.isEmpty { Task { await router.boot() } }
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "aetherWindowDrag" {
            guard let body = message.body as? [String: Any] else { return }
            let dx = (body["dx"] as? NSNumber)?.doubleValue ?? 0
            let dy = (body["dy"] as? NSNumber)?.doubleValue ?? 0
            let isPetWindow = query.contains("window=pet")
            DispatchQueue.main.async {
                let target: NSWindow? = isPetWindow
                    ? PetCompanion.shared.petWindow
                    : NSApp.windows.first(where: { $0.isVisible && !($0 is NSPanel) })
                guard let window = target else { return }
                let origin = window.frame.origin
                window.setFrameOrigin(NSPoint(x: origin.x + dx, y: origin.y - dy))
            }
            return
        }
        if message.name == "aetherListen" {
            guard let body = message.body as? [String: Any], let channel = body["channel"] as? String else { return }
            let router = self.router
            switch channel {
            case "aether:daemon-status":
                let connected = FileManager.default.fileExists(atPath: resolveDaemonSocketPath())
                router.publishDaemonStatus(connected ? "connected" : "disconnected")
            case "aether:theme-sync":
                DispatchQueue.main.async {
                    let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    router.push(channel: "aether:theme-sync", payload: .string(dark ? "dark" : "light"))
                }
            default: break
            }
            return
        }
        if message.name == "aetherEmit" {
            if let body = message.body as? [String: Any], let channel = body["channel"] as? String {
                let payload = JSONValue.convert(body["payload"] ?? [:])
                router.emit(channel: channel, payload: payload)
            }
            return
        }
        guard message.name == "aetherInvoke" else { return }
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let channel = body["channel"] as? String else { return }
        let args = JSONValue.convert(body["args"] ?? [:]).objectValue ?? [:]
        Task {
            do {
                let result = try await router.invoke(channel: channel, args: args)
                reply(id: id, ok: true, payload: result ?? .null)
            } catch {
                reply(id: id, ok: false, payload: .object(["message": .string(error.localizedDescription)]))
            }
        }
    }

    private func reply(id: String, ok: Bool, payload: JSONValue) {
        let idJS = JSONValue.string(id).serialized()
        let payloadJS = payload.serialized()
        let script = "window.__aetherResolve(\(idJS), \(ok ? "true" : "false"), \(payloadJS));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(script)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isWebReady = true
        flushPendingNavigationIfReady()
    }
}

enum ShellPaths {
    /// Find the built web frontend (apps/desktop/dist) walking up from cwd or executable.
    static func webIndex() -> URL? {
        let fm = FileManager.default
        var candidates: [URL] = []
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("web/index.html"), fm.fileExists(atPath: bundled.path) { return bundled }
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath)
        candidates.append(cwd.appendingPathComponent("apps/desktop/dist/index.html"))
        candidates.append(cwd.appendingPathComponent("dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../../apps/desktop/dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../../../apps/desktop/dist/index.html"))
        for c in candidates where fm.fileExists(atPath: c.path) { return c }
        return nil
    }

    static var repoRoot: URL? {
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for _ in 0..<6 {
            if FileManager.default.fileExists(atPath: dir.appendingPathComponent("apps/node-daemon").path) { return dir }
            dir.deleteLastPathComponent()
        }
        return nil
    }
}
