import Foundation

/// Kernel (Node daemon) runtime resolution, mirroring `apps/desktop/electron/kernel-runtime.ts`
/// (simplified P0 port; no release pruning, no `match` filtering). Protocol version must equal daemon `PROTOCOL_VERSION`.
let KERNEL_PROTOCOL_VERSION = 1

enum KernelSource: String { case env, hotUpdate = "hot-update", builtin, workspace }

struct KernelManifest {
    let version: String?
    let piVersion: String?
    let buildTime: String?
    let installedAt: String?
    let gitCommit: String?
    let protocolVersion: Int?
    let platform: String?
    let arch: String?

    static func read(_ dir: String) -> KernelManifest? {
        let url = URL(fileURLWithPath: dir).appendingPathComponent("manifest.json")
        guard let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        func str(_ k: String) -> String? { obj[k] as? String }
        func num(_ k: String) -> Int? { (obj[k] as? NSNumber)?.intValue }
        return KernelManifest(
            version: str("version"), piVersion: str("piVersion"),
            buildTime: str("buildTime") ?? str("builtAt"), installedAt: str("installedAt"),
            gitCommit: str("gitCommit"), protocolVersion: num("protocolVersion"),
            platform: str("platform"), arch: str("arch")
        )
    }
}

struct ResolvedKernel {
    let source: KernelSource
    let runtimeDir: String
    let entryPath: String       // <runtimeDir>/dist/index.js
    let manifest: KernelManifest?
    let releaseId: String?
}

enum KernelRuntime {
    static var home: String { NSHomeDirectory() }
    static var dataDir: String { ProcessInfo.processInfo.environment["AETHER_DIR"] ?? home + "/.aether" }
    static var runtimeRoot: String { dataDir + "/runtime" }
    static var currentLink: String { runtimeRoot + "/current" }
    static var previousLink: String { runtimeRoot + "/previous" }

    static var repoRoot: String? {
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for _ in 0..<6 {
            if FileManager.default.fileExists(atPath: dir.appendingPathComponent("apps/node-daemon").path) { return dir.path }
            dir.deleteLastPathComponent()
        }
        return nil
    }

    static func validateKernelDir(_ dir: String) -> Bool {
        let fm = FileManager.default
        let entry = dir + "/dist/index.js"
        guard fm.fileExists(atPath: entry) else { return false }
        if let m = KernelManifest.read(dir) {
            if let pv = m.protocolVersion, pv != KERNEL_PROTOCOL_VERSION { return false }
            if let p = m.platform, p != platformName { return false }
            if let a = m.arch, a != archName { return false }
        }
        return true
    }

    static var platformName: String { "darwin" }   // macOS-only shell
    static var archName: String {    // match Node's `process.arch`
        #if arch(arm64)
        return "arm64"
        #else
        return "x64"
        #endif
    }

    static func resolve() -> ResolvedKernel {
        let env = ProcessInfo.processInfo.environment
        let overrideDir = env["AETHER_DAEMON_RUNTIME_DIR"]?.trimmingCharacters(in: .whitespaces).nilIfEmpty
            ?? env["AETHER_KERNEL_DIR"]?.trimmingCharacters(in: .whitespaces).nilIfEmpty

        // 1. explicit environment override
        if let overrideDir {
            let abs = URL(fileURLWithPath: overrideDir).standardizedFileURL.path
            return ResolvedKernel(source: .env, runtimeDir: abs, entryPath: abs + "/dist/index.js", manifest: KernelManifest.read(abs), releaseId: nil)
            // Electron validates; we report honestly and let spawn fail if broken. validateKernelDir checked by caller.
        }

        // 2. hot-update `current`
        let forceHot = ProcessInfo.processInfo.environment["AETHER_USE_HOT_RUNTIME"] == "1"
        if true || forceHot {   // standalone shell: check hot-update when not in repo workspace too
            if let realPath = shellReadLinkF(currentLink), validateKernelDir(realPath) {
                let m = KernelManifest.read(realPath)
                return ResolvedKernel(source: .hotUpdate, runtimeDir: realPath, entryPath: realPath + "/dist/index.js", manifest: m, releaseId: URL(fileURLWithPath: realPath).lastPathComponent)
            }
        }

        // 3. built-in (packaged app resources)
        let builtIn = Bundle.main.resourceURL?.appendingPathComponent("node-daemon").path
            ?? URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("node-daemon").path
        if validateKernelDir(builtIn) || FileManager.default.fileExists(atPath: builtIn + "/dist/index.js") {
            return ResolvedKernel(source: .builtin, runtimeDir: builtIn, entryPath: builtIn + "/dist/index.js", manifest: KernelManifest.read(builtIn), releaseId: nil)
        }

        // 4. workspace fallback
        let workspace = (repoRoot ?? FileManager.default.currentDirectoryPath) + "/apps/node-daemon"
        return ResolvedKernel(source: .workspace, runtimeDir: workspace, entryPath: workspace + "/dist/index.js", manifest: KernelManifest.read(workspace), releaseId: nil)
    }

