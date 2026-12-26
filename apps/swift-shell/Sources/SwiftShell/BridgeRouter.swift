import AppKit
import UniformTypeIdentifiers
import WebKit

/// Routes renderer `invoke(channel,args)` calls to the daemon, mirroring
/// `apps/desktop/electron/main.ts`. Channels not yet ported throw `unsupported`.
final class BridgeRouter: @unchecked Sendable {
    static let shared = BridgeRouter()

    private weak var webView: WKWebView?
    private weak var petWebView: WKWebView?
    private var booted = false

    // Channels consciously not ported in P0, reported honestly to the caller.
    /// Honesty map for P0 parity: channels that route but remain simplified are documented
    /// at each case; currently every renderer invoke name has a route.

    // MARK: - Wiring

    func attach(webView: WKWebView) { self.webView = webView }
    func attachPet(webView: WKWebView) { self.petWebView = webView }

    func boot() async {
        guard !booted else { return }
        booted = true
        ConversationStreams.shared.onEvent = { [weak self] channel, payload in
            self?.push(channel: channel, payload: payload)
            // Daemon-side proactive events (intel pushes, kernel guards, task results) are
            // global frames; mirror them as real macOS notifications so the app does not have
            // to be in the foreground to act like an assistant.
            guard channel == "aether:conversation-event",
                  let event = payload["event"],
                  event["type"]?.stringValue == "desktop_notification",
                  let title = event["title"]?.stringValue
            else { return }
            let body = event["body"]?.stringValue ?? event["message"]?.stringValue ?? ""
            guard !body.isEmpty else { return }
            let view = event["view"]?.stringValue
            Notifications.shared.show(title: title, body: body) { [weak self] in
                Notifications.shared.focusMainWindow()
                if let view {
                    self?.push(channel: "aether:navigate", payload: .object(["view": .string(view)]))
                }
            }
        }
        // `daemonReady` in Electron main; reuse a reachable daemon or start the bundled kernel.
        let ready = await DaemonSupervisor.shared.ensureRunning()
        publishDaemonStatus(ready ? "connected" : "disconnected")
        _ = ConversationStreams.shared.subscribe(sessionId: "*")
    }

