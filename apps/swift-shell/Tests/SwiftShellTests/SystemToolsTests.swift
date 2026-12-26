
import XCTest
@testable import SwiftShell

final class SystemToolsTests: XCTestCase {
    func testClipboardRoundTrip() async throws {
        _ = try await SystemTools.clipboard("write", text: "aether-clipboard-test")
        let read = try await SystemTools.clipboard("read", text: nil).objectValue
        XCTAssertEqual(read?["text"], .string("aether-clipboard-test"))
    }

    func testTelemetryShape() {
        let t = SystemTools.telemetry().objectValue
        XCTAssertNotNil(t?["cpu"])
        XCTAssertNotNil(t?["memory"])
        let mem = t?["memory"]?.objectValue
        XCTAssertGreaterThan(mem?["totalGb"]?.numberValue ?? 0, 0)
    }

    func testKillPortValidation() {
        XCTAssertThrowsError(try SystemTools.killPort(0))
        XCTAssertThrowsError(try SystemTools.killPort(70000))
    }

    func testOAuthLoopbackFlow() async throws {
        let state = "0123456789abcdef0123"
        // reset if leaked
        OAuthLoopback.cancel()

        let received = await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            var fired = false
            Task {
                try? await OAuthLoopback.listen(state: state) { hash in
                    if !fired { fired = true; cont.resume(returning: hash) }
                }
            }
            Task {   // client
                try? await Task.sleep(nanoseconds: 500_000_000)
                // GET / to fetch relay page.
                let getReq = """
                GET / HTTP/1.1\r
                Host: 127.0.0.1:5179\r
                \r

                """
                let getResp = sendRaw(getReq)
                XCTAssertTrue(getResp?.contains("200 OK") ?? false, getResp ?? "no response")
                XCTAssertTrue(getResp?.contains("nonce-") ?? false)
                // POST /callback with correct checks. Fetch nonce from page.
                let nonceRegex = try! NSRegularExpression(pattern: "nonce-([a-z0-9]+)")
                let page = getResp ?? ""
                let range = NSRange(page.startIndex..., in: page)
                var nonce = ""
                if let m = nonceRegex.firstMatch(in: page, range: range), let r = Range(m.range(at: 1), in: page) { nonce = String(page[r]) }
                let body = "state=\(state)&access_token=xyz&extra=1"
                let postReq = """
                POST /callback HTTP/1.1\r
                Host: 127.0.0.1:5179\r
                Origin: http://127.0.0.1:5179\r
                X-Aether-OAuth: \(nonce)\r
                Content-Length: \(body.utf8.count)\r
                Content-Type: application/x-www-form-urlencoded\r
                \r
                \(body)
                """
                let postResp = sendRaw(postReq)
                XCTAssertTrue(postResp?.contains("204 No Content") ?? false, postResp ?? "no response")
            }
            // timeout guard
            DispatchQueue.global().asyncAfter(deadline: .now() + 10) { cont.resume(returning: nil); }
        }
        let hash = try XCTUnwrap(received)
        XCTAssertTrue(hash.contains("access_token=xyz"), hash)
    }
}

func sendRaw(_ req: String) -> String? {
    var fd = socket(AF_INET, SOCK_STREAM, 0); guard fd >= 0 else { return nil }
    defer { close(fd); _ = fd }
    var addr = sockaddr_in(); addr.sin_family = sa_family_t(AF_INET); addr.sin_port = in_port_t(UInt16(5179).bigEndian); addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let ok = withUnsafePointer(to: &addr) { p in p.withMemoryRebound(to: sockaddr.self, capacity: 1) { s in connect(fd, s, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    guard ok == 0 else { return nil }
    _ = req.withCString { p in write(fd, p, strlen(p)) }
    var buf = [UInt8](repeating: 0, count: 65536); let n = read(fd, &buf, buf.count); guard n > 0 else { return nil }
    fd = -1
    return String(decoding: buf[0..<n], as: UTF8.self)
}
