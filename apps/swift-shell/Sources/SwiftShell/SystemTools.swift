import AppKit
import CoreGraphics
import Foundation

/// Ports of Electron `system_*`, clipboard, screen-capture, `save_media`, and image helpers.
enum SystemTools {
    // MARK: - shell

    struct CmdResult { let status: Int32; let stdout: String; let stderr: String }

    @discardableResult
    static func runCapture(_ executable: String, _ args: [String], timeoutSecs: Double = 5, maxBytes: Int = 2 * 1024 * 1024) -> CmdResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args
        let outPipe = Pipe(); let errPipe = Pipe()
        proc.standardOutput = outPipe; proc.standardError = errPipe
        do { try proc.run() } catch { return CmdResult(status: -1, stdout: "", stderr: error.localizedDescription) }

        let group = DispatchGroup(); group.enter()
        var outputData = Data(); var errorData = Data()
        DispatchQueue.global().async { outputData = outPipe.fileHandleForReading.readDataToEndOfFile(); group.leave() }
        DispatchQueue.global().async { errorData = errPipe.fileHandleForReading.readDataToEndOfFile() }

        let waitResult = group.wait(timeout: .now() + timeoutSecs)
        if waitResult == .timedOut { proc.terminate() }
        proc.waitUntilExit()
        let stdout = String(decoding: outputData.prefix(maxBytes), as: UTF8.self)
        let stderr = String(decoding: errorData.prefix(maxBytes), as: UTF8.self)
        return CmdResult(status: proc.terminationStatus, stdout: stdout, stderr: stderr)
    }

    static func shell(_ command: String, timeoutSecs: Double = 5) -> CmdResult { runCapture("/bin/sh", ["-c", command], timeoutSecs: timeoutSecs) }

    // MARK: - active app

    static func activeApp() -> JSONValue {
        // macOS path matching Electron `osascript`.
        let script = """
        tell application "System Events"
        set frontApp to first application process whose frontmost is true
        set appName to name of frontApp
        set winTitle to ""
        try
        set winTitle to name of front window of frontApp
        end try
        return appName & "|||" & winTitle
        end tell
        """
        let result = runCapture("/usr/bin/osascript", ["-e", script], timeoutSecs: 5)
        let trimmed = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.components(separatedBy: "|||")
        if result.status == 0 {
            return .object(["name": .string(parts.first?.isEmpty == false ? parts[0] : "Finder"), "title": .string(parts.count > 1 ? parts[1] : "")])
        }
        // Fallback: self.
        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "AetherOS"
        let title = DispatchQueue.main.sync { NSApp.keyWindow?.title ?? "" }
        return .object(["name": .string(name), "title": .string(title)])
    }

    // MARK: - telemetry

    static func telemetry() -> JSONValue {
        let totalBytes = Double(ProcessInfo.processInfo.physicalMemory)
        let freeBytes = Double(freeMemoryBytes())
        let usedBytes = max(0, totalBytes - freeBytes)
        let gb = 1024.0 * 1024.0 * 1024.0
        let memUsagePct = totalBytes > 0 ? (1 - freeBytes / totalBytes) * 100 : 0
        let memory: [String: JSONValue] = [
            "totalGb": .number(totalBytes / gb), "freeGb": .number(freeBytes / gb),
            "usedGb": .number(usedBytes / gb), "usagePercent": .number(memUsagePct),
        ]

        // CPU.
        let cpuModel: String = {
            let result = runCapture("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"], timeoutSecs: 2)
            let t = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
            let i = runCapture("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand"], timeoutSecs: 2)
            let it = i.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            return it.isEmpty ? "Unknown CPU" : it
        }()
        var loadAvg = [Double](repeating: 0, count: 3)
        _ = getloadavg(&loadAvg, 3)
        let cpu: [String: JSONValue] = [
            "model": .string(cpuModel),
            "cores": .number(Double(ProcessInfo.processInfo.processorCount)),
            "loadAvg": .array(loadAvg.map(JSONValue.number)),
        ]

        // Disk (statfs home).
        var diskFields: [String: JSONValue] = [:]
        var fs = statfs()
        let home = NSHomeDirectory()
        if statfs(home, &fs) == 0 {
            let total = Double(UInt64(fs.f_blocks) * UInt64(fs.f_bsize))
            let free = Double(UInt64(fs.f_bavail) * UInt64(fs.f_bsize))
            let used = max(0, total - free)
            diskFields = [
                "totalGb": .number(total / gb), "freeGb": .number(free / gb), "usedGb": .number(used / gb),
                "usagePercent": .number(total > 0 ? (1 - free / total) * 100 : 0),
            ]
        }

        var out: [String: JSONValue] = ["cpu": .object(cpu), "memory": .object(memory)]
        if !diskFields.isEmpty { out["disk"] = .object(diskFields) }
        return .object(out)
    }

    static func freeMemoryBytes() -> UInt64 {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &stats) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                host_statistics64(mach_host_self(), HOST_VM_INFO64, intPtr, &count)
            }
        }
        guard kr == 0 else { return 0 }
        let pageSize = UInt64(getpagesize())
        // `freemem()` in Node reports available memory; include inactive/purgeable conservatively.
        let freePages = UInt64(stats.free_count) + UInt64(stats.inactive_count)
        return freePages * pageSize
    }

    // MARK: - ports

    struct PortProcessInfo { let command: String; let pid: Int; let user: String; let node: String; let port: Int }

    static func listPorts(filterPort: Int? = nil) -> [JSONValue] {
        let result = runCapture("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], timeoutSecs: 5, maxBytes: 2 * 1024 * 1024)
        guard result.status == 0 else { return [] }
        let lines = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n")
        guard lines.count > 1 else { return [] }
        var rows: [JSONValue] = []
        let regex = try? NSRegularExpression(pattern: ":(\\d+)\\s+\\(LISTEN\\)")
        for line in lines.dropFirst() {
            let trimmedLine = line.trimmingCharacters(in: .whitespaces)
            if trimmedLine.isEmpty { continue }
            let range = NSRange(trimmedLine.startIndex..., in: trimmedLine)
            guard let match = regex?.firstMatch(in: trimmedLine, range: range),
                  let portRange = Range(match.range(at: 1), in: trimmedLine) else { continue }
            guard let port = Int(trimmedLine[portRange]) else { continue }
            if let filterPort, port != filterPort { continue }
            let parts = trimmedLine.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
            rows.append(.object([
                "command": .string(parts.first ?? ""),
                "pid": .number(Double(parts.count > 1 ? Int(parts[1]) ?? 0 : 0)),
                "user": .string(parts.count > 2 ? parts[2] : ""),
                "node": .string(parts.count > 8 ? parts[8] : ""),
                "port": .number(Double(port)),
            ]))
        }
        return rows
    }

    static func killPort(_ portNumber: Int) throws -> JSONValue {
        guard portNumber >= 1, portNumber <= 65535 else { throw DaemonError.invalidRequest("Invalid port") }
        let result = runCapture("/usr/sbin/lsof", ["-tiTCP:\(portNumber)", "-sTCP:LISTEN"], timeoutSecs: 5)
        var killed: [Int] = []
        let selfPid = ProcessInfo.processInfo.processIdentifier
        for rawPid in result.stdout.components(separatedBy: .whitespacesAndNewlines) {
            guard let pid = Int(rawPid.trimmingCharacters(in: .whitespaces)), pid >= 2, pid != selfPid else { continue }
            if kill(pid_t(pid), SIGTERM) == 0 { killed.append(pid) }
        }
        return .object(["success": .bool(true), "killed": .array(killed.map { .number(Double($0)) })])
    }

    // MARK: - clipboard

    static func clipboard(_ action: String, text: String?) async throws -> JSONValue {
        let pasteboard = await MainActor.run { NSPasteboard.general }
        switch action {
        case "read":
            let text = await MainActor.run { pasteboard.string(forType: .string) ?? "" }
            let hasImage = await MainActor.run { pasteboard.canReadObject(forClasses: [NSImage.self], options: nil) }
            return .object(["text": .string(text), "hasImage": .bool(hasImage), "length": .number(Double(text.count))])
        case "write":
            guard let text else { throw DaemonError.invalidRequest("Clipboard action must be read or write with text") }
            await MainActor.run { pasteboard.clearContents(); pasteboard.setString(text, forType: .string) }
            return .object(["ok": .bool(true), "length": .number(Double(text.count))])
        default:
            throw DaemonError.invalidRequest("Clipboard action must be read or write with text")
        }
    }

    // MARK: - screen capture

    /// Fullscreen or self-window screenshot → PNG on disk + data URL. Matching `system_capture_screen`.
    static func captureScreen(target: String, savePath: String?, webViewCapture: (() async -> NSImage?)? = nil) async throws -> JSONValue {
        let image: NSImage?
        if target == "window" {
            image = await webViewCapture?()
        } else {
            image = captureMainScreen()
        }
        guard let image, let png = pngData(from: image), !png.isEmpty else { throw DaemonError.serverError("No screen image is available") }
        let path = (savePath?.trimmingCharacters(in: .whitespaces).nilIfEmpty.map { URL(fileURLWithPath: $0).standardizedFileURL.path })
            ?? (FileManager.default.temporaryDirectory.appendingPathComponent("aether-screen-\(Int(Date().timeIntervalSince1970 * 1000)).png").path)
        let url = URL(fileURLWithPath: path)
        try png.write(to: url, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
        let dataUrl = "data:image/png;base64,\(png.base64EncodedString())"
        return .object(["path": .string(path), "dataUrl": .string(dataUrl)])
    }

    static func captureMainScreen() -> NSImage? {
        // macOS 14+: `CGDisplayCreateImage` deprecated; still functional. Requires Screen Recording permission.
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        let displayID = CGMainDisplayID()
        guard let cg = CGDisplayCreateImage(displayID) else { return nil }
        let size = NSSize(width: CGFloat(cg.width), height: CGFloat(cg.height))
        return NSImage(cgImage: cg, size: size)
    }

    static func captureOwnWindowSnapshot() async -> NSImage? { nil }

    static func pngData(from image: NSImage) -> Data? {
        guard let cg = cgImage(from: image) else { return nil }
        let rep = NSBitmapImageRep(cgImage: cg)
        return rep.representation(using: .png, properties: [:])
    }

    static func cgImage(from image: NSImage) -> CGImage? {
        var rect = NSRect(origin: .zero, size: image.size)
        return image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
    }

    /// WKWebView screenshot region → JPEG, `capture_preview_region` (matches Electron clamps + 1440 + JPEG 82).
    static func jpegData(from image: NSImage, maxWidth: CGFloat = 1440, quality: CGFloat = 0.82) -> (data: Data, width: Int, height: Int)? {
        guard let cg = cgImage(from: image), cg.width > 0, cg.height > 0 else { return nil }
        let srcW = CGFloat(cg.width), srcH = CGFloat(cg.height)
        let outW = min(srcW, maxWidth)
        let outH = srcH * (outW / srcW)
        let outWi = Int(outW.rounded()), outHi = Int(outH.rounded())
        guard outWi > 0, outHi > 0 else { return nil }

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(data: nil, width: outWi, height: outHi, bitsPerComponent: 8, bytesPerRow: outWi * 4, space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: outW, height: outH))
        guard let scaled = ctx.makeImage() else { return nil }
        let rep = NSBitmapImageRep(cgImage: scaled)
        guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]) else { return nil }
        return (data, outWi, outHi)
    }

    // MARK: - save_media

    static func saveMedia(input: [String: JSONValue]) async throws -> JSONValue {
        var bytes: Data
        if let data = input["data"]?.stringValue, !data.isEmpty {
            let encoded = data.contains(";base64,") ? String(data[(data.range(of: ";base64,")!.upperBound)...]) : data
            guard let decoded = Data(base64Encoded: encoded) else { throw DaemonError.invalidRequest("Invalid base64 media data") }
            bytes = decoded
        } else if let urlString = input["url"]?.stringValue {
            guard let url = URL(string: urlString), url.scheme == "https" else { throw DaemonError.invalidRequest("Only HTTPS media URLs can be saved") }
            var request = URLRequest(url: url); request.timeoutInterval = 30
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) { throw DaemonError.serverError("Media download failed: HTTP \(http.statusCode)") }
            if data.count > 100 * 1024 * 1024 { throw DaemonError.serverError("Media exceeds the 100 MB save limit") }
            bytes = data
        } else { throw DaemonError.invalidRequest("save_media requires data or an HTTPS URL") }
        guard !bytes.isEmpty else { throw DaemonError.invalidRequest("Media data is empty") }

        let requestedName = (input["filename"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces)
        let baseName = requestedName.isEmpty ? "" : URL(fileURLWithPath: requestedName).lastPathComponent
        let mime = input["mimeType"]?.stringValue ?? ""
        let fallbackExt = mime.contains("png") ? ".png" : mime.contains("jpeg") ? ".jpg" : ".bin"
        let defaultName = baseName.isEmpty ? "aether-media-\(Int(Date().timeIntervalSince1970 * 1000))\(fallbackExt)" : baseName

        let chosen: URL? = await MainActor.run { () -> URL? in
            let panel = NSSavePanel()
            let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            panel.directoryURL = downloads
            panel.nameFieldStringValue = defaultName
            guard panel.runModal() == .OK else { return nil }
            return panel.url
        }
        guard let chosen else { return .null }
        try bytes.write(to: chosen, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: chosen.path)
        return .string(chosen.path)
    }
}
