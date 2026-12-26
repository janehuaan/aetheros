import AppKit
import Combine
import SwiftUI

/// Observable menu-bar state. Every mutation hops to the main thread because
/// daemon callbacks arrive on arbitrary tasks.
final class ShellStatus: ObservableObject {
    static let shared = ShellStatus()

    @Published var daemonConnected = false
    @Published var petVisible = false
    @Published var petExpanded = false
    @Published var islandVisible = false
    /// "system" | "light" | "dark" — mirrors the app-settings theme.
    @Published var themeMode = "system"

    private init() {}

    func setDaemonConnected(_ connected: Bool) {
        onMain { $0.daemonConnected = connected }
    }

    func setPet(visible: Bool, expanded: Bool? = nil) {
        onMain {
            $0.petVisible = visible
            if let expanded { $0.petExpanded = expanded }
        }
    }

    func setIslandVisible(_ visible: Bool) {
        onMain { $0.islandVisible = visible }
    }

    func setThemeMode(_ mode: String) {
        let normalized = ShellThemeMode.normalized(mode)
        onMain { $0.themeMode = normalized }
    }

    private func onMain(_ body: @escaping (ShellStatus) -> Void) {
        if Thread.isMainThread { body(self) }
        else { DispatchQueue.main.async { [weak self] in if let self { body(self) } } }
    }
}

/// Theme mode vocabulary shared by the web theme manager and the native shell.
enum ShellThemeMode {
    static func normalized(_ raw: String?) -> String {
        switch (raw ?? "").lowercased() {
        case "dark": return "dark"
        case "light": return "light"
        default: return "system"
        }
    }

    /// `nil` makes the app follow the system appearance again.
    static func appearance(for mode: String) -> NSAppearance? {
        switch normalized(mode) {
        case "dark": return NSAppearance(named: .darkAqua)
        case "light": return NSAppearance(named: .aqua)
        default: return nil
        }
    }
}

/// Menu/command entry points. Kept free of view code so the NSMenu builder and
/// SwiftUI menu bar call exactly the same paths.
enum ShellActions {
    static func showMainWindow() {
        AppDelegate.shared?.showMainWindow()
    }

    static func navigate(_ view: String) {
        AppDelegate.shared?.showMainWindow(navigateTo: view)
    }

    static func openSettings() {
        // The web app's settings live on the "capabilities" view (that is what
        // its own gear button switches to).
        navigate("capabilities")
    }

    static func newConversation() {
        BridgeRouter.shared.push(channel: "aether:new-conversation", payload: .null)
    }

    static func reloadInterface() {
        AppDelegate.shared?.reloadMainWindow()
    }

    static func togglePet() {
        PetCompanion.shared.toggle()
    }

    static func toggleIsland() {
        IslandController.shared.toggle()
    }

    static func openLogsFolder() {
        let logs = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".aether/logs", isDirectory: true)
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        NSWorkspace.shared.open(logs)
    }

    static func openDataFolder() {
        let data = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".aether", isDirectory: true)
        NSWorkspace.shared.open(data)
    }

    static func showAboutPanel() {
        let credits = NSAttributedString(
            string: "个人 Agent OS · 本地内核与智能体工作台",
            attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]
        )
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "AetherOS",
            .applicationVersion: ShellActions.versionString,
            .credits: credits,
        ])
        NSApp.activate(ignoringOtherApps: true)
    }

    static func quit() {
        NSApp.terminate(nil)
    }

    private static var versionString: String {
        let bundle = Bundle.main
        return (bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.2.0"
    }

    /// Native menu theme switch: applies to AppKit, tells the renderer, and
    /// persists to the daemon's app settings (the source of truth on boot).
    static func setThemeMode(_ raw: String) {
        let mode = ShellThemeMode.normalized(raw)
        ShellStatus.shared.setThemeMode(mode)
        DispatchQueue.main.async { NSApp.appearance = ShellThemeMode.appearance(for: mode) }
        BridgeRouter.shared.push(channel: "aether:theme-sync", payload: .string(mode))
        Task {
            _ = try? await BridgeRouter.shared.invoke(channel: "update_app_settings", args: ["theme": .string(mode)])
        }
    }

    /// Re-reads the persisted theme so the menu checkmark follows changes made
    /// inside the web settings page.
    static func refreshThemeModeFromSettings() {
        Task {
            guard let settings = try? await BridgeRouter.shared.invoke(channel: "get_app_settings", args: [:])?.objectValue else { return }
            if let theme = settings["theme"]?.stringValue {
                ShellStatus.shared.setThemeMode(theme)
            }
        }
    }
}
