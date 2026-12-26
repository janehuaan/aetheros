import AppKit
import UserNotifications

/// macOS notifications for task completion and daemon `desktop_notification` /
/// approval events, mirroring Electron's `showDesktopNotification`.
final class Notifications: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared = Notifications()

    private var pendingClick: (() -> Void)?
    private var requested = false
    private let lock = NSLock()

    /// Ask once at launch. Without this, `add()` silently drops every request.
    func requestAuthorization() {
        lock.lock(); let already = requested; requested = true; lock.unlock()
        guard !already, Bundle.main.bundleIdentifier != nil else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    /// Returns false when the OS (or the missing app bundle) cannot deliver it.
    @discardableResult
    func show(title: String, body: String, onClick: (() -> Void)? = nil) -> Bool {
        guard Bundle.main.bundleIdentifier != nil else { return false }
        requestAuthorization()
        lock.lock(); pendingClick = onClick; lock.unlock()
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
        return true
    }

    /// The pet/companion process should not raise the main window; callers decide.
    func focusMainWindow() {
        DispatchQueue.main.async {
            NSApp.activate(ignoringOtherApps: true)
            (NSApp.windows.first(where: { $0.isVisible && !($0 is NSPanel) }) ?? NSApp.windows.first)?.makeKeyAndOrderFront(nil)
        }
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        lock.lock(); let click = pendingClick; pendingClick = nil; lock.unlock()
        click?()
        completionHandler()
    }
}
