import XCTest
import AppKit
@testable import SwiftShell

final class ShellMenuTests: XCTestCase {

    /// Built once: `build()` may touch `NSApp.servicesMenu` / `NSApp.windowsMenu`
    /// when an NSApplication exists, so avoid repeating that side effect.
    /// Nothing here ever performs a menu item's action.
    private static let menu = ShellMenu.build()

    // MARK: - Helpers

    private func topSubmenu(_ index: Int) throws -> NSMenu {
        try XCTUnwrap(Self.menu.items[index].submenu, "top-level item \(index) has no submenu")
    }

    private func item(titled title: String, in menu: NSMenu) throws -> NSMenuItem {
        try XCTUnwrap(menu.items.first { !$0.isSeparatorItem && $0.title == title },
                      "no menu item titled \(title)")
    }

    private func submenu(titled title: String, in menu: NSMenu) throws -> NSMenu {
        try XCTUnwrap(try item(titled: title, in: menu).submenu,
                      "item \(title) has no submenu")
    }

    private func nonSeparatorTitles(in menu: NSMenu) -> [String] {
        menu.items.filter { !$0.isSeparatorItem }.map(\.title)
    }

    private func allItems(in menu: NSMenu) -> [NSMenuItem] {
        menu.items + menu.items.compactMap { $0.submenu }.flatMap { allItems(in: $0) }
    }

    // MARK: - Structure

    func testTopLevelMenuOrderAndTitles() throws {
        XCTAssertEqual(Self.menu.items.count, 4)
        XCTAssertEqual(Self.menu.items.map(\.title), ["AetherOS", "编辑", "显示", "窗口"])
        for (index, item) in Self.menu.items.enumerated() {
            XCTAssertNotNil(item.submenu, "top-level item \(index) should own a submenu")
        }
        XCTAssertTrue(Self.menu.autoenablesItems)
        XCTAssertTrue(try topSubmenu(0).autoenablesItems)
        XCTAssertTrue(try topSubmenu(1).autoenablesItems)
        XCTAssertTrue(try topSubmenu(2).autoenablesItems)
        XCTAssertTrue(try topSubmenu(3).autoenablesItems)
    }

    // MARK: - 应用菜单

    func testAppMenuItems() throws {
        let app = try topSubmenu(0)

        let about = try item(titled: "关于 AetherOS", in: app)
        XCTAssertNotNil(about.action)
        XCTAssertNotNil(about.target)

        let settings = try item(titled: "设置…", in: app)
        XCTAssertEqual(settings.keyEquivalent, ",")
        XCTAssertEqual(settings.keyEquivalentModifierMask, [.command])
        XCTAssertNotNil(settings.action)
        XCTAssertNotNil(settings.target)

        let hide = try item(titled: "隐藏 AetherOS", in: app)
        XCTAssertEqual(hide.keyEquivalent, "h")
        XCTAssertEqual(hide.keyEquivalentModifierMask, [.command])
        XCTAssertEqual(hide.action, NSSelectorFromString("hide:"))
        XCTAssertNil(hide.target)

        let hideOthers = try item(titled: "隐藏其他", in: app)
        XCTAssertEqual(hideOthers.keyEquivalent, "h")
        XCTAssertEqual(hideOthers.keyEquivalentModifierMask, [.command, .option])
        XCTAssertEqual(hideOthers.action, NSSelectorFromString("hideOtherApplications:"))
        XCTAssertNil(hideOthers.target)

        let showAll = try item(titled: "全部显示", in: app)
        XCTAssertEqual(showAll.action, NSSelectorFromString("unhideAllApplications:"))
        XCTAssertNil(showAll.target)

        let services = try submenu(titled: "服务", in: app)
        XCTAssertEqual(services.title, "服务")

        let quit = try item(titled: "退出 AetherOS", in: app)
        XCTAssertEqual(quit.keyEquivalent, "q")
        XCTAssertEqual(quit.keyEquivalentModifierMask, [.command])
        XCTAssertNotNil(quit.action)
        XCTAssertNotNil(quit.target)

        XCTAssertEqual(nonSeparatorTitles(in: app),
                       ["关于 AetherOS", "设置…", "服务", "隐藏 AetherOS", "隐藏其他", "全部显示", "退出 AetherOS"])
    }

