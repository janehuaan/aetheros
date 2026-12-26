
import XCTest
@testable import SwiftShell

final class PetCompanionTests: XCTestCase {
    func testPetChannels() async throws {
        let router = BridgeRouter.shared

        let status = try await router.invoke(channel: "get_proactive_status", args: [:])?.objectValue
        XCTAssertNotNil(status)
        XCTAssertEqual(status?["enabled"], .bool(true))

        let enabled = try await router.invoke(channel: "set_proactive_enabled", args: ["enabled": .bool(false)])?.objectValue
        XCTAssertEqual(enabled?["enabled"], .bool(false))

        let snooze = try await router.invoke(channel: "snooze_proactive", args: ["minutes": .number(30)])?.objectValue
        XCTAssertGreaterThan(snooze?["snoozeUntil"]?.numberValue ?? 0, Date().timeIntervalSince1970 * 1000)

        let dismissed = try await router.invoke(channel: "dismiss_proactive_nudge", args: [:])
        XCTAssertEqual(dismissed, .bool(false))

        _ = try await router.invoke(channel: "set_proactive_enabled", args: ["enabled": .bool(true)])

        let visual = try await router.invoke(channel: "set_visual_perception_enabled", args: ["enabled": .bool(true)])?.objectValue
        XCTAssertEqual(visual?["visualPerceptionEnabled"], .bool(true))

        let shown = try await router.invoke(channel: "show_pet_window", args: [:])
        XCTAssertEqual(shown, .bool(true))
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        let visible = try await router.invoke(channel: "get_pet_window_state", args: [:])
        XCTAssertEqual(visible, .bool(true))

        let expanded = try await router.invoke(channel: "set_pet_expanded", args: ["expanded": .bool(true)])
        XCTAssertEqual(expanded, .bool(true))

        let ctx = try await router.invoke(channel: "get_pet_companion_context", args: [:])?.objectValue
        XCTAssertEqual(ctx?["expanded"], .bool(true))

        _ = try await router.invoke(channel: "set_pet_expanded", args: ["expanded": .bool(false)])
        _ = try await router.invoke(channel: "hide_pet_window", args: [:])
    }
}

// MARK: - Geometry / position memory / context menu (pure, no NSApp needed)

extension PetCompanionTests {
    private static let screenA = NSRect(x: 0, y: 0, width: 1440, height: 900)
    private static let screenB = NSRect(x: 1440, y: 0, width: 1920, height: 1080)
    private static let compact = PetCompanion.compactSize

    private func makeDefaults() -> (UserDefaults, String) {
        let name = "PetCompanionTests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return (d, name)
    }

