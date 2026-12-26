import AppKit

/// Builds the app's native main menu (stage 1 AppKit shell).
///
/// `AppDelegate` owns `NSApp.mainMenu = ShellMenu.build()`; this type only
/// assembles the menus and points `NSApp.servicesMenu` / `NSApp.windowsMenu`
/// at the submenus AppKit expects (skipped when there is no `NSApp`, e.g. in a
/// plain `swift test` process). Every custom action funnels through
/// `ShellActions` so the native menu and the SwiftUI menu bar share one code
/// path — no appearance or routing logic lives here.
enum ShellMenu {

    // MARK: - Menu titles

    static let appMenuTitle = "AetherOS"
    static let editMenuTitle = "编辑"
    static let viewMenuTitle = "显示"
    static let windowMenuTitle = "窗口"

    /// `NSMenuItem.target` is a weak reference, so the target must be retained
    /// somewhere: one shared instance serves every custom item.
    private static let sharedTarget = ShellMenuTarget()

    /// Destinations of the "前往" submenu: (title, view id used by the web app).
    private static let destinations: [(title: String, view: String)] = [
        ("今日", "today"),
        ("对话", "chat"),
        ("任务", "tasks"),
        ("能力", "capabilities"),
        ("记忆", "memory"),
        ("智能体", "agent"),
        ("内核", "daemon"),
    ]

    /// Theme modes of the "主题" submenu: (title, ShellThemeMode value).
    private static let themeModes: [(title: String, mode: String)] = [
        ("跟随系统", "system"),
        ("浅色", "light"),
        ("深色", "dark"),
    ]

    // MARK: - Build

    static func build() -> NSMenu {
        let mainMenu = NSMenu()
        mainMenu.autoenablesItems = true

        let target = sharedTarget

        // AppKit fills this submenu with the system services; it must be handed
        // to NSApp.servicesMenu below.
        let servicesMenu = NSMenu(title: "服务")

        let appMenu = makeAppMenu(servicesMenu: servicesMenu, target: target)
        let editMenu = makeEditMenu()
        let viewMenu = makeViewMenu(target: target)
        let windowMenu = makeWindowMenu()

        for menu in [appMenu, editMenu, viewMenu, windowMenu] {
            let item = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
            item.submenu = menu
            mainMenu.addItem(item)
        }

        // `NSApp.mainMenu` is assigned by AppDelegate; here we only register the
        // two special menus. During a unit-test run NSApp may be nil — skip then.
        if let app = NSApp {
            app.servicesMenu = servicesMenu
            app.windowsMenu = windowMenu
        }

        return mainMenu
    }

    // MARK: - 应用菜单

