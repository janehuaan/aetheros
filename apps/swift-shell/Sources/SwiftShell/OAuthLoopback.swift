import Foundation

/// Port of `apps/desktop/electron/oauth-loopback.ts`.
/// Loopback OAuth receiver on `http://127.0.0.1:5179`. GET `/` serves the fragment relay page;
/// POST `/callback` receives `location.hash`. Requires matching `state`, `access_token`,
/// `X-Aether-OAuth` nonce, `Origin`, Host `127.0.0.1:5179`. One pending server; 5 min expiry;
/// `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, CSP; 16 KB body cap; `accepted` flag.
enum OAuthLoopback {
    static let origin = "http://127.0.0.1:5179"
    static let port: UInt16 = 5179
    private static let lock = NSLock()
    private static var active = false

    static func listen(state: String, onHash: @escaping (String) -> Void) async throws {
        guard state.range(of: "^[A-Za-z0-9_-]{16,256}$", options: .regularExpression) != nil else {
            throw DaemonError.invalidRequest("Invalid OAuth state")
        }
        lock.lock(); let already = active; lock.unlock()
        guard !already else { throw DaemonError.invalidRequest("An OAuth callback is already pending") }

        // Bind + listen synchronously, matching Electron's awaited `receiver.listen(...)`.
        let serverFd = socket(AF_INET, SOCK_STREAM, 0)
        guard serverFd >= 0 else { throw DaemonError.connectFailed("socket failed") }

        var yes: Int32 = 1
        setsockopt(serverFd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(port.bigEndian)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let bindResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in bind(serverFd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        if bindResult != 0 { let msg = String(cString: strerror(errno)); close(serverFd); throw DaemonError.connectFailed(msg) }
        if Darwin.listen(serverFd, 4) != 0 { let msg = String(cString: strerror(errno)); close(serverFd); throw DaemonError.connectFailed(msg) }

        lock.lock(); active = true; lock.unlock()
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        DispatchQueue.global(qos: .userInitiated).async { runAcceptLoop(serverFd: serverFd, state: state, nonce: nonce, onHash: onHash) }
    }

    static func cancel() { lock.lock(); active = false; lock.unlock() }

    // MARK: - Server

    private static func runAcceptLoop(serverFd: Int32, state: String, nonce: String, onHash: @escaping (String) -> Void) {
        defer { close(serverFd); clearActive() }

        // Non-blocking accept + polling loop (expiry 5 min, checked every ~0.1 s).
        let flags = fcntl(serverFd, F_GETFL, 0)
        _ = fcntl(serverFd, F_SETFL, flags | O_NONBLOCK)

        let started = Date()
        var accepted = false

        while !accepted, Date().timeIntervalSince(started) < 5 * 60 {
            let clientFd = accept(serverFd, nil, nil)
            if clientFd < 0 {
                let err = errno
                if err == EAGAIN || err == EWOULDBLOCK || err == EINTR { usleep(100_000); continue }
                break
            }
            // Bound per-client read time.
            var timeout = timeval(tv_sec: 5, tv_usec: 0)
            setsockopt(clientFd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

            if let req = readRequest(fd: clientFd) {
                accepted = handleRequest(req, serverFd: serverFd, state: state, nonce: nonce, onHash: onHash, clientFd: clientFd)
            }
            close(clientFd)
        }
    }

    private static func clearActive() { lock.lock(); active = false; lock.unlock() }

    // MARK: - Request parsing

    struct Request { let method: String; let path: String; let headers: [String: String]; let body: String }

    static func readRequest(fd: Int32) -> Request? {
        var buffer = [UInt8]()
        var raw = [UInt8](repeating: 0, count: 16384)
        let maxHeader = 65536
        var headerEnd: Int? = nil
        var contentLength = 0

        while true {
            let n = recv(fd, &raw, raw.count, 0)
            if n <= 0 { break }
            buffer.append(contentsOf: raw[0..<n])
            if headerEnd == nil {
                headerEnd = findHeaderEnd(buffer)
                if let he = headerEnd {
                    let headerText = String(decoding: buffer[0..<he], as: UTF8.self)
                    contentLength = contentLengthOf(headerText)
                    if contentLength > 16_384 { return nil }   // Electron responds 413; we drop
                }
            }
            if let he = headerEnd {
                if buffer.count >= he + 4 + contentLength { break }
            } else if buffer.count > maxHeader { return nil }
        }

        guard let he = headerEnd ?? findHeaderEnd(buffer) else { return nil }
        let headerText = String(decoding: buffer[0..<he], as: UTF8.self)
        var lines = headerText.components(separatedBy: "\r\n")
        guard !lines.isEmpty else { return nil }
        let firstLine = lines.removeFirst()
        let parts = firstLine.split(separator: " ").map(String.init)
        guard parts.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }
        let bodyStart = he + 4
        let bodyEnd = min(buffer.count, bodyStart + contentLength)
        let body = bodyStart < bodyEnd ? String(decoding: buffer[bodyStart..<bodyEnd], as: UTF8.self) : ""
        return Request(method: parts[0], path: parts[1], headers: headers, body: body)
    }

    static func findHeaderEnd(_ buffer: [UInt8]) -> Int? {
        guard buffer.count >= 4 else { return nil }
        for i in 0...(buffer.count - 4) where buffer[i] == 13 && buffer[i + 1] == 10 && buffer[i + 2] == 13 && buffer[i + 3] == 10 { return i }
        return nil
    }

    static func contentLengthOf(_ headerText: String) -> Int {
        for line in headerText.components(separatedBy: "\r\n").dropFirst() {
            if let colon = line.firstIndex(of: ":"), line[..<colon].trimmingCharacters(in: .whitespaces).lowercased() == "content-length" {
                return Int(line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)) ?? 0
            }
        }
        return 0
    }

    // MARK: - Request handling

    private static func handleRequest(_ req: Request, serverFd: Int32, state: String, nonce: String, onHash: @escaping (String) -> Void, clientFd: Int32) -> Bool {
        let headers = req.headers
        // `Host` must be 127.0.0.1:5179.
        guard headers["host"] == "127.0.0.1:\(port)" else { respond(clientFd, status: 400); return false }

        let commonHeaders = ["Cache-Control": "no-store", "Referrer-Policy": "no-referrer"]

        if req.method == "GET", req.path == "/" {
            let csp = "default-src 'none'; script-src 'nonce-\(nonce)'; connect-src 'self'; frame-ancestors 'none'"
            let html = relayPage(nonce: nonce)
            var h = commonHeaders; h["Content-Security-Policy"] = csp; h["Content-Type"] = "text/html; charset=utf-8"
            respond(clientFd, status: 200, body: html, headers: h)
            return false
        }

        guard req.method == "POST", req.path == "/callback" else { respond(clientFd, status: 403); return false }
        guard headers["origin"] == origin, headers["x-aether-oauth"] == nonce else { respond(clientFd, status: 403); return false }

        let body = req.body
        if body.count > 16_384 { respond(clientFd, status: 413); return false }

        let queryString = body.hasPrefix("#") ? String(body.dropFirst()) : body
        let params = queryItems(queryString)
        guard params["state"] == state, let accessToken = params["access_token"], !accessToken.isEmpty else { respond(clientFd, status: 400); return false }
        _ = accessToken
        onHash(body)
        respond(clientFd, status: 204)
        return true
    }

    static func queryItems(_ query: String) -> [String: String] {
        var result: [String: String] = [:]
        guard let comps = URLComponents(string: "http://127.0.0.1/?" + query) else { return result }
        for item in comps.queryItems ?? [] { result[item.name] = item.value ?? "" }
        return result
    }

    static func relayPage(nonce: String) -> String {
        """
        <!doctype html><meta charset="utf-8"><title>AetherOS 登录</title><p id="status">正在返回 AetherOS…</p><script nonce="\(nonce)">const hash=location.hash;history.replaceState(null,"","/");fetch("/callback",{method:"POST",headers:{"X-Aether-OAuth":"\(nonce)"},body:hash}).then(r=>{document.getElementById("status").textContent=r.ok?"已返回 AetherOS，可以关闭此页面。":"登录回调无效，请回到 AetherOS 重试。"}).catch(()=>{document.getElementById("status").textContent="无法连接 AetherOS。"});</script>
        """
    }

    static func respond(_ fd: Int32, status: Int, body: String = "", headers extra: [String: String] = [:]) {
        let statusText: String
        switch status {
        case 200: statusText = "200 OK"
        case 204: statusText = "204 No Content"
        case 400: statusText = "400 Bad Request"
        case 403: statusText = "403 Forbidden"
        case 413: statusText = "413 Content Too Large"
        default: statusText = "\(status)"
        }
        let bodyBytes = Array(body.utf8)
        var lines = ["HTTP/1.1 \(statusText)"]
        var allHeaders = extra
        allHeaders["Cache-Control"] = "no-store"
        allHeaders["Referrer-Policy"] = "no-referrer"
        allHeaders["Content-Length"] = String(bodyBytes.count)
        allHeaders["Connection"] = "close"
        for (k, v) in allHeaders { lines.append("\(k): \(v)") }
        lines.append(""); lines.append("")
        let head = Array(lines.joined(separator: "\r\n").utf8)
        _ = try? writeAll(fd: fd, data: head + bodyBytes)
    }
}
