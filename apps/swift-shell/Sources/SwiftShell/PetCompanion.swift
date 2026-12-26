import AppKit
import QuartzCore
import WebKit

/// Pet companion window + proactive state, porting `apps/desktop/electron/main.ts`
/// pet-companion controls (simplified P0: in-memory preferences, no preference
/// learner, no ambient capture watcher; proactive evaluation uses daemon
/// `proactive_evaluate`, native open_url / activate_app supported).
final class PetCompanion: NSObject, @unchecked Sendable {
    static let shared = PetCompanion()

    var petWindow: NSPanel?
    var petController: ShellController?
    private var petServerRoot: URL?

    var expanded = false
    var proactiveEnabled = true
    var proactiveSnoozeUntil: Double = 0   // epoch millis
    var visualPerceptionEnabled = false
    var screenPermissionGranted: Bool { CGPreflightScreenCaptureAccess() }
    var proactiveNudge: JSONValue? = nil
    var ambientRadar: JSONValue = .null
    var ambientContext: JSONValue = .null
    var lastExternalApp: (appName: String, bundleId: String)?

    private let lock = NSLock()
    private var moveObserver: NSObjectProtocol?
    private var screenObserver: NSObjectProtocol?

    deinit {
        if let moveObserver { NotificationCenter.default.removeObserver(moveObserver) }
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
    }

    // MARK: - Window

    // Same geometry as Electron's pet window (main.ts PET_COMPACT_* / PET_EXPANDED_*).
    static let compactSize = NSSize(width: 210, height: 264)
    static let expandedSize = NSSize(width: 468, height: 548)

    // MARK: - Position memory / screen clamping (pure helpers)

    static let originXKey = "AetherPetOriginX"
    static let originYKey = "AetherPetOriginY"
    static let edgeMargin: CGFloat = 12
    static let defaultRightMargin: CGFloat = 20
    static let defaultBottomMargin: CGFloat = 18

    /// Reads the persisted bottom-left origin. Existence is checked with
    /// `object(forKey:)` so a stored `0` is still a valid saved value.
    static func persistedOrigin(in defaults: UserDefaults) -> NSPoint? {
        guard defaults.object(forKey: originXKey) != nil,
              defaults.object(forKey: originYKey) != nil else { return nil }
        return NSPoint(x: CGFloat(defaults.double(forKey: originXKey)),
                       y: CGFloat(defaults.double(forKey: originYKey)))
    }

    static func persistOrigin(_ origin: NSPoint, in defaults: UserDefaults) {
        defaults.set(Double(origin.x), forKey: originXKey)
        defaults.set(Double(origin.y), forKey: originYKey)
    }

    /// Default bottom-right slot on the main screen (Electron's 20 / 18 margins).
    static func defaultOrigin(size: NSSize, screens: [NSRect],
                              rightMargin: CGFloat = defaultRightMargin,
                              bottomMargin: CGFloat = defaultBottomMargin) -> NSPoint {
        guard let main = screens.first else { return .zero }
        return NSPoint(x: main.maxX - size.width - rightMargin, y: main.minY + bottomMargin)
    }

    /// Clamps `origin` so the whole pet frame stays within `screen` inset by `margin`.
    static func clampOrigin(_ origin: NSPoint, size: NSSize, in screen: NSRect, margin: CGFloat = edgeMargin) -> NSPoint {
        let minX = screen.minX + margin
        let maxX = screen.maxX - size.width - margin
        let minY = screen.minY + margin
        let maxY = screen.maxY - size.height - margin
        return NSPoint(x: max(minX, min(maxX, origin.x)),
                       y: max(minY, min(maxY, origin.y)))
    }

    /// Picks the screen for a pet frame: the screen with the largest intersection,
    /// otherwise the closest screen (so an unplugged display never strands the pet).
    static func targetScreen(for frame: NSRect, screens: [NSRect]) -> NSRect? {
        guard !screens.isEmpty else { return nil }
        var bestIntersection: (rect: NSRect, area: CGFloat)?
        for screen in screens {
            let inter = screen.intersection(frame)
            guard !inter.isNull, !inter.isEmpty else { continue }
            let area = inter.width * inter.height
            if bestIntersection == nil || area > bestIntersection!.area {
                bestIntersection = (screen, area)
            }
        }
        if let bestIntersection { return bestIntersection.rect }
        var nearest: (rect: NSRect, dist: CGFloat)?
        for screen in screens {
            let dx = max(screen.minX - frame.maxX, max(frame.minX - screen.maxX, 0))
            let dy = max(screen.minY - frame.maxY, max(frame.minY - screen.maxY, 0))
            let dist = dx * dx + dy * dy
            if nearest == nil || dist < nearest!.dist {
                nearest = (screen, dist)
            }
        }
        return nearest?.rect
    }

