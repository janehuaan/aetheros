import AppKit
import Combine
import SwiftUI

/// Shared expansion state so the hosting view and the panel controller agree.
final class IslandState: ObservableObject {
    static let shared = IslandState()
    @Published var expanded = false
    private init() {}
}

/// Borderless, non-activating panel that can still take key focus for its buttons.
final class IslandPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// Native notch-attached ambient island. The web renderer still carries an
/// `?window=island` entry, but it renders `null` since the Electron cut-over,
/// so this is a SwiftUI implementation that lives in the shell.
final class IslandController {
    static let shared = IslandController()

    static let compactSize = NSSize(width: 214, height: 32)
    static let expandedSize = NSSize(width: 392, height: 178)

    private let state = IslandState.shared
    private var panel: IslandPanel?
    private var observers: [NSObjectProtocol] = []

    private init() {}

    var isVisible: Bool { panel?.isVisible ?? false }
    var isExpanded: Bool { state.expanded }

    /// Top-centred, flush with the top of the screen. `topInset` is the camera
    /// housing's safe-area height on notched Macs (0 otherwise), so the island
    /// hangs directly below the notch instead of hiding behind it.
    static func origin(for size: NSSize, screenFrame frame: NSRect, topInset: CGFloat) -> NSPoint {
        let top = frame.maxY - max(0, topInset)
        return NSPoint(x: (frame.midX - size.width / 2).rounded(), y: (top - size.height).rounded())
    }

    func toggle() { onMain { self.isVisible ? self._hide() : self._show() } }

    func show() { onMain { self._show() } }

    func hide() { onMain { self._hide() } }

    func setExpanded(_ expanded: Bool) { onMain { self._setExpanded(expanded) } }

    /// Bridge invokes arrive on arbitrary tasks; panel/state work stays on main.
    private func onMain(_ body: @escaping () -> Void) {
        if Thread.isMainThread { body() } else { DispatchQueue.main.async(execute: body) }
    }

    private func _show() {
        ensurePanel()
        guard let panel else { return }
        place(panel, size: state.expanded ? Self.expandedSize : Self.compactSize, animated: false)
        panel.orderFrontRegardless()
        ShellStatus.shared.setIslandVisible(true)
    }

    private func _hide() {
        panel?.orderOut(nil)
        if state.expanded {
            state.expanded = false
            if let panel { place(panel, size: Self.compactSize, animated: false) }
        }
        ShellStatus.shared.setIslandVisible(false)
    }

    private func _setExpanded(_ expanded: Bool) {
        guard expanded != state.expanded else { return }
        state.expanded = expanded
        guard let panel else { return }
        if expanded { panel.makeKey() } // buttons need key focus; order kept above without activating the app
        place(panel, size: expanded ? Self.expandedSize : Self.compactSize, animated: panel.isVisible)
    }

    // MARK: - Panel

    private func ensurePanel() {
        guard panel == nil else { return }
        let panel = IslandPanel(
            contentRect: NSRect(origin: .zero, size: Self.compactSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.becomesKeyOnlyIfNeeded = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let host = NSHostingView(rootView: IslandView())
        host.frame = NSRect(origin: .zero, size: Self.compactSize)
        host.autoresizingMask = [.width, .height]
        panel.contentView = host
        self.panel = panel

        observers.append(NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil, queue: .main
        ) { [weak self] _ in
            guard let self, let panel = self.panel, panel.isVisible else { return }
            self.place(panel, size: self.state.expanded ? Self.expandedSize : Self.compactSize, animated: false)
        })
        observers.append(NotificationCenter.default.addObserver(
            forName: NSWindow.didResignKeyNotification,
            object: panel, queue: .main
        ) { [weak self] _ in
            // Clicking anywhere else collapses the card.
            guard let self, self.state.expanded else { return }
            self.setExpanded(false)
        })
    }

    private func place(_ panel: NSPanel, size: NSSize, animated: Bool) {
        let screen = panel.screen ?? NSScreen.main ?? NSScreen.screens.first
        guard let screen else { return }
        let origin = Self.origin(for: size, screenFrame: screen.frame, topInset: screen.safeAreaInsets.top)
        let frame = NSRect(origin: origin, size: size)
        guard animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            panel.setFrame(frame, display: true)
            panel.invalidateShadow()
            return
        }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.22
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1)
            panel.animator().setFrame(frame, display: true)
        }, completionHandler: {
            panel.invalidateShadow()
        })
    }
}

// MARK: - View

struct IslandView: View {
    @ObservedObject private var status = ShellStatus.shared
    @ObservedObject private var island = IslandState.shared
    @Environment(\.colorScheme) private var scheme
    @State private var hovering = false