    func push(channel: String, payload: JSONValue) {
        let channelJS = JSONValue.string(channel).serialized()
        let payloadJS = payload.serialized()
        let script = "window.__aetherEvent(\(channelJS), \(payloadJS));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script)
            self?.petWebView?.evaluateJavaScript(script)
        }
    }

    func emit(channel: String, payload: JSONValue) {
        if channel == "aether:emit" { return }
        if channel == "aether:select-conversation" {
            push(channel: channel, payload: payload)
        }
    }

    // MARK: - Dispatch helpers

    private func sessionId(_ input: [String: JSONValue]) -> String {
        input["instanceId"]?.stringValue ?? input["sessionId"]?.stringValue ?? ""
    }

    /// Retry once after bringing the daemon back: the kernel can die with the desktop
    /// that spawned it, and every per-request socket then fails with ENOENT until one
    /// caller restarts it.
    private func withDaemonRecovery<T>(_ body: () async throws -> T) async throws -> T {
        do { return try await body() }
        catch let error as DaemonError {
            switch error {
            case .connectFailed, .closedBeforeResponse, .timeout:
                if await DaemonSupervisor.shared.ensureRunning() {
                    publishDaemonStatus("connected")
                    return try await body()
                }
                publishDaemonStatus("disconnected")
                throw error
            default: throw error
            }
        }
    }

    func publishDaemonStatus(_ status: String) {
        ShellStatus.shared.setDaemonConnected(status == "connected")
        push(channel: "aether:daemon-status", payload: .string(status))
    }

    private func appOp(_ name: String, _ extra: [String: JSONValue] = [:], input: [String: JSONValue] = [:], timeoutMs: Int = 30_000) async throws -> JSONValue {
        try await withDaemonRecovery { try await DaemonClient.shared.appOp(name, extra, input: input, timeoutMs: timeoutMs) }
    }

    private func rpc(sessionId: String, _ type: String, _ extra: [String: JSONValue] = [:], timeoutMs: Int = 30_000) async throws -> JSONValue {
        try await withDaemonRecovery { try await DaemonClient.shared.rpc(sessionId: sessionId, type, extra, timeoutMs: timeoutMs) }
    }

    // MARK: - Main invoke

    func invoke(channel: String, args: [String: JSONValue]) async throws -> JSONValue? {
        let input = args
        let sid = sessionId(input)

        // ---- P0 pre-switch channels we can serve ----
        switch channel {
        case "open_external", "open_external_url":
            let urlStr = input["url"]?.stringValue ?? ""
            guard let url = URL(string: urlStr), url.scheme == "https" || url.scheme == "http" || channel == "open_external_url" && urlStr.lowercased().hasPrefix("http") else {
                throw DaemonError.invalidRequest("unsupported external URL scheme")
            }
            guard let httpURL = URL(string: urlStr), httpURL.scheme == "https" || httpURL.scheme == "http" else {
                throw DaemonError.invalidRequest("只允许打开 http(s) 链接")
            }
            _ = await MainActor.run { NSWorkspace.shared.open(httpURL) }
            return .bool(true)
        case "focus_main_window", "open_main_from_island", "open_main_from_pet":
            await MainActor.run { NSApp.activate(ignoringOtherApps: true); NSApp.windows.first?.makeKeyAndOrderFront(nil) }
            if let target = input["instanceId"]?.stringValue, !target.isEmpty { push(channel: "aether:select-conversation", payload: .string(target)) }
            return .bool(true)
        case "select_workspace":
            return await MainActor.run { () -> JSONValue in
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.canCreateDirectories = true
                if let defaultPath = input["defaultPath"]?.stringValue, !defaultPath.isEmpty { panel.directoryURL = URL(fileURLWithPath: defaultPath) }
                let ok = panel.runModal() == .OK
                guard ok, let url = panel.url else { return .null }
                return .string(url.path)
            }
        case "set_native_theme":
            let mode = input["mode"]?.stringValue ?? input["theme"]?.stringValue ?? ""
            await MainActor.run {
                NSApp.appearance = mode == "dark" ? NSAppearance(named: .darkAqua) : mode == "light" ? NSAppearance(named: .aqua) : nil
            }
            let effective = await MainActor.run { NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light" }
            push(channel: "aether:theme-sync", payload: .string(effective))
            return .bool(true)
        case "notify_task_completed":
            // Electron parity: respect the desktopNotifications setting and the
            // notificationThresholdSec floor unless the caller forces it.
            let settings = (try? await appOp("get_app_settings"))?.objectValue
            if settings?["desktopNotifications"]?.boolValue == false { return .bool(false) }
            let thresholdMs = max(0, settings?["notificationThresholdSec"]?.numberValue ?? 5) * 1_000
            let durationMs = input["durationMs"]?.numberValue ?? 0
            if input["force"]?.boolValue != true, durationMs < thresholdMs { return .bool(false) }
            let title = input["title"]?.stringValue ?? "AetherOS"
            let body = input["message"]?.stringValue ?? input["body"]?.stringValue ?? "任务完成"
            return .bool(Notifications.shared.show(title: title, body: body) { Notifications.shared.focusMainWindow() })
        default: break
        }

        // ---- Mechanical appOp channels (173 + simple forwards) ----
        if let op = mechanicalAppRoutes[channel] {
            return try await appOp(op, input: input)
        }

        // ---- Conversation sessions ----
        switch channel {
        case "create_conversation":
            return try await createConversation(input)
        case "get_conversation":
            let result = try await appOp("get_conversation", input: input)
            if !sid.isEmpty, sid != "*" { _ = ConversationStreams.shared.subscribe(sessionId: sid) }
            return result
        case "rename_conversation":
            guard !sid.isEmpty, let name = input["name"]?.stringValue else { throw DaemonError.invalidRequest("rename_conversation requires instanceId and name") }
            _ = try await DaemonClient.shared.request("rename_session", fields: ["sessionId": .string(sid), "name": .string(name)])
            return .object(["id": .string(sid), "sessionId": .string(sid), "status": .string("stopped"), "mode": .string("work"), "label": .string(name)])
        case "fork_conversation":
            let sourceSessionId = input["sourceInstanceId"]?.stringValue?.trimmingCharacters(in: .whitespaces) ?? sid
            guard !sourceSessionId.isEmpty else { throw DaemonError.invalidRequest("fork_conversation requires sourceInstanceId") }
            var fields: [String: JSONValue] = ["sourceSessionId": .string(sourceSessionId)]
            if let upTo = input["upToEntryId"]?.stringValue?.trimmingCharacters(in: .whitespaces), !upTo.isEmpty { fields["upToEntryId"] = .string(upTo) }
            if input["excludeTarget"]?.boolValue == true { fields["excludeTarget"] = .bool(true) }
            if let name = input["name"]?.stringValue?.trimmingCharacters(in: .whitespaces), !name.isEmpty { fields["name"] = .string(name) }
            let forked = try await DaemonClient.shared.request("fork_session", fields: fields)
            guard let id = forked["sessionId"]?.stringValue, let session = forked["session"]?.objectValue else { throw DaemonError.serverError("Node daemon failed to fork conversation") }
            return .object([
                "id": .string(id), "sessionId": .string(id), "status": .string("stopped"),
                "mode": .string(session["mode"]?.stringValue == "code" ? "code" : "work"),
                "cwd": session["cwd"] ?? .null, "label": session["name"] ?? .null,
                "createdAt": session["createdAt"] ?? .null, "lastSeenAt": session["updatedAt"] ?? .null,
                "copiedEntries": forked["copiedEntries"] ?? .number(0),
            ])
        case "set_conversation_workspace":
            guard !sid.isEmpty, let cwd = input["cwd"]?.stringValue else { throw DaemonError.invalidRequest("set_conversation_workspace requires instanceId and cwd") }
            _ = try await DaemonClient.shared.request("update_session_workspace", fields: ["sessionId": .string(sid), "cwd": .string(cwd)])
            return .object(["ok": .bool(true), "cwd": .string(cwd)])
        case "delete_conversation":
            guard !sid.isEmpty else { throw DaemonError.invalidRequest("delete_conversation requires instanceId") }
            ConversationStreams.shared.unsubscribe(sessionId: sid)
            _ = try await DaemonClient.shared.request("delete_session", fields: ["sessionId": .string(sid)])
            return .bool(true)
        case "stop_instance":
            guard !sid.isEmpty else { throw DaemonError.invalidRequest("stop_instance requires instanceId") }
            _ = try await DaemonClient.shared.request("stop_session", fields: ["sessionId": .string(sid)])
            return .bool(true)
        case "stop_conversation_stream":
            guard !sid.isEmpty else { throw DaemonError.invalidRequest("stop_conversation_stream requires instanceId") }
            ConversationStreams.shared.unsubscribe(sessionId: sid)
            return .bool(true)
        case "watch_conversation_stream":
            guard !sid.isEmpty else { throw DaemonError.invalidRequest("watch_conversation_stream requires instanceId") }
            return .bool(ConversationStreams.shared.subscribe(sessionId: sid))
        case "watch_conversation":
            guard !sid.isEmpty else { throw DaemonError.invalidRequest("watch_conversation requires instanceId") }
            return try await appOp("watch_conversation", ["instanceId": .string(sid)], input: input)

        // ---- Messaging ----
        case "send_message":
            guard let message = input["message"]?.stringValue else { throw DaemonError.invalidRequest("send_message requires message") }
            if !sid.isEmpty, sid != "*" { _ = ConversationStreams.shared.subscribe(sessionId: sid) }
            var extra: [String: JSONValue] = ["message": .string(message)]
            if let images = input["images"]?.arrayValue { extra["images"] = .array(images) }
            if let sub = input["submissionId"]?.stringValue { extra["submissionId"] = .string(sub) }
            if let name = input["sessionName"]?.stringValue?.trimmingCharacters(in: .whitespaces), !name.isEmpty { extra["sessionName"] = .string(name) }
            if let wb = input["whenBusy"]?.stringValue, wb == "queue" || wb == "steer" { extra["whenBusy"] = .string(wb) }
            return try await rpc(sessionId: sid, "prompt", extra)
        case "retry_last_turn":
            if !sid.isEmpty { _ = ConversationStreams.shared.subscribe(sessionId: sid) }
            var extra: [String: JSONValue] = [:]
            if let sub = input["submissionId"]?.stringValue { extra["submissionId"] = .string(sub) }
            if let target = input["targetEntryId"]?.stringValue { extra["targetEntryId"] = .string(target) }
            return try await rpc(sessionId: sid, "retry", extra)
        case "abort_conversation":
            var extra: [String: JSONValue] = [:]
            if let reason = input["reason"]?.stringValue { extra["reason"] = .string(reason) }
            let result = try await rpc(sessionId: sid, "abort", extra)
            return .bool(result["aborted"]?.boolValue == true)
        case "steer_conversation":
            guard let message = input["message"]?.stringValue else { throw DaemonError.invalidRequest("steer_conversation requires message") }
            var extra: [String: JSONValue] = ["message": .string(message)]
            if let images = input["images"]?.arrayValue { extra["images"] = .array(images) }
            return try await rpc(sessionId: sid, "steer", extra)
        case "follow_up_conversation":
            guard let message = input["message"]?.stringValue else { throw DaemonError.invalidRequest("follow_up_conversation requires message") }
            var extra: [String: JSONValue] = ["message": .string(message)]
            if let images = input["images"]?.arrayValue { extra["images"] = .array(images) }
            return try await rpc(sessionId: sid, "follow_up", extra)

        // ---- Tasks / misc shaping ----
        case "delete_task":
            let result = try await appOp("delete_task", input: input)
            return .bool(result["deleted"]?.boolValue == true)
        case "read_run_log":
            let result = try await appOp("read_run_log", input: input)
            return .string(result["text"]?.stringValue ?? "")

        // ---- Timeout-customized pure appOp forwards (not picked up by generated table) ----
        // Shared appOp fall-through in Electron (channel name == op name).
        case "get_media_capabilities", "get_video", "get_tech_feed":
            return try await appOp(channel, input: input)
        case "generate_image", "create_video":
            return try await appOp(channel, input: input, timeoutMs: 180_000)
        case "security_records", "revoke_capability_grant",
             "world_record_observation", "world_get_entity", "world_get_workspace_state", "world_list_workspace_summaries",
             "world_get_live_snapshot", "world_list_observations",
             "world_retention_list_policies", "world_retention_upsert_policy", "world_retention_delete_policy",
             "world_link_identity", "world_revoke_identity_link",
             "runtime_trigger_list_rules", "runtime_trigger_upsert_rule", "runtime_trigger_delete_rule",
             "list_gateway_executions":
            return try await appOp(channel, input: input)

        // Package/capability installs (long timeouts in Electron).
        case "install_conversation_package": return try await appOp("install_conversation_package", input: input, timeoutMs: 5 * 60_000)
        case "remove_conversation_package": return try await appOp("remove_conversation_package", input: input, timeoutMs: 5 * 60_000)
        case "fetch_marketplace_repo": return try await appOp("fetch_marketplace_repo", input: input, timeoutMs: 30_000)
        case "import_skill_from_url": return try await appOp("import_skill_from_url", input: input, timeoutMs: 60_000)

        // `list_memory_index`: Electron maps `memoryType`, then renders `list_memory` entries.
        case "list_memory_index":
            let result = try await appOp("list_memory", ["scope": .string(input["scope"]?.stringValue == "global" ? "global" : "project")], input: input)
            let entries = result["entries"]?.arrayValue ?? []
            return .array(entries.map { entry in
                let type = entry["type"]?.stringValue ?? "context"
                let key = entry["key"]?.stringValue ?? ""
                let value = entry["value"]?.stringValue ?? ""
                return .string("[\(type)] \(key): \(value)")
            })
        // `write_memory_entry`: Electron passes `memoryType` as `type`, returns `.ok`.
        case "write_memory_entry":
            let result = try await appOp("write_memory_entry", ["type": input["memoryType"] ?? .null], input: input)
            return .bool(result["ok"]?.boolValue == true)
        case "delete_memory_entry":
            let result = try await appOp("delete_memory_entry", ["type": input["memoryType"] ?? .null], input: input)
            return .bool(result["deleted"]?.boolValue == true)

        case "extract_document_text":
            guard let name = input["name"]?.stringValue, let data = input["data"]?.stringValue else { throw DaemonError.invalidRequest("extract_document_text requires name and data") }
            return .object(["text": .string(try await DocumentText.extract(name: name, data: data))])
        case "test_mcp_server": return try await appOp("test_mcp_server", input: input, timeoutMs: 45_000)
        case "audit_mcp_connectors": return try await appOp("audit_mcp_connectors", input: input, timeoutMs: 120_000)
        case "mcp_pool_health": return try await appOp("mcp_pool_health", input: input)
        // ---- Capture ----
        case "capture_preview_region":
            guard let webView else { throw DaemonError.serverError("no webview") }
            let rawX = (input["x"]?.numberValue ?? 0).rounded(); let rawY = (input["y"]?.numberValue ?? 0).rounded()
            let rawW = (input["width"]?.numberValue ?? 0).rounded(); let rawH = (input["height"]?.numberValue ?? 0).rounded()
            guard rawW >= 20, rawH >= 20, rawW.isFinite, rawH.isFinite else { throw DaemonError.invalidRequest("预览区域尺寸无效，无法截图") }
            let rect = NSRect(x: max(0, rawX), y: max(0, rawY), width: min(4096, rawW), height: min(4096, rawH))
            let snapshotConf = WKSnapshotConfiguration(); snapshotConf.rect = rect
            let snapshot: NSImage
            do { snapshot = try await webView.takeSnapshot(configuration: snapshotConf) } catch { throw DaemonError.serverError("未能截取预览画面") }
            guard snapshot.size.width > 0, snapshot.size.height > 0, let jpeg = SystemTools.jpegData(from: snapshot, maxWidth: 1440, quality: 0.82) else { throw DaemonError.serverError("未能截取预览画面") }
            return .object([
                "mimeType": .string("image/jpeg"),
                "data": .string(jpeg.data.base64EncodedString()),
                "width": .number(Double(jpeg.width)), "height": .number(Double(jpeg.height)),
            ])
        case "system_capture_screen":
            let webViewSnapshot: (() async -> NSImage?)?
            if input["target"]?.stringValue == "window", let wv = webView { webViewSnapshot = { try? await wv.takeSnapshot(configuration: nil) } }
            else { webViewSnapshot = nil }
            return try await SystemTools.captureScreen(
                target: input["target"]?.stringValue ?? "screen",
                savePath: input["savePath"]?.stringValue,
                webViewCapture: webViewSnapshot
            )

        // ---- System shell ----
        case "system_get_active_app": return SystemTools.activeApp()
        case "system_get_telemetry": return SystemTools.telemetry()
        case "system_list_ports":
            var filterPort: Int? = nil
            if let p = input["port"]?.numberValue, p.isFinite { filterPort = Int(p) }
            return .array(SystemTools.listPorts(filterPort: filterPort))
        case "system_kill_port":
            let port = Int((input["port"]?.numberValue ?? -1).rounded())
            return try SystemTools.killPort(port)
        case "system_manage_clipboard":
            let action = input["action"]?.stringValue ?? ""
            let text = input["text"]?.stringValue
            return try await SystemTools.clipboard(action, text: text)
        case "save_media": return try await SystemTools.saveMedia(input: input)

        // ---- OAuth loopback + app/MCP authorization ----
        case "listen_oauth_callback":
            let state = input["state"]?.stringValue ?? ""
            if state.isEmpty { throw DaemonError.invalidRequest("Missing OAuth state") }
            try await OAuthLoopback.listen(state: state) { [weak self] hash in
                self?.push(channel: "aether:oauth-callback", payload: .object(["hash": .string(hash)]))
            }
            return .bool(true)
        case "authorize_app":
            let started = try await appOp("begin_app_authorization", ["appId": input["appId"] ?? .null], input: input)
            if let urlStr = started["authorizeUrl"]?.stringValue, let url = URL(string: urlStr), url.scheme == "https" || url.scheme == "http" {
                _ = await MainActor.run { NSWorkspace.shared.open(url) }
            }
            return started
        case "authorize_mcp_server":
            let started = try await appOp("authorize_mcp_server", input: input, timeoutMs: 60_000)
            if started["status"]?.stringValue == "redirect", let urlStr = started["authorizeUrl"]?.stringValue, let url = URL(string: urlStr) {
                _ = await MainActor.run { NSWorkspace.shared.open(url) }
            }
            return started
        case "connect_remote_app":
            let started = try await appOp("connect_remote_app", input: input, timeoutMs: 60_000)
            var result = started.objectValue ?? [:]
            var opened = false; var openError: String? = nil
            if result["status"]?.stringValue == "redirect", let urlStr = result["authorizeUrl"]?.stringValue, let url = URL(string: urlStr) {
                let ok = await MainActor.run { NSWorkspace.shared.open(url) }
                opened = ok
                if !ok { openError = "failed to open external URL" }
            }
            result["opened"] = .bool(opened)
            if let openError { result["openError"] = .string(openError) }
            return .object(result)

        // ---- Pet-companion subset implementable without the proactive engine ----
        case "capture_ambient_screen":
            // Screen + system audio capture permission on macOS = Screen Recording.
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            guard let image = SystemTools.captureMainScreen(), let jpeg = SystemTools.jpegData(from: image, maxWidth: 1440, quality: 0.78) else {
                return .object(["error": .string("未能截取屏幕画面，请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中允许 AetherOS。"), "permissionDenied": .bool(!CGPreflightScreenCaptureAccess())])
            }
            let data = jpeg.data.base64EncodedString()
            return .object(["mimeType": .string("image/jpeg"), "data": .string(data), "previewUrl": .string("data:image/jpeg;base64,\(data)")])
        case "read_clipboard_image":
            let img: NSImage? = await MainActor.run {
                NSPasteboard.general.readObjects(forClasses: [NSImage.self], options: nil)?.first as? NSImage
            }
            guard let img, let jpeg = SystemTools.jpegData(from: img, maxWidth: 1440, quality: 0.8) else { return .null }
            let data = jpeg.data.base64EncodedString()
            return .object(["mimeType": .string("image/jpeg"), "data": .string(data), "previewUrl": .string("data:image/jpeg;base64,\(data)")])
        case "copy_proactive_text":
            let text = input["text"]?.stringValue ?? ""
            guard !text.isEmpty else { return .bool(false) }
            await MainActor.run { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string) }
            return .bool(true)

        // ---- Island / HUD ----
        case "show_island_window":
            IslandController.shared.show()
            return .bool(true)
        case "hide_island_window":
            IslandController.shared.hide()
            return .bool(true)
        case "toggle_island_window":
            IslandController.shared.toggle()
            return .bool(true)
        case "set_island_expanded":
            IslandController.shared.setExpanded(input["expanded"]?.boolValue == true)
            return .bool(true)
        case "toggle_hud_window":
            return await MainActor.run { .bool(AppDelegate.shared?.toggleMainWindowVisibility() ?? false) }

        // ---- Superagent ----
        case "superagent_promote_evaluation": return try await appOp("superagent_promote_evaluation", input: input)


        case "open_file_in_editor":
            guard let filePathArg = input["filePath"]?.stringValue else { throw DaemonError.invalidRequest("open_file_in_editor requires filePath") }
            let home = NSHomeDirectory()
            let rawCwd = input["cwd"]?.stringValue?.trimmingCharacters(in: .whitespaces)
            let baseDir = URL(fileURLWithPath: (rawCwd?.isEmpty == false ? rawCwd! : home)).standardizedFileURL.path
            var cleaned = filePathArg.trimmingCharacters(in: .whitespaces)
            cleaned = cleaned.replacingOccurrences(of: #"#L?\d+(?:-\d+)?$"#, with: "", options: [.regularExpression, .caseInsensitive])
            if cleaned.hasPrefix("./") { cleaned = String(cleaned.dropFirst(2)) }
            func resolvePath(_ base: String, _ rel: String) -> String {
                if rel.hasPrefix("/") { return URL(fileURLWithPath: rel).standardizedFileURL.path }
                return URL(fileURLWithPath: base).appendingPathComponent(rel).standardizedFileURL.path
            }
            let fm = FileManager.default
            var filePath = resolvePath(baseDir, cleaned)
            if !fm.fileExists(atPath: filePath), !cleaned.hasPrefix("/") {
                let baseName = URL(fileURLWithPath: baseDir).lastPathComponent
                let normalized = cleaned.replacingOccurrences(of: "\\", with: "/")
                if !baseName.isEmpty, normalized.hasPrefix(baseName + "/") {
                    let alt = resolvePath(baseDir, String(normalized.dropFirst(baseName.count + 1)))
                    if fm.fileExists(atPath: alt) { filePath = alt }
                }
            }
            guard fm.fileExists(atPath: filePath) else { return .object(["success": .bool(false), "error": .string("未找到文件：\(cleaned)")]) }
            let ok = await MainActor.run { NSWorkspace.shared.open(URL(fileURLWithPath: filePath)) }
            return .object(["success": .bool(ok)])


        // `speech` reserved: Electron currently returns false in this checkout.
        case "start_speech_recognition", "stop_speech_recognition": return .bool(false)

        // `get_pet_window_state`.
        case "get_pet_window_state": return .bool(PetCompanion.shared.isVisible)

        // ---- Pet companion window + proactive (P0 in-memory; no ambient watcher / preference learner) ----
        case "show_pet_window": PetCompanion.shared.show(); return .bool(true)
        case "hide_pet_window": PetCompanion.shared.hide(); return .bool(false)
        case "toggle_pet_window": PetCompanion.shared.toggle(); return .bool(PetCompanion.shared.isVisible)
        case "set_pet_expanded":
            let expanded = input["expanded"]?.boolValue == true
            return .bool(PetCompanion.shared.setExpanded(expanded, preserveAmbient: input["preserveAmbient"]?.boolValue == true))
        case "pet_renderer_ready": return .bool(PetCompanion.shared.petRendererReady())
        case "move_pet_window":
            let dx = Int((input["dx"]?.numberValue ?? 0).rounded()); let dy = Int((input["dy"]?.numberValue ?? 0).rounded())
            PetCompanion.shared.moveBy(dx: dx, dy: dy); return .bool(true)
        case "set_pet_mouse_passthrough": PetCompanion.shared.setMousePassthrough(input["ignore"]?.boolValue == true); return .bool(true)
        case "pet_release_keyboard_focus": return .bool(PetCompanion.shared.releaseKeyboardFocus())
        case "restore_pet_external_focus": return .bool(PetCompanion.shared.restoreExternalFocus())
        case "show_pet_context_menu": PetCompanion.shared.showContextMenu(); return .bool(true)
        case "get_pet_companion_context": return PetCompanion.shared.getPetCompanionContext()
        case "get_pet_ambient_context": return await PetCompanion.shared.getPetAmbientContext(refresh: input["refresh"]?.boolValue == true)
        case "get_proactive_status": return PetCompanion.shared.getProactiveStatus()
        case "set_proactive_enabled": return PetCompanion.shared.setProactiveEnabled(input["enabled"]?.boolValue == true)
        case "set_visual_perception_enabled": return PetCompanion.shared.setVisualPerceptionEnabled(input["enabled"]?.boolValue == true)
        case "snooze_proactive":
            let minutes = input["minutes"]?.numberValue ?? 30
            return PetCompanion.shared.snoozeProactive(minutes: minutes)
        case "dismiss_proactive_nudge":
            let had = PetCompanion.shared.clearNudge(
                id: input["id"]?.stringValue, accepted: input["accepted"]?.boolValue == true, autoExpired: input["autoExpired"]?.boolValue == true)
            return .bool(had)
        case "record_proactive_feedback":
            return .bool(PetCompanion.shared.recordProactiveFeedback(
                triggerKind: input["triggerKind"]?.stringValue,
                outcome: input["outcome"]?.stringValue == "dismissed" ? "dismissed" : "accepted",
                urlIntent: input["urlIntent"]?.stringValue, url: input["url"]?.stringValue))
        case "execute_proactive_native_action":
            return await PetCompanion.shared.executeProactiveNativeAction(
                kind: input["kind"]?.stringValue ?? "", url: input["url"]?.stringValue, appName: input["appName"]?.stringValue,
                bundleId: input["bundleId"]?.stringValue, triggerKind: input["triggerKind"]?.stringValue, nudgeId: input["nudgeId"]?.stringValue)
        case "trigger_proactive_now": return await PetCompanion.shared.triggerProactiveNow(forceRetryPermissions: input["forceRetryPermissions"]?.boolValue == true)

        // ---- Daemon lifecycle ----
        case "start_daemon":
            return .bool(await DaemonSupervisor.shared.start())
        case "stop_daemon":
            return .bool(await DaemonSupervisor.shared.stop())
        case "restart_daemon":
            return .bool(await DaemonSupervisor.shared.restart())

        // ---- Kernel runtime updater (local-only, P0) ----
        case "runtime_get_info":
            let live = try? await DaemonClient.shared.request("health", timeoutMs: 2_000)
            let kernel = KernelRuntime.resolve()
            let manifest = kernel.manifest
            let currentVersion = live?["version"]?.stringValue?.nilIfEmpty ?? manifest?.version ?? "unknown"
            return .object([
                "currentVersion": .string(currentVersion),
                "piVersion": manifest?.piVersion.map(JSONValue.string) ?? .null,
                "buildTime": manifest?.buildTime.map(JSONValue.string) ?? .null,
                "gitCommit": manifest?.gitCommit.map(JSONValue.string) ?? .null,
                "isHotUpdated": .bool(kernel.source == .hotUpdate),
                "runtimePath": .string(live?["runtimePath"]?.stringValue ?? kernel.runtimeDir),
                "builtInVersion": .null,
                "builtInPath": .string(Bundle.main.resourceURL?.appendingPathComponent("node-daemon").path ?? ""),
            ])
        case "runtime_check_update":
            let kernel = KernelRuntime.resolve()
            return .object(["hasUpdate": .bool(false), "currentVersion": .string(kernel.manifest?.version ?? "unknown")])
        case "runtime_download_apply":
            throw DaemonError.unsupported("当前版本暂未启用在线拉取，请使用本地离线包安装 (.zip) 或运行 yarn kernel:update")
        case "runtime_rollback":
            _ = await DaemonSupervisor.shared.stop()
            let result = KernelRuntime.rollbackHotKernel(toBuiltIn: true)
            _ = await DaemonSupervisor.shared.start()
            return .object(["success": .bool(result.success)])
        case "runtime_install_local":
            let zipPath = input["zipPath"]?.stringValue?.trimmingCharacters(in: .whitespaces) ?? ""
            guard !zipPath.isEmpty else { return .object(["success": .bool(false), "error": .string("请先选择本地内核更新包 (.zip)")]) }
            do {
                _ = await DaemonSupervisor.shared.stop()
                let installed = try await KernelRuntime.installKernelFromZip(zipPath: zipPath)
                push(channel: "aether:runtime-update-progress", payload: .object(["stage": .string("restarting"), "percent": .number(90)]))
                let ok = await DaemonSupervisor.shared.start()
                push(channel: "aether:runtime-update-progress", payload: .object(["stage": .string(ok ? "completed" : "error"), "percent": .number(ok ? 100 : 0)]))
                return .object(["success": .bool(ok), "version": .string(installed.version), "releaseId": .string(installed.releaseId)])
            } catch {
                return .object(["success": .bool(false), "error": .string(error.localizedDescription)])
            }
        case "runtime_select_zip_file":
            return await MainActor.run { () -> JSONValue in
                let panel = NSOpenPanel()
                panel.canChooseDirectories = false
                panel.canChooseFiles = true
                panel.allowedContentTypes = [.zip]
                panel.canCreateDirectories = false
                guard panel.runModal() == .OK, let url = panel.url else { return .null }
                return .string(url.path)
            }

        case "get_snapshot": return try await appOp("get_snapshot", ["includeStopped": .bool(input["includeStopped"]?.boolValue == true)], input: input)
        case "superagent_submit": return try await appOp("superagent_submit", input: input, timeoutMs: 70_000)
        case "execute_through_gateway": return try await appOp("execute_through_gateway", input: input, timeoutMs: 70_000)
        case "execute_action_card": return try await appOp("execute_action_card", input: input, timeoutMs: 11 * 60 * 1000)
        case "swarm_add": return try await appOp("swarm_add", input: input, timeoutMs: 70_000)
        case "spawn_subagent":
            let requestedSecs = input["timeout_secs"]?.numberValue ?? 0
            let requested = requestedSecs > 0 ? min(Int(requestedSecs * 1000), 60 * 60 * 1000) : 30 * 60 * 1000
            return try await appOp("spawn_subagent", input: input, timeoutMs: max(1, requested))
        case "predict_next_message": return try await appOp("predict_next_message", input: input, timeoutMs: 20_000)
        case "list_pending_approvals": return try await appOp("list_pending_approvals", input: input, timeoutMs: 10_000)
        case "list_pending_ui_requests": return try await appOp("list_pending_ui_requests", input: input, timeoutMs: 10_000)
        case "home_digest": return try await appOp("home_digest", input: input, timeoutMs: 40_000)
        case "home_digest_watch": return try await appOp("home_digest_watch", input: input, timeoutMs: 45_000)
        case "home_digest_unwatch": return try await appOp("home_digest_unwatch", input: input, timeoutMs: 5_000)
        case "harness_benchmark_run": return try await appOp("harness_benchmark_run", input: input, timeoutMs: 30 * 60 * 1000)
        case "harness_evolve_readonly": return try await appOp("harness_evolve_readonly", input: input, timeoutMs: 11 * 60 * 1000)
        case "harness_official_run": return try await appOp("harness_official_run", input: input, timeoutMs: 3 * 60 * 60 * 1000)
        case "cloud_set_auth": return try await appOp("cloud_set_auth", input: input, timeoutMs: 180_000)
        case "cloud_sync_now": return try await appOp("cloud_sync_now", input: input, timeoutMs: 180_000)

        default:
            throw DaemonError.unsupported("Swift shell P0: invoke channel '\(channel)' not ported yet")
        }
    }

    private func createConversation(_ input: [String: JSONValue]) async throws -> JSONValue {
        let isCodeMode = input["mode"]?.stringValue == "code"
        let requestedCwd = input["cwd"]?.stringValue?.trimmingCharacters(in: .whitespaces)
        let cwd: String
        if isCodeMode {
            guard let requestedCwd, !requestedCwd.isEmpty else { throw DaemonError.invalidRequest("项目会话必须指定明确的项目目录") }
            cwd = requestedCwd
        } else {
            guard let defaultCwd = try await appOp("default_chat_workspace").stringValue, !defaultCwd.trimmingCharacters(in: .whitespaces).isEmpty else {
                throw DaemonError.invalidRequest("无法初始化默认对话工作目录")
            }
            cwd = defaultCwd
        }
        var fields: [String: JSONValue] = [
            "cwd": .string(cwd),
            "mode": .string(isCodeMode ? "code" : "chat"),
        ]
        if let label = input["label"]?.stringValue { fields["name"] = .string(label) }
        if let inMemory = input["inMemory"]?.boolValue { fields["inMemory"] = .bool(inMemory) }
        if input["ephemeral"]?.boolValue == true { fields["ephemeral"] = .bool(true) }
        let created = try await DaemonClient.shared.request("create_session", fields: fields)
        guard let id = created["sessionId"]?.stringValue, !id.isEmpty else { throw DaemonError.serverError("Node daemon created a session without an ID") }

        let session: [String: JSONValue]
        if let returned = created["session"]?.objectValue { session = returned } else if input["ephemeral"]?.boolValue == true || input["pet"]?.boolValue == true { session = [:] } else {
            let listed = try await DaemonClient.shared.request("list_sessions")
            let sessions = listed["sessions"]?.arrayValue ?? []
            guard let match = sessions.first(where: { $0["sessionId"]?.stringValue == id })?.objectValue else { throw DaemonError.serverError("Node daemon did not return the created session") }
            session = match
        }
        return .object([
            "id": .string(id), "sessionId": .string(id), "status": .string("stopped"),
            "mode": .string(isCodeMode ? "code" : "work"),
            "cwd": session["cwd"] ?? .string(cwd),
            "label": session["name"] ?? .null,
            "createdAt": session["createdAt"] ?? .null, "lastSeenAt": session["updatedAt"] ?? .null,
        ])
    }
}

import UserNotifications
