import XCTest
@testable import SwiftShell

final class IslandControllerTests: XCTestCase {
    func testOriginCentersHorizontallyAndHangsFromTop() {
        let screen = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let origin = IslandController.origin(for: NSSize(width: 214, height: 32), screenFrame: screen, topInset: 0)
        XCTAssertEqual(origin.x, 613)   // (1440 - 214) / 2
        XCTAssertEqual(origin.y, 868)   // 900 - 32
    }

    func testOriginHonorsNotchInset() {
        let screen = NSRect(x: 0, y: 0, width: 1512, height: 982)
        let origin = IslandController.origin(for: NSSize(width: 392, height: 178), screenFrame: screen, topInset: 37)
        XCTAssertEqual(origin.x, (1512 - 392) / 2)
        XCTAssertEqual(origin.y, 982 - 37 - 178)
    }

    func testOriginOnSecondaryDisplayWithOffset() {
        let screen = NSRect(x: 1440, y: 120, width: 1200, height: 800)
        let origin = IslandController.origin(for: NSSize(width: 214, height: 32), screenFrame: screen, topInset: 0)
        XCTAssertEqual(origin.x, 1440 + (1200 - 214) / 2)
        XCTAssertEqual(origin.y, 120 + 800 - 32)
    }

    func testNegativeInsetIsClampedToZero() {
        let screen = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let origin = IslandController.origin(for: NSSize(width: 214, height: 32), screenFrame: screen, topInset: -10)
        XCTAssertEqual(origin.y, 868)
    }

    func testThemeNormalization() {
        XCTAssertEqual(ShellThemeMode.normalized("DARK"), "dark")
        XCTAssertEqual(ShellThemeMode.normalized("light"), "light")
        XCTAssertEqual(ShellThemeMode.normalized(nil), "system")
        XCTAssertEqual(ShellThemeMode.normalized("solarized"), "system")
        XCTAssertNil(ShellThemeMode.appearance(for: "system"))
        XCTAssertEqual(ShellThemeMode.appearance(for: "dark")?.name, .darkAqua)
        XCTAssertEqual(ShellThemeMode.appearance(for: "light")?.name, .aqua)
    }
}
