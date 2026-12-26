import XCTest
@testable import SwiftShell

final class DaemonClientTests: XCTestCase {
    func testHealthListCreateApp() async throws {
        let socketPath = ProcessInfo.processInfo.environment["AETHER_TEST_SOCKET_PATH"] ?? "/tmp/aether-swift-test.sock"
        guard FileManager.default.fileExists(atPath: socketPath) else { throw XCTSkip("no test daemon") }

        let health = try await requestDaemonOnce("health", socketPath: socketPath, timeoutMs: 5_000)
        XCTAssertEqual(health["ok"]?.boolValue, true)
        XCTAssertEqual(health["protocolVersion"]?.numberValue, 1)
        print("health.version:", health["version"]?.stringValue ?? "?")

        let listed = try await requestDaemonOnce("list_sessions", socketPath: socketPath, timeoutMs: 5_000)
        let sessions = listed["sessions"]?.arrayValue ?? []
        print("session count:", sessions.count)

        // App-level: default workspace + a session in in-memory mode, then read capabilities.
        let sockEnv = socketPath
        // route DaemonClient to test socket
        let oldEnv = ProcessInfo.processInfo.environment["AETHER_SOCKET_PATH"]
        _ = oldEnv
        setenv("AETHER_SOCKET_PATH", sockEnv, 1)

        let ws = try await DaemonClient.shared.appOp("default_chat_workspace", timeoutMs: 5_000)
        let cwd = ws.stringValue ?? NSHomeDirectory()
        print("default chat workspace:", cwd)

        let created = try await DaemonClient.shared.request("create_session", fields: [
            "cwd": .string(cwd), "mode": .string("chat"), "inMemory": .bool(true),
        ], timeoutMs: 5_000)
        let sessionId = created["sessionId"]?.stringValue ?? ""
        XCTAssertFalse(sessionId.isEmpty)
        print("created session:", sessionId)

        let caps = try await DaemonClient.shared.appOp("get_conversation_capabilities", ["instanceId": .string(sessionId)], timeoutMs: 10_000)
        print("capabilities keys:", caps.objectValue?.keys.sorted().prefix(8) ?? [])

        _ = try await DaemonClient.shared.request("delete_session", fields: ["sessionId": .string(sessionId)], timeoutMs: 5_000)
    }

    func testJSONValueRoundTrip() {
        let v = JSONValue.object(["a": .number(1), "b": .array([.bool(true), .string("x")])])
        let s = v.serialized()
        let back = JSONValue.parse(s)
        XCTAssertEqual(back, v)
    }
}
