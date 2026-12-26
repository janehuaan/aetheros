import Foundation

/// Start / stop / restart the Node daemon kernel, mirroring `apps/desktop/electron/daemon-supervisor.ts`
/// + `startDaemon` (simplified P0): reuse a reachable socket, spawn `node <kernel>/dist/index.js`,
/// health-poll, hot-update protocol check + rollback, stop via `shutdown`.
final class DaemonSupervisor: @unchecked Sendable {
    static let shared = DaemonSupervisor()

    private var child: Process?
    private var failedHotReleaseIds = Set<String>()
    private let lock = NSLock()
    private var inFlightStart: Task<Bool, Never>?

    var socketPath: String { resolveDaemonSocketPath() }
    var sharedUserDataDir: String { NSHomeDirectory() + "/Library/Application Support/@aether/desktop" }
    var dataDir: String { ProcessInfo.processInfo.environment["AETHER_DIR"] ?? NSHomeDirectory() + "/.aether" }

    // MARK: - Public

    /// Single-flight start: concurrent callers share one attempt, so a reconnect storm
    /// spawns at most one daemon process.
    func ensureRunning() async -> Bool {
        lock.lock()
        if let existing = inFlightStart { lock.unlock(); return await existing.value }
        let task = Task { await self.start() }
        inFlightStart = task
        lock.unlock()
        let result = await task.value
        lock.lock(); inFlightStart = nil; lock.unlock()
        return result
    }

    func start(allowHotRollback: Bool = true) async -> Bool {
        // Reuse an already-reachable daemon, but first reap kernels left behind by
        // earlier launches or hot updates. A daemon whose socket file was unlinked
        // is unreachable yet still holds DB handles and hundreds of MB of RSS.
        let live = await healthInfo(timeoutMs: 1_000)
        if live?["ok"]?.boolValue == true {
            let livePid = (live?["pid"]?.numberValue).flatMap { Int32(exactly: Int($0)) }
            await reapStaleKernelProcesses(keeping: livePid)
            return true
        }

        // Ensure socket dir exists; remove stale endpoint.
        let fm = FileManager.default
        let sockDir = URL(fileURLWithPath: socketPath).deletingLastPathComponent()
        try? fm.createDirectory(at: sockDir, withIntermediateDirectories: true)
        // Nothing answered the health probe: terminate old kernels that may still
        // own the endpoint (or an unlinked copy of it) before unlinking and spawning.
        await reapStaleKernelProcesses(keeping: nil)
        // If nothing answered above, unlink stale socket if present.
        if fm.fileExists(atPath: socketPath) { try? fm.removeItem(atPath: socketPath) }

        let kernel = KernelRuntime.resolve()
        let entryPath = kernel.entryPath
        guard fm.fileExists(atPath: entryPath) else { return false }

        // Snapshot release id; skip known-failed hot releases.
        var killSwitchReleaseId: String? = kernel.releaseId
        if kernel.source == .hotUpdate, let rid = kernel.releaseId {
            lock.lock(); let failed = failedHotReleaseIds.contains(rid); lock.unlock()
            if failed { killSwitchReleaseId = nil }   // `resolve` re-reads symlink; rollback handles repoint
            if failed { return await start(allowHotRollback: false) }
        }

        let proc = Process()
        let env = ProcessInfo.processInfo.environment
        let nodeBinary = env["NODE_BINARY"] ?? shellWhich("node") ?? "node"
        proc.executableURL = URL(fileURLWithPath: nodeBinary == "node" ? (shellWhich("node") ?? "/usr/local/bin/node") : nodeBinary)
        proc.arguments = [entryPath]
        var childEnv = env
        childEnv["AETHER_DIR"] = dataDir
        childEnv["AETHER_SOCKET_PATH"] = socketPath
        childEnv["AETHER_RUNTIME_SOURCE"] = kernel.source.rawValue
        childEnv["AETHER_RUNTIME_DIR"] = kernel.runtimeDir
        proc.environment = childEnv
        // Do not tie the resident daemon to the app's stdio: when the shell quits,
        // inherited descriptors can close and a SIGHUP/EPIPE can take the daemon
        // down together with the UI. Diagnostics go to ~/.aether/logs/daemon.log.
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do { try proc.run() } catch { return false }
        lock.lock(); child = proc; lock.unlock()

        let started = Date()
        let startupBudgetSecs: TimeInterval = 30
        var protocolMismatch = false
        while Date().timeIntervalSince(started) < startupBudgetSecs {
            if !proc.isRunning {
                break
            }
            if await healthCheck(timeoutMs: 500) {
                // Hot-update live protocol check.
                if kernel.source == .hotUpdate {
                    let health = await healthInfo(timeoutMs: 1_000)
                    let liveVersion = (health?["protocolVersion"]?.numberValue).map { Int($0) }
                    if let liveVersion, liveVersion != KERNEL_PROTOCOL_VERSION { protocolMismatch = true; break }
                    if liveVersion == nil { protocolMismatch = true; break }
                }
                return true
            }
            try? await Task.sleep(nanoseconds: 100_000_000)   // 100ms
        }

        await killChild(proc)

        // Automatic hot-update rollback.
        if allowHotRollback, kernel.source == .hotUpdate {
            if let rid = killSwitchReleaseId { lock.lock(); failedHotReleaseIds.insert(rid); lock.unlock() }
            _ = KernelRuntime.rollbackHotKernel(toBuiltIn: false)
            return await start(allowHotRollback: false)
        }
        _ = protocolMismatch
        return false
    }