    // MARK: - 编辑

    func testEditMenuUsesResponderChain() throws {
        let edit = try topSubmenu(1)

        let expected: [(title: String, selector: Selector, key: String, modifiers: NSEvent.ModifierFlags)] = [
            ("撤销", NSSelectorFromString("undo:"), "z", [.command]),
            ("重做", NSSelectorFromString("redo:"), "z", [.command, .shift]),
            ("剪切", NSSelectorFromString("cut:"), "x", [.command]),
            ("复制", NSSelectorFromString("copy:"), "c", [.command]),
            ("粘贴", NSSelectorFromString("paste:"), "v", [.command]),
            ("全选", NSSelectorFromString("selectAll:"), "a", [.command]),
        ]

        for entry in expected {
            let menuItem = try item(titled: entry.title, in: edit)
            XCTAssertEqual(menuItem.action, entry.selector, "\(entry.title) selector")
            XCTAssertNil(menuItem.target, "\(entry.title) must go down the responder chain")
            XCTAssertEqual(menuItem.keyEquivalent, entry.key, "\(entry.title) key")
            XCTAssertEqual(menuItem.keyEquivalentModifierMask, entry.modifiers, "\(entry.title) modifiers")
        }

        XCTAssertEqual(nonSeparatorTitles(in: edit),
                       ["撤销", "重做", "剪切", "复制", "粘贴", "全选"])
        // 撤销/重做 are separated from the clipboard group.
        XCTAssertTrue(edit.items[2].isSeparatorItem)
    }

    // MARK: - 显示

    func testViewMenuReloadItem() throws {
        let view = try topSubmenu(2)

        let reload = try item(titled: "重新载入界面", in: view)
        XCTAssertEqual(reload.keyEquivalent, "r")
        XCTAssertEqual(reload.keyEquivalentModifierMask, [.command])
        XCTAssertNotNil(reload.action)
        XCTAssertNotNil(reload.target)

        XCTAssertEqual(nonSeparatorTitles(in: view), ["重新载入界面", "前往", "主题", "桌面伴侣"])
    }

    func testGoToSubmenu() throws {
        let view = try topSubmenu(2)
        let goTo = try submenu(titled: "前往", in: view)

        XCTAssertEqual(nonSeparatorTitles(in: goTo), ["今日", "对话", "任务", "能力", "记忆", "智能体", "内核"])
        XCTAssertEqual(goTo.items.count, 7)

        let domains = ["today", "chat", "tasks", "capabilities", "memory", "agent", "daemon"]
        for (index, menuItem) in goTo.items.enumerated() {
            XCTAssertEqual(menuItem.keyEquivalent, "\(index + 1)")
            XCTAssertEqual(menuItem.keyEquivalentModifierMask, [.command])
            XCTAssertNotNil(menuItem.action)
            XCTAssertNotNil(menuItem.target)
            XCTAssertEqual(menuItem.representedObject as? String, domains[index])
        }
    }

    func testThemeSubmenu() throws {
        let view = try topSubmenu(2)
        let theme = try submenu(titled: "主题", in: view)

        XCTAssertEqual(nonSeparatorTitles(in: theme), ["跟随系统", "浅色", "深色"])
        XCTAssertEqual(theme.items.count, 3)
        XCTAssertEqual(theme.items.compactMap { $0.representedObject as? String }, ["system", "light", "dark"])
        for menuItem in theme.items {
            XCTAssertNotNil(menuItem.action)
            XCTAssertNotNil(menuItem.target)
        }
    }

    func testCompanionSubmenu() throws {
        let view = try topSubmenu(2)
        let companion = try submenu(titled: "桌面伴侣", in: view)

        XCTAssertEqual(companion.items.count, 2)
        XCTAssertEqual(nonSeparatorTitles(in: companion), ["显示桌宠", "显示灵动岛"])
        XCTAssertEqual(companion.items.map { $0.representedObject as? String }, ["pet", "island"])
        for menuItem in companion.items {
            XCTAssertNotNil(menuItem.action)
            XCTAssertNotNil(menuItem.target)
        }
    }