    /// `switchActiveKernel`: point `previous` at old `current`, `current` at `targetReleaseDir`.
    static func switchActiveKernel(runtimeRoot: String, targetReleaseDir: String) throws -> (releaseId: String, previousReleaseId: String?) {
        let fm = FileManager.default
        try fm.createDirectory(atPath: runtimeRoot, withIntermediateDirectories: true)
        let resolvedTarget = URL(fileURLWithPath: targetReleaseDir).standardizedFileURL.path
        let currentLink = runtimeRoot + "/current"
        let previousLink = runtimeRoot + "/previous"
        let oldCurrent = shellReadLinkF(currentLink)
        let previousReleaseId: String?
        if let oldCurrent, oldCurrent != resolvedTarget {
            try atomicSymlink(previousLink, oldCurrent)
            previousReleaseId = URL(fileURLWithPath: oldCurrent).lastPathComponent
        } else { previousReleaseId = nil }
        try atomicSymlink(currentLink, resolvedTarget)
        return (URL(fileURLWithPath: resolvedTarget).lastPathComponent, previousReleaseId)
    }

    /// `sanitizeReleaseSegment`, matching kernel-staging.
    static func sanitizeReleaseSegment(_ s: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        var out = String(s.unicodeScalars.map { allowed.contains($0) ? Character($0) : "-" })
        out = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        if out.count > 48 { out = String(out.prefix(48)) }
        return out.isEmpty ? "kernel" : out
    }

    static func installKernelFromZip(zipPath: String) async throws -> (releaseId: String, version: String) {
        let fm = FileManager.default
        let zipURL = URL(fileURLWithPath: zipPath)
        guard zipPath.lowercased().hasSuffix(".zip"), fm.fileExists(atPath: zipPath) else { throw DaemonError.invalidRequest(".zip required") }
        let staging = runtimeRoot + "/.staging-" + UUID().uuidString
        defer { try? fm.removeItem(atPath: staging) }
        try fm.createDirectory(atPath: staging, withIntermediateDirectories: true)

        // `ditto -x -k` on macOS.
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        proc.arguments = ["-x", "-k", zipPath, staging]
        try proc.run(); proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { throw DaemonError.serverError("ditto extraction failed") }

        // Find root containing dist/index.js, including one nested directory.
        func hasEntry(_ dir: String) -> Bool { fm.fileExists(atPath: dir + "/dist/index.js") }
        var kernelRoot: String? = hasEntry(staging) ? staging : nil
        if kernelRoot == nil {
            let subs = (try? fm.contentsOfDirectory(atPath: staging)) ?? []
            for sub in subs where hasEntry(staging + "/" + sub) { kernelRoot = staging + "/" + sub; break }
        }
        if kernelRoot == nil {   // any subdir
            let subs = (try? fm.contentsOfDirectory(atPath: staging)) ?? []
            outer: for sub in subs {
                let inner = staging + "/" + sub
                for subsub in (try? fm.contentsOfDirectory(atPath: inner)) ?? [] where hasEntry(inner + "/" + subsub) { kernelRoot = inner + "/" + subsub; break outer }
            }
        }
        guard let kernelRoot else { throw DaemonError.serverError("no dist/index.js in zip") }

        // Rename runtime-deps -> node_modules if node_modules absent.
        let nm = kernelRoot + "/node_modules", rd = kernelRoot + "/runtime-deps"
        if !fm.fileExists(atPath: nm), fm.fileExists(atPath: rd) { try fm.moveItem(atPath: rd, toPath: nm) }

        // `validateKernelDir`, including explicit protocol + platform + arch.
        let readManifest = KernelManifest.read(kernelRoot)
        if let pv = readManifest?.protocolVersion, pv != KERNEL_PROTOCOL_VERSION { throw DaemonError.serverError("kernel protocolVersion=\(pv) incompatible with shell=\(KERNEL_PROTOCOL_VERSION)") }
        if let p = readManifest?.platform, p != KernelRuntime.platformName { throw DaemonError.serverError("kernel platform=\(p) incompatible") }
        if let a = readManifest?.arch, a != KernelRuntime.archName { throw DaemonError.serverError("kernel arch=\(a) incompatible") }

        let version = readManifest?.version ?? "local-" + ISO8601DateFormatter().string(from: Date())
        let protocolVersion = readManifest?.protocolVersion ?? KERNEL_PROTOCOL_VERSION
        let sanitize = KernelRuntime.sanitizeReleaseSegment(version)
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let rand = UUID().uuidString.prefix(6).lowercased()
        let releaseId = "\(sanitize)-\(stamp)-\(rand)"
        let releasesDir = runtimeRoot + "/releases"
        try fm.createDirectory(atPath: releasesDir, withIntermediateDirectories: true)
        let releaseDir = releasesDir + "/" + releaseId

        let finalKernelRoot = kernelRoot
        try fm.moveItem(atPath: finalKernelRoot, toPath: releaseDir)   // copy if cross-device fallback omitted

        // Write package.json if absent.
        let pkgURL = URL(fileURLWithPath: releaseDir + "/package.json")
        if !fm.fileExists(atPath: pkgURL.path) {
            let pkg = ["type": "module", "name": "aether-node-daemon-runtime", "version": version] as [String: String]
            let data = try JSONSerialization.data(withJSONObject: pkg, options: [.prettyPrinted])
            try data.write(to: pkgURL)
        }
        // Write manifest.json merging.
        let manifestURL = URL(fileURLWithPath: releaseDir + "/manifest.json")
        var manifestObj: [String: Any] = [:]
        if let existing = try? Data(contentsOf: manifestURL), let obj = try? JSONSerialization.jsonObject(with: existing) as? [String: Any] { manifestObj = obj }
        manifestObj["version"] = version
        manifestObj["buildTime"] = ISO8601DateFormatter().string(from: Date())
        manifestObj["installedAt"] = manifestObj["buildTime"]
        manifestObj["protocolVersion"] = protocolVersion
        manifestObj["platform"] = KernelRuntime.platformName
        manifestObj["arch"] = KernelRuntime.archName
        let mdata = try JSONSerialization.data(withJSONObject: manifestObj, options: [.prettyPrinted])
        try mdata.write(to: manifestURL)

        _ = try KernelRuntime.switchActiveKernel(runtimeRoot: runtimeRoot, targetReleaseDir: releaseDir)
        KernelRuntime.pruneOldReleases(runtimeRoot: runtimeRoot)
        return (releaseId, version)
    }

