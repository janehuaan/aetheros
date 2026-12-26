import Foundation

/// Minimal loopback static file server so WKWebView can load ES modules + assets.
/// `file://` + `<script type="module">` is blocked by WKWebView CORS; serving over
/// `http://127.0.0.1` (loopback only, GET only, traversal-proof) keeps a bundle
/// usable without Xcode web-app packaging. Reads are confined to `root`.
final class LocalWebServer {
    let root: URL
    private var serverFd: Int32 = -1
    private var running = false
    private(set) var port: UInt16 = 0
    private let lock = NSLock()

    init(root: URL) { self.root = root.standardizedFileURL }

    func start() throws -> UInt16 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw DaemonError.socketCreationFailed }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0, Darwin.listen(fd, 16) == 0 else { close(fd); throw DaemonError.connectFailed(String(cString: strerror(errno))) }

        var actual = sockaddr_in(); var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &actual) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in getsockname(fd, sockPtr, &len) }
        }
        port = UInt16(bigEndian: actual.sin_port)
        serverFd = fd
        running = true

        Thread { [weak self] in self?.acceptLoop() }.start()
        return port
    }

    func stop() { lock.lock(); running = false; lock.unlock(); if serverFd >= 0 { close(serverFd); serverFd = -1 } }

    private func acceptLoop() {
        while true {
            lock.lock(); let keep = running; lock.unlock(); if !keep { return }
            let clientFd = accept(serverFd, nil, nil)
            if clientFd < 0 { if errno == EINTR { continue }; return }
            // Per-client read timeout; short.
            var timeout = timeval(tv_sec: 5, tv_usec: 0)
            setsockopt(clientFd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
            handle(clientFd)
            close(clientFd)
        }
    }

    private func handle(_ fd: Int32) {
        var buffer = [UInt8]()
        var raw = [UInt8](repeating: 0, count: 16384)
        // Read header block (GET requests have no body we care about).
        while buffer.count < 65536 {
            let n = recv(fd, &raw, raw.count, 0)
            if n <= 0 { break }
            buffer.append(contentsOf: raw[0..<n])
            if findHeaderEnd(buffer) != nil { break }
        }
        let headerText = String(decoding: buffer.prefix(findHeaderEnd(buffer) ?? buffer.count), as: UTF8.self)
        let firstLine = headerText.components(separatedBy: "\r\n").first ?? ""
        let parts = firstLine.split(separator: " ").map(String.init)
        guard parts.count >= 2, parts[0] == "GET" else { respond(fd, status: 405, body: Data(), mimeType: "text/plain"); return }

        var rawPath = parts[1]
        if let q = rawPath.firstIndex(of: "?") { rawPath = String(rawPath[..<q]) }
        let percentDecoded = rawPath.removingPercentEncoding ?? rawPath
        var rel = percentDecoded.hasPrefix("/") ? String(percentDecoded.dropFirst()) : percentDecoded
        if rel.isEmpty { rel = "index.html" }

        // Confine to root: no traversal, no symlinks escaping root.
        let candidate = root.appendingPathComponent(rel).standardizedFileURL
        let rootPath = root.standardizedFileURL.path
        let canonicalRoot = (try? URL(fileURLWithPath: rootPath).resolvingSymlinksInPath().path) ?? rootPath
        let canonical = (try? candidate.resolvingSymlinksInPath().path) ?? candidate.path
        guard canonical == canonicalRoot || canonical.hasPrefix(canonicalRoot + "/") else { respond(fd, status: 403, body: Data(), mimeType: "text/plain"); return }

        var fileURL = candidate
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDir), isDir.boolValue {
            fileURL = fileURL.appendingPathComponent("index.html")
        }
        guard let data = try? Data(contentsOf: fileURL) else { respond(fd, status: 404, body: Data(), mimeType: "text/plain"); return }
        respond(fd, status: 200, body: data, mimeType: Self.mimeType(forExtension: fileURL.pathExtension.lowercased()))
    }

    private func respond(_ fd: Int32, status: Int, body: Data, mimeType: String) {
        let statusText = status == 200 ? "200 OK" : status == 403 ? "403 Forbidden" : status == 404 ? "404 Not Found" : status == 405 ? "405 Method Not Allowed" : "\(status)"
        var headers = ["HTTP/1.1 \(statusText)", "Content-Length: \(body.count)", "Content-Type: \(mimeType)", "Cache-Control: no-cache", "Connection: close", "", ""].joined(separator: "\r\n")
        var payload = Array(headers.utf8); payload.append(contentsOf: body)
        _ = try? writeAll(fd: fd, data: payload)
        headers = ""
    }

    static func findHeaderEnd(_ buffer: [UInt8]) -> Int? {
        guard buffer.count >= 4 else { return nil }
        for i in 0...(buffer.count - 4) where buffer[i] == 13 && buffer[i + 1] == 10 && buffer[i + 2] == 13 && buffer[i + 3] == 10 { return i }
        return nil
    }

    func findHeaderEnd(_ buffer: [UInt8]) -> Int? { Self.findHeaderEnd(buffer) }

    static func mimeType(forExtension ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "map": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "ico": return "image/x-icon"
        case "woff": return "font/woff"
        case "woff2": return "font/woff2"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        case "wasm": return "application/wasm"
        case "txt": return "text/plain; charset=utf-8"
        case "mp3": return "audio/mpeg"
        case "wav": return "audio/wav"
        case "mp4": return "video/mp4"
        default: return "application/octet-stream"
        }
    }
}