    func testRefreshStatesAppliesThemeChecksAndCompanionVerbs() throws {
        let status = ShellStatus.shared
        let menu = ShellMenu.build()
        defer {
            status.setThemeMode("system")
            status.setPet(visible: false, expanded: false)
            status.setIslandVisible(false)
            ShellMenu.refreshStates(in: menu)
        }

        let view = try XCTUnwrap(menu.item(withTitle: ShellMenu.viewMenuTitle)?.submenu)
        let theme = try submenu(titled: "主题", in: view)
        let companion = try submenu(titled: "桌面伴侣", in: view)

        status.setThemeMode("dark")
        status.setPet(visible: true, expanded: false)
        status.setIslandVisible(true)
        ShellMenu.refreshStates(in: menu)

        for item in theme.items {
            let mode = item.representedObject as? String
            XCTAssertEqual(item.state, mode == "dark" ? .on : .off, "theme item \(mode ?? "?")")
        }
        XCTAssertEqual(companion.items.map { $0.title }, ["隐藏桌宠", "隐藏灵动岛"])

        status.setThemeMode("light")
        status.setPet(visible: false, expanded: false)
        ShellMenu.refreshStates(in: menu)

        XCTAssertEqual(theme.items.first { ($0.representedObject as? String) == "light" }?.state, .on)
        XCTAssertEqual(theme.items.first { ($0.representedObject as? String) == "dark" }?.state, .off)
        XCTAssertEqual(companion.items.map { $0.title }, ["显示桌宠", "隐藏灵动岛"])
    }

    // MARK: - 窗口

    func testWindowMenuItems() throws {
        let window = try topSubmenu(3)

        let minimize = try item(titled: "最小化", in: window)
        XCTAssertEqual(minimize.keyEquivalent, "m")
        XCTAssertEqual(minimize.keyEquivalentModifierMask, [.command])
        XCTAssertEqual(minimize.action, NSSelectorFromString("performMiniaturize:"))
        XCTAssertNil(minimize.target)

        let zoom = try item(titled: "缩放", in: window)
        XCTAssertEqual(zoom.action, NSSelectorFromString("performZoom:"))
        XCTAssertNil(zoom.target)

        let front = try item(titled: "前置全部", in: window)
        XCTAssertEqual(front.action, NSSelectorFromString("arrangeInFront:"))
        XCTAssertNil(front.target)

        let fullScreen = try item(titled: "进入全屏", in: window)
        XCTAssertEqual(fullScreen.keyEquivalent, "f")
        XCTAssertEqual(fullScreen.keyEquivalentModifierMask, [.command, .control])
        XCTAssertEqual(fullScreen.action, NSSelectorFromString("toggleFullScreen:"))
        XCTAssertNil(fullScreen.target)

        XCTAssertEqual(nonSeparatorTitles(in: window), ["最小化", "缩放", "前置全部", "进入全屏"])
    }

    // MARK: - Hygiene

    func testNoEmptyTitlesAndNoEmoji() {
        let emojiRanges: [ClosedRange<UInt32>] = [
            0x1F000...0x1FAFF, // emoticons, pictographs, transport, supplemental
            0x2600...0x27BF,   // misc symbols + dingbats
            0x2B00...0x2BFF,   // misc symbols and arrows
            0xFE00...0xFE0F,   // variation selectors
            0x200D...0x200D,   // zero-width joiner
        ]

        for item in allItems(in: Self.menu) where !item.isSeparatorItem {
            let title = item.title
            XCTAssertFalse(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                           "menu item has an empty title (action: \(String(describing: item.action)))")
            for scalar in title.unicodeScalars {
                XCTAssertFalse(emojiRanges.contains { $0.contains(scalar.value) },
                               "menu title \"\(title)\" contains emoji scalar U+\(String(scalar.value, radix: 16))")
            }
        }
    }
}