    /// Keep the active, previous, and two newest other releases; drop older release directories.
    static func pruneOldReleases(runtimeRoot: String) {
        let fm = FileManager.default
        let releasesDir = runtimeRoot + "/releases"
        guard let names = try? fm.contentsOfDirectory(atPath: releasesDir) else { return }
        let active = shellReadLinkF(runtimeRoot + "/current").map { URL(fileURLWithPath: $0).lastPathComponent }
        let previous = shellReadLinkF(runtimeRoot + "/previous").map { URL(fileURLWithPath: $0).lastPathComponent }
        let sorted = names.filter { !$0.hasPrefix(".") }.sorted(by: >)
        var keep = Set<String>()
        if let active { keep.insert(active) }
        if let previous { keep.insert(previous) }
        var extras = 0
        for name in sorted {
            if keep.contains(name) { continue }
            if extras < 2 { keep.insert(name); extras += 1 }
        }
        for name in sorted where !keep.contains(name) {
            try? fm.removeItem(atPath: releasesDir + "/" + name)
        }
    }

    /// `realpathSync`-style resolution using `readlink -f`.
    static func shellReadLinkF(_ path: String) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "readlink -f \"$1\"", "_", path]
        let pipe = Pipe(); proc.standardOutput = pipe; proc.standardError = Pipe()
        try? proc.run(); proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return nil }
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return out?.nilIfEmpty
    }

    /// Atomic symlink repoint, matching `atomicSymlink`.
    static func atomicSymlink(_ linkPath: String, _ target: String) throws {
        let fm = FileManager.default
        let tmp = linkPath + ".tmp-\(UUID().uuidString)"
        try? fm.removeItem(atPath: tmp)
        // Relative target like the Node implementation uses.
        let linkDir = URL(fileURLWithPath: linkPath).deletingLastPathComponent()
        let targetURL = URL(fileURLWithPath: target)
        let rel = targetURL.path.replacingOccurrences(of: linkDir.path + "/", with: "")
        let finalTarget = target.hasPrefix(linkDir.path + "/") ? rel : target
        try fm.createSymbolicLink(atPath: tmp, withDestinationPath: finalTarget)
        guard rename(tmp, linkPath) == 0 else {
            let err = String(cString: strerror(errno))
            try? fm.removeItem(atPath: tmp)
            throw NSError(domain: "KernelRuntime", code: 1, userInfo: [NSLocalizedDescriptionKey: "rename failed: \(err)"])
        }
    }

    /// `rollbackHotKernel`, `toBuiltIn=false`: repoint `current` at `previous`, or remove `current`.
    @discardableResult
    static func rollbackHotKernel(toBuiltIn: Bool) -> (success: Bool, target: String, releaseId: String?) {
        let fm = FileManager.default
        if toBuiltIn {
            try? fm.removeItem(atPath: currentLink); try? fm.removeItem(atPath: previousLink)
            return (true, "builtin", nil)
        }
        let currentReal = shellReadLinkF(currentLink)
        let previousReal = shellReadLinkF(previousLink)
        if let previousReal, previousReal != currentReal, validateKernelDir(previousReal) {
            do { try atomicSymlink(currentLink, previousReal); try? fm.removeItem(atPath: previousLink); return (true, "previous", URL(fileURLWithPath: previousReal).lastPathComponent) }
            catch { return (false, "previous", nil) }
        }
        try? fm.removeItem(atPath: currentLink); try? fm.removeItem(atPath: previousLink)
        return (true, "builtin", nil)
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