    /// Clamps `origin` into an available screen. `screens` are usable (`visibleFrame`) rects.
    /// When no screens are supplied, the input origin is returned unchanged.
    static func clampedOrigin(_ origin: NSPoint, size: NSSize, screens: [NSRect]) -> NSPoint {
        let frame = NSRect(origin: origin, size: size)
        guard let screen = targetScreen(for: frame, screens: screens) else { return origin }
        return clampOrigin(origin, size: size, in: screen)
    }

    static func currentVisibleFrames() -> [NSRect] {
        NSScreen.screens.map(\.visibleFrame)
    }

    func createPetWindow() {
        DispatchQueue.main.async { [weak self] in self?._createPetWindowOnMain() }
    }

    private func _createPetWindowOnMain() {
        guard petWindow == nil else { petWindow?.orderFrontRegardless(); return }

        let controller = ShellController(query: "?window=pet", transparent: true)
        petController = controller

        let size = expanded ? Self.expandedSize : Self.compactSize
        let panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered, defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hasShadow = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.acceptsMouseMovedEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        // Electron starts the pet click-through and lets the renderer toggle it.
        panel.ignoresMouseEvents = true
        panel.contentView = controller.webView

        // Restore the remembered origin if present, otherwise bottom-right with 20/18 margins.
        let screens = Self.currentVisibleFrames()
        let origin: NSPoint
        if let saved = Self.persistedOrigin(in: UserDefaults.standard) {
            origin = Self.clampedOrigin(saved, size: size, screens: screens)
        } else {
            let mainFrame = NSScreen.main?.visibleFrame ?? screens.first
            origin = Self.defaultOrigin(size: size, screens: mainFrame.map { [$0] } ?? [])
        }
        panel.setFrame(NSRect(origin: origin, size: size), display: false)
        petWindow = panel
        panel.orderFrontRegardless()

        installWindowObservers(for: panel)
        self.persistOrigin(origin)

        BridgeRouter.shared.attachPet(webView: controller.webView)
        controller.load()   // `ShellController.load()` not `MainActor`; called on main here

        ShellStatus.shared.setPet(visible: true, expanded: expanded)
    }