    private func assertNoEmoji(_ text: String, file: StaticString = #filePath, line: UInt = #line) {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (0x1F000...0x1FAFF).contains(v) || (0x2600...0x27BF).contains(v) || v == 0xFE0F {
                XCTFail("unexpected emoji scalar U+\(String(v, radix: 16)) in \(text)", file: file, line: line)
            }
        }
    }

    // MARK: clampedOrigin

    func testClampedOriginLeavesInBoundsOriginAlone() {
        let origin = NSPoint(x: 400, y: 300)
        let result = PetCompanion.clampedOrigin(origin, size: Self.compact, screens: [Self.screenA])
        XCTAssertEqual(result, origin)
    }

    func testClampedOriginClampsOverflowWithMargin() {
        // Off the left/bottom edge.
        let low = PetCompanion.clampedOrigin(NSPoint(x: -500, y: -500), size: Self.compact, screens: [Self.screenA])
        XCTAssertEqual(low.x, 12)
        XCTAssertEqual(low.y, 12)
        // Off the right/top edge.
        let high = PetCompanion.clampedOrigin(NSPoint(x: 5000, y: 5000), size: Self.compact, screens: [Self.screenA])
        XCTAssertEqual(high.x, 1440 - Self.compact.width - 12)
        XCTAssertEqual(high.y, 900 - Self.compact.height - 12)
    }

    func testClampedOriginKeepsOriginOnIntersectingScreen() {
        let origin = NSPoint(x: 2000, y: 400)
        let result = PetCompanion.clampedOrigin(origin, size: Self.compact, screens: [Self.screenA, Self.screenB])
        XCTAssertEqual(result, origin)
    }

    func testClampedOriginPicksNearestScreenWhenSavedScreenIsGone() {
        // Saved on a third display to the right that no longer exists.
        let origin = NSPoint(x: 4200, y: 600)
        let result = PetCompanion.clampedOrigin(origin, size: Self.compact, screens: [Self.screenA, Self.screenB])
        // Nearest remaining screen is B; origin gets clamped into B with 12pt margin.
        XCTAssertEqual(result.x, Self.screenB.maxX - Self.compact.width - 12)
        XCTAssertEqual(result.y, 600)
    }

    func testClampedOriginFallsBackToOnlyScreenWhenAllOthersUnplugged() {
        let origin = NSPoint(x: 3000, y: 2000)
        let result = PetCompanion.clampedOrigin(origin, size: Self.compact, screens: [Self.screenA])
        XCTAssertEqual(result.x, Self.screenA.maxX - Self.compact.width - 12)
        XCTAssertEqual(result.y, Self.screenA.maxY - Self.compact.height - 12)
    }

    func testClampedOriginWithoutScreensReturnsInput() {
        let origin = NSPoint(x: 777, y: -42)
        XCTAssertEqual(PetCompanion.clampedOrigin(origin, size: Self.compact, screens: []), origin)
    }

    func testClampedOriginSmallScreenPinsToMarginInsteadOfInverting() {
        let tiny = NSRect(x: 0, y: 0, width: 100, height: 100)
        let result = PetCompanion.clampedOrigin(NSPoint(x: 50, y: 50), size: Self.compact, screens: [tiny])
        XCTAssertEqual(result.x, 12)
        XCTAssertEqual(result.y, 12)
    }

    func testDefaultOriginUsesBottomRightMargins() {
        let origin = PetCompanion.defaultOrigin(size: Self.compact, screens: [Self.screenA])
        XCTAssertEqual(origin.x, 1440 - Self.compact.width - 20)
        XCTAssertEqual(origin.y, 18)
        XCTAssertEqual(PetCompanion.defaultOrigin(size: Self.compact, screens: []), .zero)
    }

    // MARK: persistedOrigin / persistOrigin

    func testPersistedOriginRoundTrip() {
        let (defaults, name) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertNil(PetCompanion.persistedOrigin(in: defaults))
        PetCompanion.persistOrigin(NSPoint(x: 321, y: 654), in: defaults)
        XCTAssertEqual(PetCompanion.persistedOrigin(in: defaults), NSPoint(x: 321, y: 654))
        XCTAssertNotNil(defaults.object(forKey: "AetherPetOriginX"))
        XCTAssertNotNil(defaults.object(forKey: "AetherPetOriginY"))
    }

    func testPersistedOriginAcceptsZeroAndRequiresBothKeys() {
        let (defaults, name) = makeDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        PetCompanion.persistOrigin(.zero, in: defaults)
        XCTAssertEqual(PetCompanion.persistedOrigin(in: defaults), .zero)

        // One key missing => treated as not saved.
        defaults.removeObject(forKey: "AetherPetOriginY")
        XCTAssertNil(PetCompanion.persistedOrigin(in: defaults))
    }

    // MARK: context menu

    func testContextMenuSpecCollapsed() {
        let spec = PetCompanion.contextMenuSpec(expanded: false, proactiveEnabled: true, visualPerceptionEnabled: false)
        XCTAssertEqual(spec.count, 8)
        // Row 0: expand toggle
        XCTAssertEqual(spec[0].command, .toggleExpanded)
        XCTAssertEqual(spec[0].title, "展开桌面伴侣")
        XCTAssertEqual(spec[0].symbolName, "bubble.left.and.bubble.right")
        XCTAssertNil(spec[0].isToggleOn)
        // Row 1: scan
        XCTAssertEqual(spec[1].command, .scan)
        XCTAssertEqual(spec[1].title, "立即主动洞察当前桌面")
        XCTAssertEqual(spec[1].symbolName, "sparkles")
        // Row 2: separator
        XCTAssertTrue(spec[2].isSeparator)
        // Row 3: proactive toggle
        XCTAssertEqual(spec[3].command, .toggleProactive)
        XCTAssertEqual(spec[3].title, "主动式 AI 感知")
        XCTAssertEqual(spec[3].isToggleOn, true)
        // Row 4: visual perception toggle
        XCTAssertEqual(spec[4].command, .toggleVisualPerception)
        XCTAssertEqual(spec[4].title, "屏幕视觉感知")
        XCTAssertEqual(spec[4].isToggleOn, false)
        // Row 5: separator
        XCTAssertTrue(spec[5].isSeparator)
        // Row 6: open main window
        XCTAssertEqual(spec[6].command, .openMainWindow)
        XCTAssertEqual(spec[6].title, "打开 AetherOS 主窗口")
        XCTAssertEqual(spec[6].symbolName, "macwindow")
        // Row 7: hide
        XCTAssertEqual(spec[7].command, .hide)
        XCTAssertEqual(spec[7].title, "隐藏桌宠")
        XCTAssertEqual(spec[7].symbolName, "eye.slash")
        for item in spec where !item.isSeparator {
            assertNoEmoji(item.title)
            XCTAssertNotNil(item.symbolName)
            XCTAssertFalse(item.title.isEmpty)
        }
    }

    func testContextMenuSpecExpandedSwapsTitleAndSymbol() {
        let spec = PetCompanion.contextMenuSpec(expanded: true, proactiveEnabled: false, visualPerceptionEnabled: true)
        XCTAssertEqual(spec[0].command, .toggleExpanded)
        XCTAssertEqual(spec[0].title, "收起桌面伴侣")
        XCTAssertEqual(spec[0].symbolName, "arrow.down.right.and.arrow.up.left")
        XCTAssertEqual(spec[3].isToggleOn, false)
        XCTAssertEqual(spec[4].isToggleOn, true)
        assertNoEmoji(spec[0].title)
    }

    func testBuildContextMenuItemsTitlesStatesImagesAndSeparators() {
        let menu = PetCompanion.buildContextMenu(expanded: false, proactiveEnabled: true, visualPerceptionEnabled: false, target: nil)
        XCTAssertEqual(menu.items.count, 8)
        // Separators appear exactly at indices 2 and 5.
        XCTAssertTrue(menu.items[2].isSeparatorItem)
        XCTAssertTrue(menu.items[5].isSeparatorItem)
        XCTAssertFalse(menu.items[0].isSeparatorItem)

        XCTAssertEqual(menu.items[0].title, "展开桌面伴侣")
        XCTAssertEqual(menu.items[0].action, #selector(PetCompanion.menuToggleExpanded))
        XCTAssertEqual(menu.items[1].title, "立即主动洞察当前桌面")
        XCTAssertEqual(menu.items[1].action, #selector(PetCompanion.menuScan))
        XCTAssertEqual(menu.items[3].title, "主动式 AI 感知")
        XCTAssertEqual(menu.items[3].action, #selector(PetCompanion.menuToggleProactive))
        XCTAssertEqual(menu.items[3].state, .on)
        XCTAssertEqual(menu.items[4].title, "屏幕视觉感知")
        XCTAssertEqual(menu.items[4].action, #selector(PetCompanion.menuToggleVisualPerception))
        XCTAssertEqual(menu.items[4].state, .off)
        XCTAssertEqual(menu.items[6].title, "打开 AetherOS 主窗口")
        XCTAssertEqual(menu.items[6].action, #selector(PetCompanion.menuOpenMainWindow))
        XCTAssertEqual(menu.items[7].title, "隐藏桌宠")
        XCTAssertEqual(menu.items[7].action, #selector(PetCompanion.menuHide))

        for item in menu.items where !item.isSeparatorItem {
            assertNoEmoji(item.title)
            XCTAssertNotNil(item.image, "expected SF Symbol image for \(item.title)")
        }
    }
}
