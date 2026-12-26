import Foundation

/// Persistent per-session (or `*`) event sockets, matching `subscribeConversation`.
/// Event frames are re-emitted to `onEvent` as `{ instanceId, event }` on `aether:conversation-event`.
final class ConversationStreams: @unchecked Sendable {
    static let shared = ConversationStreams()

    var onEvent: ((String, JSONValue) -> Void)?   // channel name + payload
    private var sockets: [String: SubscriptionSocket] = [:]
    private var lastSeq: [String: Int] = [:]
    private let lock = NSLock()

    func subscribe(sessionId: String) -> Bool {
        lock.lock()
        if let existing = sockets[sessionId], existing.isAlive {
            lock.unlock()
            return true
        }
        sockets[sessionId]?.stop()
        let socketPath = resolveDaemonSocketPath()
        let sub = SubscriptionSocket(sessionId: sessionId, socketPath: socketPath, lastSeq: lastSeq[sessionId], owner: self)
        sockets[sessionId] = sub
        lock.unlock()
        sub.start()
        return true
    }

    func unsubscribe(sessionId: String) {
        lock.lock(); let s = sockets.removeValue(forKey: sessionId); lock.unlock()
        s?.stop()
    }

    func stopAll() {
        lock.lock(); let all = sockets.values; sockets.removeAll(); lock.unlock()
        for s in all { s.stop() }
    }

    fileprivate func noteSeq(sessionId: String, seq: Int?) {
        guard let seq, sessionId != "*" else { return }
        lock.lock(); lastSeq[sessionId] = seq; lock.unlock()
    }

    fileprivate func emit(sessionId: String, event: JSONValue) {
        let payload = JSONValue.object(["instanceId": .string(sessionId), "event": event])
        onEvent?("aether:conversation-event", payload)
    }

    fileprivate func emitConversation(instanceId: String, event: JSONValue) { emit(sessionId: instanceId, event: event) }

    fileprivate func noteClosed(sessionId: String) {
        lock.lock(); sockets.removeValue(forKey: sessionId); lock.unlock()
        emit(sessionId: sessionId, event: .object(["type": .string("stream_closed")]))
    }
}

final class SubscriptionSocket: @unchecked Sendable {
    let sessionId: String
    let socketPath: String
    private var sinceSeq: Int?
    weak var owner: ConversationStreams?

    private var fd: Int32 = -1
    private var thread: Thread?
    private var running = false
    private let lock = NSLock()
    private var buffer = [UInt8]()

    init(sessionId: String, socketPath: String, lastSeq: Int?, owner: ConversationStreams) {
        self.sessionId = sessionId
        self.socketPath = socketPath
        self.sinceSeq = lastSeq
        self.owner = owner
    }

    var isAlive: Bool {
        lock.lock(); defer { lock.unlock() }
        return running
    }

    func start() {
        lock.lock(); if running { lock.unlock(); return }; running = true; lock.unlock()
        let t = Thread { [weak self] in self?.runLoop() }
        t.name = "aether-subscription-\(sessionId)"
        t.start()
        thread = t
    }

    func stop() {
        lock.lock(); running = false; let f = fd; lock.unlock()
        if f >= 0 { shutdown(f, SHUT_RDWR); close(f) }
    }

    private func runLoop() {
        // Reconnect with backoff while the shell is alive: the daemon can be restarted
        // underneath us (kernel hot-update, crash), exactly like Electron's retry loop.
        var attempt = 0
        while true {
            lock.lock(); let keep = running; lock.unlock()
            if !keep { break }
            let ok = runOnce()
            owner?.emitConversation(instanceId: sessionId, event: .object(["type": .string("stream_closed")]))
            lock.lock(); let stillRunning = running; lock.unlock()
            if !stillRunning { break }
            attempt = ok ? 1 : attempt + 1
            if attempt > 20 { break }
            let delay = min(10_000, 500 * attempt)
            Thread.sleep(forTimeInterval: Double(delay) / 1000)
            Task { _ = await DaemonSupervisor.shared.ensureRunning() }
        }
        lock.lock(); let wasRunning = running; running = false; lock.unlock()
        if wasRunning { owner?.noteClosed(sessionId: sessionId) }
    }

    /// One connection lifetime. Returns true when the daemon answered the subscribe handshake.
    private func runOnce() -> Bool {
        var subscribed = false
        do {
            let sock = try unixConnect(path: socketPath)
            lock.lock(); fd = sock; lock.unlock()
            defer { close(sock); lock.lock(); fd = -1; lock.unlock() }

            var idFrame: [String: JSONValue] = [
                "type": .string("subscribe"),
                "id": .string(UUID().uuidString),
                "sessionId": .string(sessionId),
            ]
            if sessionId != "*", let since = sinceSeq { idFrame["sinceSeq"] = .number(Double(since)) }
            try writeAll(fd: sock, data: Array((JSONValue.object(idFrame).serialized() + "\n").utf8))

            var raw = [UInt8](repeating: 0, count: 65536)
            while true {
                lock.lock(); let keep = running; lock.unlock()
                if !keep { return false }

                // Drain buffered lines.
                while let nl = buffer.firstIndex(of: 0x0A) {
                    let lineBytes = Array(buffer[..<nl])
                    buffer.removeFirst(nl + 1)
                    let trimmed = String(decoding: lineBytes, as: UTF8.self).trimmingCharacters(in: .whitespaces)
                    if trimmed.isEmpty { continue }
                    guard let msg = JSONValue.parse(trimmed)?.objectValue else { continue }   // malformed frames are skipped

                    if msg["type"]?.stringValue == "event" {
                        let sid = msg["sessionId"]?.stringValue ?? ""
                        let event = msg["event"] ?? .null
                        let seq = msg["seq"]?.numberValue.map { Int($0) }
                        owner?.noteSeq(sessionId: sid, seq: seq)
                        owner?.emitConversation(instanceId: sid, event: event)
                    } else if msg["type"]?.stringValue == "response", msg["ok"]?.boolValue == true {
                        subscribed = true   // subscribe ack
                    }
                }

                let n = recv(sock, &raw, raw.count, 0)
                if n > 0 { buffer.append(contentsOf: raw[0..<n]); continue }
                if n == 0 { break }   // clean close
                let err = errno
                if err == EINTR { continue }
                break   // read error
            }
        } catch {
            // connection failed
        }
        return subscribed
    }
}
