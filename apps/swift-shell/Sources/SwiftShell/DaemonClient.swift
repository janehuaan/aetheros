import Foundation

enum DaemonError: Error, LocalizedError {
    case socketCreationFailed
    case connectFailed(String)
    case writeFailed(String)
    case timeout
    case closedBeforeResponse
    case serverError(String)
    case invalidRequest(String)
    case unsupported(String)

    var errorDescription: String? {
        switch self {
        case .socketCreationFailed: return "could not create socket"
        case .connectFailed(let m): return "connect failed: \(m)"
        case .writeFailed(let m): return "write failed: \(m)"
        case .timeout: return "daemon request timed out"
        case .closedBeforeResponse: return "daemon closed the stream before responding"
        case .serverError(let m): return m
        case .invalidRequest(let m): return m
        case .unsupported(let m): return m
        }
    }
}

/// Candidate socket locations, matching Electron's `daemonSocketPath()` first, then fallbacks.
func resolveDaemonSocketPath() -> String {
    if let env = ProcessInfo.processInfo.environment["AETHER_SOCKET_PATH"], !env.isEmpty { return env }
    let home = NSHomeDirectory()
    let candidates = [
        home + "/Library/Application Support/@aether/desktop/aether-node.sock",
        home + "/Library/Application Support/AetherOS/aether-node.sock",
        home + "/Library/Application Support/Electron/aether-node.sock",
        home + "/.aether/aether-node.sock",
    ]
    let fm = FileManager.default
    for c in candidates where fm.fileExists(atPath: c) { return c }
    return candidates[0]
}

/// One short-lived UNIX-socket request, matching Electron's `requestDaemon`:
/// NDJSON frames, `id` correlation, event frames forwarded to `eventHandler`, total timeout.
func requestDaemonOnce(
    _ type: String,
    fields: [String: JSONValue] = [:],
    socketPath: String? = nil,
    timeoutMs: Int = 30_000,
    eventHandler: ((String, JSONValue, Int?) -> Void)? = nil
) async throws -> JSONValue {
    try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let result = try requestDaemonBlocking(
                    type, fields: fields,
                    socketPath: socketPath ?? resolveDaemonSocketPath(),
                    timeoutMs: timeoutMs,
                    eventHandler: eventHandler
                )
                continuation.resume(returning: result)
            } catch {
                continuation.resume(throwing: error)
            }
        }
    }
}

func requestDaemonBlocking(
    _ type: String,
    fields: [String: JSONValue] = [:],
    socketPath: String,
    timeoutMs: Int = 30_000,
    eventHandler: ((String, JSONValue, Int?) -> Void)? = nil
) throws -> JSONValue {
    let id = UUID().uuidString
    let fd = try unixConnect(path: socketPath)
    defer { close(fd) }

    // Bound every read/write with short slices; enforce total deadline in user space.
    var timeout = timeval(tv_sec: 0, tv_usec: 200_000)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

    let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)

    var frame = fields
    frame["type"] = .string(type)
    frame["id"] = .string(id)
    let payload = JSONValue.object(frame).serialized() + "\n"
    try writeAll(fd: fd, data: Array(payload.utf8))

    var buffer = [UInt8]()
    var raw = [UInt8](repeating: 0, count: 65536)

    while true {
        if Date() > deadline { throw DaemonError.timeout }

        // Drain complete lines already buffered.
        while let nl = buffer.firstIndex(of: 0x0A) {
            let lineBytes = Array(buffer[..<nl])
            buffer.removeFirst(nl + 1)
            let trimmed = String(decoding: lineBytes, as: UTF8.self).trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            guard let msg = JSONValue.parse(trimmed)?.objectValue else { continue }

            if msg["type"]?.stringValue == "event" {
                let sessionId = msg["sessionId"]?.stringValue ?? ""
                let event = msg["event"] ?? .null
                let seq = msg["seq"]?.numberValue.map { Int($0) }
                eventHandler?(sessionId, event, seq)
                continue
            }
            guard msg["id"]?.stringValue == id else { continue }
            if msg["ok"]?.boolValue == true { return msg["data"] ?? .null }
            // ok == false responses
            throw DaemonError.serverError(msg["error"]?.stringValue ?? "daemon request failed")
        }

        let n = recv(fd, &raw, raw.count, 0)
        if n > 0 {
            buffer.append(contentsOf: raw[0..<n])
        } else if n == 0 {
            // Orderly close. If a complete line remains un-terminated, try it; else fail.
            throw DaemonError.closedBeforeResponse
        } else {
            let err = errno
            if err == EAGAIN || err == EWOULDBLOCK || err == EINTR { continue }
            throw DaemonError.connectFailed(String(cString: strerror(err)))
        }
    }
}

func unixConnect(path: String) throws -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw DaemonError.socketCreationFailed }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let maxPath = MemoryLayout.size(ofValue: addr.sun_path) - 1
    let pathBytes = Array(path.utf8.prefix(maxPath))
    withUnsafeMutablePointer(to: &addr.sun_path.0) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: maxPath + 1) { cptr in
            for (i, b) in pathBytes.enumerated() { cptr[i] = CChar(bitPattern: b) }
            cptr[pathBytes.count] = 0
        }
    }

    let result = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    if result != 0 {
        let err = errno
        let msg = String(cString: strerror(err))
        close(fd)
        throw DaemonError.connectFailed(msg + " (\(path))")
    }
    return fd
}

func writeAll(fd: Int32, data: [UInt8]) throws {
    var remaining = data[...]
    while !remaining.isEmpty {
        let n = remaining.withUnsafeBufferPointer { ptr in
            send(fd, ptr.baseAddress, ptr.count, 0)
        }
        if n > 0 { remaining = remaining.dropFirst(n); continue }
        let err = errno
        if err == EINTR || err == EAGAIN || err == EWOULDBLOCK { continue }
        throw DaemonError.writeFailed(String(cString: strerror(err)))
    }
}

/// Client facade matching `appOp` / `rpc` helpers in Electron `main.ts`.
final class DaemonClient: @unchecked Sendable {
    static let shared = DaemonClient()

    /// Called for any event frames received; BridgeRouter wires this to the webview.
    var eventHandler: ((String, JSONValue, Int?) -> Void)?

    var socketPath: String { resolveDaemonSocketPath() }

    func appOp(_ name: String, _ extra: [String: JSONValue] = [:], input: [String: JSONValue] = [:], timeoutMs: Int = 30_000) async throws -> JSONValue {
        var op: [String: JSONValue] = ["name": .string(name)]
        for (k, v) in input { op[k] = v }
        for (k, v) in extra { op[k] = v }
        return try await requestDaemonOnce("app", fields: ["op": .object(op)], timeoutMs: timeoutMs, eventHandler: eventHandler)
    }

    func rpc(sessionId: String, _ type: String, _ extra: [String: JSONValue] = [:], timeoutMs: Int = 30_000) async throws -> JSONValue {
        guard !sessionId.isEmpty else { throw DaemonError.invalidRequest("\(type) requires instanceId") }
        var command: [String: JSONValue] = ["type": .string(type)]
        for (k, v) in extra { command[k] = v }
        return try await requestDaemonOnce("rpc", fields: ["sessionId": .string(sessionId), "command": .object(command)], timeoutMs: timeoutMs, eventHandler: eventHandler)
    }

    func request(_ type: String, fields: [String: JSONValue] = [:], timeoutMs: Int = 30_000) async throws -> JSONValue {
        try await requestDaemonOnce(type, fields: fields, timeoutMs: timeoutMs, eventHandler: eventHandler)
    }
}