    func stop() async -> Bool {
        // Graceful shutdown; matching `stopDaemon` first attempting `shutdown`.
        _ = try? await requestDaemonOnce("shutdown", timeoutMs: 5_000)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if !(await healthCheck(timeoutMs: 300)) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        lock.lock(); let proc = child; child = nil; lock.unlock()
        if let proc, proc.isRunning {
            proc.terminate()
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if proc.isRunning { proc.terminate() }
        }
        // `stop` means no kernel for this data directory remains, including
        // orphaned daemons and their Pi workers from previous launches.
        await reapStaleKernelProcesses(keeping: nil)
        ConversationStreams.shared.stopAll()
        return true
    }

    func restart() async -> Bool {
        _ = await stop()
        return await start()
    }

    // MARK: - Health

    func healthCheck(timeoutMs: Int = 1_000) async -> Bool { await healthInfo(timeoutMs: timeoutMs)?["ok"]?.boolValue == true }

    func healthInfo(timeoutMs: Int = 1_000) async -> [String: JSONValue]? {
        guard let response = try? await requestDaemonOnce("health", timeoutMs: timeoutMs) else { return nil }
        return response.objectValue
    }

    // MARK: - Helpers

    private struct KernelProcessInfo {
        let pid: Int32
        let ppid: Int32
        let elapsedSeconds: Int
        let command: String
    }

    private func parseElapsedSeconds(_ text: String) -> Int {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        var days = 0
        var timePart = trimmed
        let dayParts = trimmed.split(separator: "-", maxSplits: 1)
        if dayParts.count == 2, let parsedDays = Int(dayParts[0]) {
            days = parsedDays
            timePart = String(dayParts[1])
        }
        let fields = timePart.split(separator: ":").compactMap { Int($0) }
        var hours = 0, minutes = 0, seconds = 0
        if fields.count == 3 { hours = fields[0]; minutes = fields[1]; seconds = fields[2] }
        else if fields.count == 2 { minutes = fields[0]; seconds = fields[1] }
        else if fields.count == 1 { seconds = fields[0] }
        return ((days * 24 + hours) * 60 + minutes) * 60 + seconds
    }

    private func listKernelProcesses() -> [KernelProcessInfo] {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-axo", "pid=,ppid=,etime=,command="]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do { try proc.run() } catch { return [] }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        guard let output = String(data: data, encoding: .utf8) else { return [] }
        var result: [KernelProcessInfo] = []
        for line in output.split(separator: "\n") {
            let fields = line.split(separator: " ", maxSplits: 3, omittingEmptySubsequences: true)
            guard fields.count == 4, let pid = Int32(fields[0]), let ppid = Int32(fields[1]) else { continue }
            result.append(KernelProcessInfo(pid: pid, ppid: ppid, elapsedSeconds: parseElapsedSeconds(String(fields[2])), command: String(fields[3])))
        }
        return result
    }

    /// Terminate daemon / Pi-worker processes that belong to this data directory's
    /// kernel releases (or the bundled kernel) but are not the live daemon.
    private func reapStaleKernelProcesses(keeping livePid: Int32?) async {
        var roots = [KernelRuntime.runtimeRoot + "/releases/"]
        if let builtIn = Bundle.main.resourceURL?.appendingPathComponent("node-daemon").path {
            roots.append(builtIn + "/dist/")
        }
        let processes = listKernelProcesses()
        // A healthy daemon owns its Pi workers. Killing them while the app is merely
        // relaunching aborts whatever turn is running, so protect the live daemon and
        // its whole process subtree; only processes left behind by dead kernels are reaped.
        var protectedPids = Set<Int32>()
        if let livePid {
            protectedPids.insert(livePid)
            var grew = true
            while grew {
                grew = false
                for info in processes where protectedPids.contains(info.ppid) && !protectedPids.contains(info.pid) {
                    protectedPids.insert(info.pid)
                    grew = true
                }
            }
        }
        let candidates = processes.filter { info in
            if protectedPids.contains(info.pid) { return false }
            // Never race a kernel that is still starting up.
            guard info.elapsedSeconds >= 15 else { return false }
            guard roots.contains(where: { info.command.contains($0) }) else { return false }
            return info.command.contains("/dist/index.js") || info.command.contains("/dist/agent/pi-worker-entry.js")
        }
        guard !candidates.isEmpty else { return }
        for info in candidates { kill(info.pid, SIGTERM) }
        let deadline = Date().addingTimeInterval(1.5)
        while Date() < deadline {
            if candidates.allSatisfy({ kill($0.pid, 0) != 0 }) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        for info in candidates where kill(info.pid, 0) == 0 {
            kill(info.pid, SIGKILL)
        }
    }

    private func killChild(_ proc: Process) async {
        guard proc.isRunning else { return }
        proc.terminate()   // SIGTERM
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, proc.isRunning { try? await Task.sleep(nanoseconds: 50_000_000) }
        if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
    }

    func shellWhich(_ name: String) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "command -v \"$1\"", "_", name]
        let pipe = Pipe(); proc.standardOutput = pipe; proc.standardError = Pipe()
        try? proc.run(); proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return nil }
        return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }
}
