import CoreGraphics
import Foundation

// Lists on-screen windows for a process name with their bounds and alpha.
// Usage: swift list-windows.swift <owner-name-substring>
let needle = CommandLine.arguments.count > 1 ? CommandLine.arguments[1].lowercased() : "swiftshell"
let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { exit(1) }
for window in windows {
    let owner = (window[kCGWindowOwnerName as String] as? String) ?? ""
    guard owner.lowercased().contains(needle) else { continue }
    let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let alpha = window[kCGWindowAlpha as String] as? Double ?? -1
    let layer = window[kCGWindowLayer as String] as? Int ?? -1
    let name = (window[kCGWindowName as String] as? String) ?? ""
    let width = bounds["Width"] ?? "?"
    let height = bounds["Height"] ?? "?"
    let x = bounds["X"] ?? "?"
    let y = bounds["Y"] ?? "?"
    print("owner=\(owner) name=\(name) bounds=\(x),\(y) \(width)x\(height) alpha=\(alpha) layer=\(layer)")
}