    func show() {
        captureLastExternal()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self._createPetWindowOnMain()
            self.petWindow?.orderFrontRegardless()
            self.emitState()
            ShellStatus.shared.setPet(visible: true, expanded: self.expanded)
        }
    }

    func hide() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.petWindow?.orderOut(nil)
            self.emitState()
            ShellStatus.shared.setPet(visible: false, expanded: self.expanded)
        }
    }

    func toggle() { if isVisible { hide() } else { show() } }
    var isVisible: Bool { petWindow?.isVisible ?? false }

    func shutdown() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.removeWindowObservers()
            self.petWindow?.close()
            self.petWindow = nil
            ShellStatus.shared.setPet(visible: false, expanded: self.expanded)
        }
    }

    // MARK: - Window observers (move persistence + screen changes)

    private func installWindowObservers(for window: NSWindow) {
        removeWindowObservers()
        moveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification, object: window, queue: .main
        ) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, let window = self.petWindow else { return }
                self.persistOrigin(window.frame.origin)
            }
        }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            DispatchQueue.main.async { self?.reclampToAvailableScreens() }
        }
    }

    private func removeWindowObservers() {
        if let moveObserver { NotificationCenter.default.removeObserver(moveObserver) }
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        moveObserver = nil
        screenObserver = nil
    }

    private func persistOrigin(_ origin: NSPoint) {
        Self.persistOrigin(origin, in: UserDefaults.standard)
    }

    /// Keeps the pet on an available display after a monitor is unplugged or rearranged.
    private func reclampToAvailableScreens() {
        guard let w = petWindow else { return }
        let next = Self.clampedOrigin(w.frame.origin, size: w.frame.size, screens: Self.currentVisibleFrames())
        if next != w.frame.origin {
            w.setFrameOrigin(next)
            persistOrigin(next)
        }
    }

    // MARK: - Geometry / expansion

    /// Runs `syncGeometry(animated:)` on the main thread.
    func setExpanded(_ newExpanded: Bool, preserveAmbient: Bool = false) -> Bool {
        expanded = newExpanded
        if !preserveAmbient { /* would re-capture ambient */ }
        syncGeometry(animated: true)
        emitState(extra: ["expanded": .bool(expanded)])
        ShellStatus.shared.setPet(visible: isVisible, expanded: expanded)
        return expanded
    }

    func syncGeometry(animated: Bool = true) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let w = self.petWindow else { return }
            let size = self.expanded ? Self.expandedSize : Self.compactSize
            // Keep the bottom-right anchor pinned so the pet never shifts when resizing.
            let anchorRight = w.frame.maxX
            let anchorBottom = w.frame.minY
            let desired = NSPoint(x: anchorRight - size.width, y: anchorBottom)
            let origin = Self.clampedOrigin(desired, size: size, screens: Self.currentVisibleFrames())
            let next = NSRect(origin: origin, size: size)

            let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            if animated && !reduceMotion {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.22
                    ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1)
                    ctx.allowsImplicitAnimation = true
                    w.animator().setFrame(next, display: true)
                }
            } else {
                w.setFrame(next, display: true)
            }
            // Persist the settled target origin immediately (didMove will also fire).
            self.persistOrigin(origin)
            if self.expanded { w.makeKeyAndOrderFront(nil) } else { w.orderFrontRegardless() }
        }
    }

    func moveBy(dx: Int, dy: Int) {
        DispatchQueue.main.async { [weak self] in
            guard let w = self?.petWindow else { return }
            let p = w.frame.origin
            let next = NSPoint(x: p.x + CGFloat(dx), y: p.y + CGFloat(dy))
            w.setFrameOrigin(next)
            self?.persistOrigin(next)
        }
    }

    func setMousePassthrough(_ ignore: Bool) {
        DispatchQueue.main.async { [weak self] in self?.petWindow?.ignoresMouseEvents = ignore }
    }

    // MARK: - Context menu

    enum PetMenuCommand: String {
        case toggleExpanded
        case scan
        case toggleProactive
        case toggleVisualPerception
        case openMainWindow
        case hide
    }

    /// Pure description of one context-menu row (separator when `command == nil`).
    struct PetMenuItemSpec: Equatable {
        let command: PetMenuCommand?
        let title: String
        let symbolName: String?
        let isToggleOn: Bool?

        var isSeparator: Bool { command == nil }

        static func separator() -> PetMenuItemSpec {
            PetMenuItemSpec(command: nil, title: "", symbolName: nil, isToggleOn: nil)
        }
    }

    static func contextMenuSpec(expanded: Bool, proactiveEnabled: Bool, visualPerceptionEnabled: Bool) -> [PetMenuItemSpec] {
        [
            PetMenuItemSpec(
                command: .toggleExpanded,
                title: expanded ? "收起桌面伴侣" : "展开桌面伴侣",
                symbolName: expanded ? "arrow.down.right.and.arrow.up.left" : "bubble.left.and.bubble.right",
                isToggleOn: nil
            ),
            PetMenuItemSpec(command: .scan, title: "立即主动洞察当前桌面", symbolName: "sparkles", isToggleOn: nil),
            .separator(),
            PetMenuItemSpec(command: .toggleProactive, title: "主动式 AI 感知", symbolName: "bell.badge", isToggleOn: proactiveEnabled),
            PetMenuItemSpec(command: .toggleVisualPerception, title: "屏幕视觉感知", symbolName: "eye", isToggleOn: visualPerceptionEnabled),
            .separator(),
            PetMenuItemSpec(command: .openMainWindow, title: "打开 AetherOS 主窗口", symbolName: "macwindow", isToggleOn: nil),
            PetMenuItemSpec(command: .hide, title: "隐藏桌宠", symbolName: "eye.slash", isToggleOn: nil),
        ]
    }

    static func selector(for command: PetMenuCommand) -> Selector {
        switch command {
        case .toggleExpanded: return #selector(menuToggleExpanded)
        case .scan: return #selector(menuScan)
        case .toggleProactive: return #selector(menuToggleProactive)
        case .toggleVisualPerception: return #selector(menuToggleVisualPerception)
        case .openMainWindow: return #selector(menuOpenMainWindow)
        case .hide: return #selector(menuHide)
        }
    }

    /// Builds the real NSMenu without needing a pet window, so it is unit-testable.
    static func buildContextMenu(expanded: Bool, proactiveEnabled: Bool, visualPerceptionEnabled: Bool, target: AnyObject?) -> NSMenu {
        let menu = NSMenu()
        for spec in contextMenuSpec(expanded: expanded, proactiveEnabled: proactiveEnabled, visualPerceptionEnabled: visualPerceptionEnabled) {
            if spec.isSeparator {
                menu.addItem(.separator())
                continue
            }
            let item = NSMenuItem(title: spec.title,
                                  action: spec.command.map { Self.selector(for: $0) },
                                  keyEquivalent: "")
            item.target = target
            if let symbol = spec.symbolName {
                item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: spec.title)
            }
            if let on = spec.isToggleOn {
                item.state = on ? .on : .off
            }
            menu.addItem(item)
        }
        return menu
    }

    func showContextMenu() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let w = self.petWindow else { return }
            let menu = Self.buildContextMenu(
                expanded: self.expanded,
                proactiveEnabled: self.proactiveEnabled,
                visualPerceptionEnabled: self.visualPerceptionEnabled,
                target: self
            )
            menu.popUp(positioning: nil, at: NSPoint(x: w.frame.minX + 10, y: w.frame.minY + 10), in: nil)
        }
    }

    @objc func menuToggleExpanded() { _ = setExpanded(!expanded) }
    @objc func menuScan() { Task { _ = await triggerProactiveNow() } }
    @objc func menuToggleProactive() { _ = setProactiveEnabled(!proactiveEnabled) }
    @objc func menuToggleVisualPerception() { _ = setVisualPerceptionEnabled(!visualPerceptionEnabled) }
    @objc func menuOpenMainWindow() { DispatchQueue.main.async { AppDelegate.shared?.showMainWindow() } }
    @objc func menuHide() { hide() }

    // MARK: - Proactive state

    func emitState(extra: [String: JSONValue] = [:]) {
        var payload: [String: JSONValue] = [
            "expanded": .bool(expanded),
            "proactiveNudge": proactiveNudge ?? .null,
            "proactiveEnabled": .bool(proactiveEnabled),
            "proactiveSnoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "ambientRadar": ambientRadar,
        ]
        for (k, v) in extra { payload[k] = v }
        BridgeRouter.shared.push(channel: "aether:pet-state", payload: .object(payload))
    }

    func petRendererReady() -> Bool {
        emitState()
        return true
    }

    func getPetCompanionContext() -> JSONValue {
        .object([
            "expanded": .bool(expanded),
            "activeSessionId": .null,
            "ambientContext": ambientContext,
            "proactiveEnabled": .bool(proactiveEnabled),
            "proactiveSnoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "proactiveNudge": proactiveNudge ?? .null,
            "ambientRadar": ambientRadar,
        ])
    }

    func getProactiveStatus() -> JSONValue {
        .object([
            "enabled": .bool(proactiveEnabled),
            "snoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "currentNudge": proactiveNudge ?? .null,
            "ambientRadar": ambientRadar,
        ])
    }

    func setProactiveEnabled(_ enabled: Bool) -> JSONValue {
        proactiveEnabled = enabled
        if enabled { proactiveSnoozeUntil = 0 } else { clearNudge(silent: true); proactiveSnoozeUntil = 0 }
        emitState()
        return .object(["enabled": .bool(enabled), "snoozeUntil": .number(proactiveSnoozeUntil)])
    }

    func setVisualPerceptionEnabled(_ enabled: Bool) -> JSONValue {
        visualPerceptionEnabled = enabled
        emitState()
        return .object(["visualPerceptionEnabled": .bool(enabled), "screenPermissionGranted": .bool(screenPermissionGranted)])
    }

    func snoozeProactive(minutes: Double = 30) -> JSONValue {
        let now = Date().timeIntervalSince1970 * 1000
        proactiveSnoozeUntil = now + max(0, minutes) * 60_000
        if minutes > 0 { clearNudge(silent: true) } else { emitState() }
        return .object(["snoozeUntil": .number(proactiveSnoozeUntil)])
    }

    @discardableResult
    func clearNudge(id: String? = nil, accepted: Bool = false, autoExpired: Bool = false, silent: Bool = false) -> Bool {
        if let id, let current = proactiveNudge, current["id"]?.stringValue != id { return false }
        let had = proactiveNudge != nil
        proactiveNudge = nil
        if had, accepted || !autoExpired {
            // preference learning omitted in P0
        }
        if !silent { emitState(extra: ["proactiveNudge": .null]) }
        return had
    }

    func recordProactiveFeedback(triggerKind: String?, outcome: String, urlIntent: String? = nil, url: String? = nil) -> Bool {
        _ = (triggerKind, outcome, urlIntent, url)   // preference persistence omitted in P0
        return true
    }

    // MARK: - Trigger

    func triggerProactiveNow(forceRetryPermissions: Bool = false) async -> JSONValue {
        _ = forceRetryPermissions
        // Gather minimal ambient context.
        let active = SystemTools.activeApp().objectValue ?? [:]
        let pasteboardText: String = await MainActor.run { NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120).description ?? "" }
        let clipboardHasImage = await MainActor.run { NSPasteboard.general.canReadObject(forClasses: [NSImage.self], options: nil) }
        let appName = active["name"]?.stringValue ?? "Finder"
        let windowTitle = active["title"]?.stringValue ?? ""
        let context: JSONValue = .object([
            "capturedAt": .number(Date().timeIntervalSince1970 * 1000),
            "appName": .string(appName),
            "windowTitle": .string(windowTitle),
            "isBrowser": .bool(["Safari", "Google Chrome", "Microsoft Edge", "Arc", "Firefox", "Chromium"].contains(appName)),
            "isSelf": .bool(appName.contains("AetherOS") || appName.contains("SwiftShell")),
            "clipboardText": pasteboardText.isEmpty ? .null : .string(pasteboardText),
            "clipboardHasImage": .bool(clipboardHasImage),
        ])
        ambientContext = context
        let ms = Int(Date().timeIntervalSince1970 * 1000)
        let candidate: [String: JSONValue] = [
            "triggerKind": .string("manual_scan"),
            "manual": .bool(true),
            "fingerprint": .string("manual:\(ms)"),
            "priority": .string("high"),
            "recentTrail": .array([]),
            "context": context,
        ]
        // `appOp` merges input; pass explicit fields. Use DaemonClient.appOp with no extras; input arg unused.
        let result = (try? await DaemonClient.shared.appOp("proactive_evaluate", candidate, timeoutMs: 9_500)) ?? .object(["shouldNudge": .bool(false), "reason": .string("ipc_error")])
        let shouldNudge = result["shouldNudge"]?.boolValue == true
        if shouldNudge, let nudge = result["nudge"]?.objectValue {
            let payload = JSONValue.object(nudge)
            proactiveNudge = payload
            emitState(extra: ["proactiveNudge": payload])
            return .object(["shouldNudge": .bool(true), "nudge": payload])
        }
        return .object(["shouldNudge": .bool(false), "reason": result["reason"] ?? .string("none")])
    }

    // MARK: - Native proactive actions

    func executeProactiveNativeAction(kind: String, url: String?, appName: String?, bundleId: String?, triggerKind: String? = nil, nudgeId: String? = nil) async -> JSONValue {
        switch kind {
        case "open_url":
            let raw = (url ?? "").trimmingCharacters(in: .whitespaces)
            guard let cleanUrl = extractClipboardUrl(raw), let u = URL(string: cleanUrl), u.scheme == "https" || u.scheme == "http" else {
                return .object(["ok": .bool(false), "error": .string("无效的链接地址")])
            }
            let ok = await MainActor.run { NSWorkspace.shared.open(u) }
            _ = recordProactiveFeedback(triggerKind: triggerKind, outcome: "accepted", urlIntent: "open_url", url: cleanUrl)
            collapseAfterNativeAction(id: nudgeId)
            return .object(["ok": .bool(ok), "kind": .string("open_url"), "url": .string(cleanUrl)])
        case "activate_app":
            let name = (appName ?? "").trimmingCharacters(in: .whitespaces)
            let bid = (bundleId ?? "").trimmingCharacters(in: .whitespaces)
            let ok = await activateExternalMacApp(appName: name, bundleId: bid)
            _ = recordProactiveFeedback(triggerKind: triggerKind, outcome: "accepted")
            collapseAfterNativeAction(id: nudgeId)
            return .object(["ok": .bool(ok), "kind": .string("activate_app"), "appName": .string(name), "bundleId": .string(bid)])
        default:
            return .object(["ok": .bool(false), "error": .string("unsupported_native_action")])
        }
    }

    private func collapseAfterNativeAction(id: String?) {
        if expanded {
            expanded = false; syncGeometry(); emitState(extra: ["expanded": .bool(false), "proactiveNudge": .null])
        } else { clearNudge(id: id, accepted: true, silent: true); emitState(extra: ["proactiveNudge": .null]) }
    }

    func extractClipboardUrl(_ s: String) -> String? {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") { return trimmed }
        // find first URL inside text
        let regex = try? NSRegularExpression(pattern: "https?://[^\\s<>()]+", options: [.caseInsensitive])
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        if let m = regex?.firstMatch(in: trimmed, range: range), let r = Range(m.range, in: trimmed) { return String(trimmed[r]) }
        return nil
    }

    func activateExternalMacApp(appName: String, bundleId: String) async -> Bool {
        await MainActor.run { () -> Bool in
            if !bundleId.isEmpty, let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first { return running.activate() }
            if !appName.isEmpty {
                // AppleScript activation by name.
                let escaped = appName.replacingOccurrences(of: "\"", with: "\\\"")
                let proc = Process(); proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
                proc.arguments = ["-e", "tell application \"\(escaped)\" to activate"]
                try? proc.run(); proc.waitUntilExit(); return proc.terminationStatus == 0
            }
            return false
        }
    }

    func releaseKeyboardFocus() -> Bool {
        let mainFocused = DispatchQueue.main.sync { NSApp.isActive && NSApp.keyWindow != nil }
        if !expanded, !mainFocused {
            if let ext = lastExternalApp {
                Task { _ = await activateExternalMacApp(appName: ext.appName, bundleId: ext.bundleId) }
                return true
            }
        }
        return false
    }

    func restoreExternalFocus() -> Bool {
        DispatchQueue.main.async { [weak self] in
            if !(self?.expanded ?? true), !NSApp.isActive, let ext = self?.lastExternalApp {
                Task { _ = await self?.activateExternalMacApp(appName: ext.appName, bundleId: ext.bundleId) }
            }
        }
        return true
    }

    private func captureLastExternal() {
        // Best-effort remember which external app was frontmost before showing pet.
        let selfNames = ["AetherOS", "SwiftShell", "AetherOS-Swift"]
        let result = SystemTools.runCapture("/usr/bin/osascript", ["-e", "tell application \"System Events\" to get name of first application process whose frontmost is true"], timeoutSecs: 3)
        let name = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, !selfNames.contains(where: { name.contains($0) }) { lastExternalApp = (appName: name, bundleId: "") }
    }

    // MARK: - Ambient context

    func getPetAmbientContext(refresh: Bool) async -> JSONValue {
        if refresh || ambientContext.isNull { await refreshAmbient() }
        return ambientContext
    }

    func refreshAmbient() async {
        let active = SystemTools.activeApp().objectValue ?? [:]
        let appName = active["name"]?.stringValue ?? "Finder"
        let title = active["title"]?.stringValue ?? ""
        let clipboardText: String = await MainActor.run { (NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { String($0.prefix(120)) } ?? "" }
        let clipboardHasImage = await MainActor.run { NSPasteboard.general.canReadObject(forClasses: [NSImage.self], options: nil) }
        ambientContext = .object([
            "capturedAt": .number(Date().timeIntervalSince1970 * 1000),
            "appName": .string(appName),
            "windowTitle": .string(title),
            "isBrowser": .bool(["Safari", "Google Chrome", "Microsoft Edge", "Arc", "Firefox", "Chromium"].contains(appName)),
            "isSelf": .bool(appName.contains("AetherOS") || appName.contains("SwiftShell")),
            "clipboardText": clipboardText.isEmpty ? .null : .string(clipboardText),
            "clipboardHasImage": .bool(clipboardHasImage),
        ])
    }
}