    private static func makeAppMenu(servicesMenu: NSMenu, target: ShellMenuTarget) -> NSMenu {
        let menu = NSMenu(title: appMenuTitle)
        menu.autoenablesItems = true

        menu.addItem(item("关于 AetherOS",
                          action: #selector(ShellMenuTarget.showAboutPanel(_:)),
                          target: target))
        menu.addItem(.separator())

        menu.addItem(item("设置…",
                          action: #selector(ShellMenuTarget.openSettings(_:)),
                          key: ",",
                          target: target))
        menu.addItem(.separator())

        let servicesItem = NSMenuItem(title: servicesMenu.title, action: nil, keyEquivalent: "")
        servicesItem.submenu = servicesMenu
        menu.addItem(servicesItem)
        menu.addItem(.separator())

        // Standard app actions go down the responder chain (target nil).
        menu.addItem(item("隐藏 AetherOS", action: #selector(StandardMenuActions.hide(_:)), key: "h"))
        menu.addItem(item("隐藏其他",
                          action: #selector(StandardMenuActions.hideOtherApplications(_:)),
                          key: "h",
                          modifiers: [.command, .option]))
        menu.addItem(item("全部显示", action: #selector(StandardMenuActions.unhideAllApplications(_:))))
        menu.addItem(.separator())

        menu.addItem(item("退出 AetherOS",
                          action: #selector(ShellMenuTarget.quit(_:)),
                          key: "q",
                          target: target))

        return menu
    }

    // MARK: - 编辑

    private static func makeEditMenu() -> NSMenu {
        let menu = NSMenu(title: editMenuTitle)
        menu.autoenablesItems = true

        // All standard editing actions keep target == nil so the responder
        // chain resolves them — that is how WKWebView receives cut/copy/paste.
        menu.addItem(item("撤销", action: #selector(StandardMenuActions.undo(_:)), key: "z"))
        menu.addItem(item("重做", action: #selector(StandardMenuActions.redo(_:)), key: "z", modifiers: [.command, .shift]))
        menu.addItem(.separator())
        menu.addItem(item("剪切", action: #selector(StandardMenuActions.cut(_:)), key: "x"))
        menu.addItem(item("复制", action: #selector(StandardMenuActions.copy(_:)), key: "c"))
        menu.addItem(item("粘贴", action: #selector(StandardMenuActions.paste(_:)), key: "v"))
        menu.addItem(item("全选", action: #selector(StandardMenuActions.selectAll(_:)), key: "a"))

        return menu
    }

    // MARK: - 显示

    private static func makeViewMenu(target: ShellMenuTarget) -> NSMenu {
        let menu = NSMenu(title: viewMenuTitle)
        menu.autoenablesItems = true

        menu.addItem(item("重新载入界面",
                          action: #selector(ShellMenuTarget.reloadInterface(_:)),
                          key: "r",
                          target: target))
        menu.addItem(.separator())

        let goToItem = NSMenuItem(title: "前往", action: nil, keyEquivalent: "")
        goToItem.submenu = makeGoToMenu(target: target)
        menu.addItem(goToItem)

        let themeItem = NSMenuItem(title: "主题", action: nil, keyEquivalent: "")
        themeItem.submenu = makeThemeMenu(target: target)
        menu.addItem(themeItem)

        let companionItem = NSMenuItem(title: "桌面伴侣", action: nil, keyEquivalent: "")
        companionItem.submenu = makeCompanionMenu(target: target)
        menu.addItem(companionItem)

        return menu
    }

    private static func makeGoToMenu(target: ShellMenuTarget) -> NSMenu {
        let menu = NSMenu(title: "前往")
        menu.autoenablesItems = true

        for (offset, destination) in destinations.enumerated() {
            menu.addItem(item(destination.title,
                              action: #selector(ShellMenuTarget.navigate(_:)),
                              key: "\(offset + 1)",
                              target: target,
                              represented: destination.view))
        }

        return menu
    }

    private static func makeThemeMenu(target: ShellMenuTarget) -> NSMenu {
        let menu = NSMenu(title: "主题")
        menu.autoenablesItems = true

        for entry in themeModes {
            menu.addItem(item(entry.title,
                              action: #selector(ShellMenuTarget.setThemeMode(_:)),
                              target: target,
                              represented: entry.mode))
        }

        return menu
    }

    private static func makeCompanionMenu(target: ShellMenuTarget) -> NSMenu {
        let menu = NSMenu(title: "桌面伴侣")
        menu.autoenablesItems = true

        // Titles flip between 显示/隐藏 in `refreshStates` as visibility changes.
        menu.addItem(item("显示桌宠",
                          action: #selector(ShellMenuTarget.togglePet(_:)),
                          target: target,
                          represented: "pet"))
        menu.addItem(item("显示灵动岛",
                          action: #selector(ShellMenuTarget.toggleIsland(_:)),
                          target: target,
                          represented: "island"))

        return menu
    }

    // MARK: - State sync

    /// Re-applies theme checkmarks and the 桌宠/灵动岛 verbs. `AppDelegate` calls
    /// this on launch and whenever `ShellStatus` changes.
    static func refreshStates(in mainMenu: NSMenu?) {
        guard let mainMenu,
              let viewMenu = mainMenu.item(withTitle: viewMenuTitle)?.submenu else { return }
        let status = ShellStatus.shared

        if let themeMenu = viewMenu.item(withTitle: "主题")?.submenu {
            for item in themeMenu.items {
                guard let mode = item.representedObject as? String else { continue }
                item.state = mode == status.themeMode ? .on : .off
            }
        }

        if let companion = viewMenu.item(withTitle: "桌面伴侣")?.submenu {
            for item in companion.items {
                guard let kind = item.representedObject as? String else { continue }
                switch kind {
                case "pet": item.title = status.petVisible ? "隐藏桌宠" : "显示桌宠"
                case "island": item.title = status.islandVisible ? "隐藏灵动岛" : "显示灵动岛"
                default: break
                }
            }
        }
    }

    // MARK: - 窗口

    private static func makeWindowMenu() -> NSMenu {
        let menu = NSMenu(title: windowMenuTitle)
        menu.autoenablesItems = true

        menu.addItem(item("最小化", action: #selector(StandardMenuActions.performMiniaturize(_:)), key: "m"))
        menu.addItem(item("缩放", action: #selector(StandardMenuActions.performZoom(_:))))
        menu.addItem(.separator())
        menu.addItem(item("前置全部", action: #selector(StandardMenuActions.arrangeInFront(_:))))
        menu.addItem(item("进入全屏",
                          action: #selector(StandardMenuActions.toggleFullScreen(_:)),
                          key: "f",
                          modifiers: [.command, .control]))

        return menu
    }

    // MARK: - Item factory

    private static func item(
        _ title: String,
        action: Selector?,
        key: String = "",
        modifiers: NSEvent.ModifierFlags = [.command],
        target: AnyObject? = nil,
        represented: Any? = nil
    ) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        if !key.isEmpty {
            item.keyEquivalentModifierMask = modifiers
        }
        item.target = target
        item.representedObject = represented
        return item
    }
}

// MARK: - Standard responder-chain selectors

/// Selectors of the standard AppKit actions we leave on the responder chain
/// (target == nil), so WKWebView/NSWindow/the focused responder handle them.
/// Declared here only so `#selector` can name them instead of string literals;
/// nothing conforms to this protocol and nothing is ever sent to it directly.
@objc private protocol StandardMenuActions: NSObjectProtocol {
    func undo(_ sender: Any?)
    func redo(_ sender: Any?)
    func cut(_ sender: Any?)
    func copy(_ sender: Any?)
    func paste(_ sender: Any?)
    func selectAll(_ sender: Any?)
    func hide(_ sender: Any?)
    func hideOtherApplications(_ sender: Any?)
    func unhideAllApplications(_ sender: Any?)
    func performMiniaturize(_ sender: Any?)
    func performZoom(_ sender: Any?)
    func arrangeInFront(_ sender: Any?)
    func toggleFullScreen(_ sender: Any?)
}

// MARK: - Action target

/// Receives clicks from the custom (non responder-chain) menu items and
/// forwards them to `ShellActions`. No `validateMenuItem(_:)` here on purpose:
/// the items are never dimmed, and all state changes stay in `ShellActions`.
@objc private final class ShellMenuTarget: NSObject {

    @objc func showAboutPanel(_ sender: NSMenuItem) {
        ShellActions.showAboutPanel()
    }

    @objc func openSettings(_ sender: NSMenuItem) {
        ShellActions.openSettings()
    }

    @objc func quit(_ sender: NSMenuItem) {
        ShellActions.quit()
    }

    @objc func reloadInterface(_ sender: NSMenuItem) {
        ShellActions.reloadInterface()
    }

    @objc func navigate(_ sender: NSMenuItem) {
        guard let view = sender.representedObject as? String else { return }
        ShellActions.navigate(view)
    }

    @objc func setThemeMode(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? String else { return }
        ShellActions.setThemeMode(mode)
    }

    @objc func togglePet(_ sender: NSMenuItem) {
        ShellActions.togglePet()
    }

    @objc func toggleIsland(_ sender: NSMenuItem) {
        ShellActions.toggleIsland()
    }
}
