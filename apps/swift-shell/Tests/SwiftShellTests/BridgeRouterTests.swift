import XCTest
@testable import SwiftShell

final class BridgeRouterTests: XCTestCase {
    func testRoutingAgainstIsolatedDaemon() async throws {
        let socketPath = ProcessInfo.processInfo.environment["AETHER_TEST_SOCKET_PATH"] ?? "/tmp/aether-swift-test.sock"
        guard FileManager.default.fileExists(atPath: socketPath) else { throw XCTSkip("no test daemon") }
        setenv("AETHER_SOCKET_PATH", socketPath, 1)

        let router = BridgeRouter.shared

        // Mechanical appOp channel.
        let settings = try await router.invoke(channel: "get_app_settings", args: [:])?.objectValue
        XCTAssertNotNil(settings)

        // Mechanical appOp channel that returns a list shape.
        let catalog = try await router.invoke(channel: "list_app_catalog", args: [:])?.objectValue
        XCTAssertNotNil(catalog?["apps"])

        // Conversation create + read + delete through the ported paths.
        let created = try await router.invoke(channel: "create_conversation", args: ["mode": .string("work"), "label": .string("swift-test")])?.objectValue
        let id = created?["sessionId"]?.stringValue ?? ""
        XCTAssertFalse(id.isEmpty)
        let conv = try await router.invoke(channel: "get_conversation", args: ["instanceId": .string(id)])
        XCTAssertNotNil(conv)
        let renamed = try await router.invoke(channel: "rename_conversation", args: ["instanceId": .string(id), "name": .string("swift-test-2")])
        XCTAssertNotNil(renamed)
        let deleted = try await router.invoke(channel: "delete_conversation", args: ["instanceId": .string(id)])
        XCTAssertEqual(deleted, .bool(true))

        // Unknown channels throw an honest error instead of pretending.
        do {
            _ = try await router.invoke(channel: "definitely_not_a_channel", args: [:])
            XCTFail("expected unsupported error")
        } catch let e as DaemonError {
            if case .unsupported = e { } else { XCTFail("wrong error kind: \(e)") }
        }
    }
}