    var body: some View {
        Group {
            if island.expanded { expandedCard } else { capsule }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(.easeOut(duration: 0.16), value: island.expanded)
    }

    // MARK: Palette (Notchset tokens, both schemes)

    private var surface: Color { scheme == .dark ? Color(red: 0.047, green: 0.047, blue: 0.043) : .white }
    private var hairline: Color { scheme == .dark ? Color.white.opacity(0.09) : Color.black.opacity(0.08) }
    private var textPrimary: Color { scheme == .dark ? Color(red: 0.953, green: 0.961, blue: 0.973) : Color(red: 0.067, green: 0.094, blue: 0.153) }
    private var textSecondary: Color { scheme == .dark ? Color(red: 0.722, green: 0.749, blue: 0.780) : Color(red: 0.294, green: 0.333, blue: 0.388) }
    private var accent: Color { scheme == .dark ? Color(red: 0.176, green: 0.831, blue: 0.749) : Color(red: 0.059, green: 0.463, blue: 0.431) }
    private var accentContrast: Color { scheme == .dark ? Color(red: 0.024, green: 0.164, blue: 0.153) : .white }
    private var okColor: Color { scheme == .dark ? Color(red: 0.176, green: 0.831, blue: 0.749) : Color(red: 0.059, green: 0.463, blue: 0.431) }
    private var dangerColor: Color { scheme == .dark ? Color(red: 0.973, green: 0.443, blue: 0.443) : Color(red: 0.863, green: 0.149, blue: 0.149) }

    /// Square top corners sit flush against the screen edge; rounded bottom.
    private var shellShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            topLeadingRadius: 0, bottomLeadingRadius: 18,
            bottomTrailingRadius: 18, topTrailingRadius: 0,
            style: .continuous
        )
    }

    private var themeLabel: String {
        switch status.themeMode {
        case "dark": return "深色"
        case "light": return "浅色"
        default: return "跟随系统"
        }
    }

    // MARK: Compact capsule

    private var capsule: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(status.daemonConnected ? okColor : dangerColor)
                .frame(width: 7, height: 7)
            Text("AetherOS")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(textPrimary)
            Spacer(minLength: 6)
            Text(status.daemonConnected ? "在线" : "离线")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(textSecondary)
        }
        .padding(.horizontal, 14)
        .frame(width: IslandController.compactSize.width, height: IslandController.compactSize.height)
        .background(shellShape.fill(surface.opacity(hovering ? 0.98 : 0.94)))
        .overlay(shellShape.strokeBorder(hairline, lineWidth: 1))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture { IslandController.shared.setExpanded(true) }
    }

    // MARK: Expanded card

    private var expandedCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle()
                    .fill(status.daemonConnected ? okColor : dangerColor)
                    .frame(width: 8, height: 8)
                Text("AetherOS")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(textPrimary)
                Spacer()
                Button {
                    IslandController.shared.setExpanded(false)
                } label: {
                    Image(systemName: "chevron.up")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(textSecondary)
                        .frame(width: 22, height: 22)
                        .background(Circle().fill(textPrimary.opacity(0.08)))
                }
                .buttonStyle(.plain)
                .help("收起")
            }
            HStack(spacing: 8) {
                statChip(label: "内核", value: status.daemonConnected ? "已连接" : "未连接",
                         tint: status.daemonConnected ? okColor : dangerColor)
                statChip(label: "主题", value: themeLabel, tint: nil)
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                pillButton("打开主窗口", symbol: "macwindow", primary: true) {
                    ShellActions.showMainWindow()
                    IslandController.shared.setExpanded(false)
                }
                pillButton("今日", symbol: nil, primary: false) {
                    ShellActions.navigate("today")
                    IslandController.shared.setExpanded(false)
                }
                pillButton("设置", symbol: nil, primary: false) {
                    ShellActions.openSettings()
                    IslandController.shared.setExpanded(false)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 14)
        .frame(width: IslandController.expandedSize.width, height: IslandController.expandedSize.height, alignment: .topLeading)
        .background(shellShape.fill(surface))
        .overlay(shellShape.strokeBorder(hairline, lineWidth: 1))
    }

    private func statChip(label: String, value: String, tint: Color?) -> some View {
        HStack(spacing: 5) {
            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(textSecondary)
            Text(value)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(tint ?? textPrimary)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(textPrimary.opacity(0.06)))
    }

    private func pillButton(_ title: String, symbol: String?, primary: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let symbol {
                    Image(systemName: symbol).font(.system(size: 10.5, weight: .semibold))
                }
                Text(title).font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(primary ? accentContrast : textPrimary)
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(primary ? accent : textPrimary.opacity(0.08))
            )
        }
        .buttonStyle(.plain)
    }
}
