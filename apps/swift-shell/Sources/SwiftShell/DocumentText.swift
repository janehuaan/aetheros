
import Foundation
import PDFKit

enum DocumentText {
    /// Port of Electron `extract_document_text`. `data` is base64 (optionally `;base64,` data-URL).
    static func extract(name: String, data: String) async throws -> String {
        let encoded = data.contains(";base64,") ? String(data[(data.range(of: ";base64,")!.upperBound)...]) : data
        guard let bytes = Data(base64Encoded: encoded), !bytes.isEmpty, bytes.count <= 10 * 1024 * 1024 else {
            throw DaemonError.invalidRequest("Document must be between 1 byte and 10 MB")
        }
        let ext = (name.lowercased().split(separator: ".").last.map(String.init)) ?? ""
        switch ext {
        case "docx": return try docx(bytes)
        case "html", "htm": return html(String(decoding: bytes, as: UTF8.self))
        case "rtf": return rtf(String(decoding: bytes, as: UTF8.self))
        case "pdf": return pdf(bytes)
        default:
            let text = String(decoding: bytes, as: UTF8.self)
            if text.contains("\0") { throw DaemonError.invalidRequest("Unsupported document format: .\(ext)") }
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    static func pdf(_ bytes: Data) -> String {
        if let doc = PDFDocument(data: bytes), let s = doc.string, !s.isEmpty { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
        return ""   // PDFKit can't read; caller can retry with `pdftotext`
    }

    static func html(_ s: String) -> String {
        var t = s
        t = t.replacingOccurrences(of: #"<script\b[^>]*>[\s\S]*?</script>"#, with: " ", options: .regularExpression)
        t = t.replacingOccurrences(of: #"<style\b[^>]*>[\s\S]*?</style>"#, with: " ", options: .regularExpression)
        t = t.replacingOccurrences(of: #"<[^>]+>"#, with: " ", options: .regularExpression)
        t = t.replacingOccurrences(of: "&nbsp;", with: " ")
        t = t.replacingOccurrences(of: "&amp;", with: "&")
        t = t.replacingOccurrences(of: "&lt;", with: "<")
        t = t.replacingOccurrences(of: "&gt;", with: ">")
        t = t.replacingOccurrences(of: "&quot;", with: "\"")
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func rtf(_ s: String) -> String {
        var t = s
        t = t.replacingOccurrences(of: #"\\'[0-9a-f]{2}"#, with: " ", options: [.regularExpression, .caseInsensitive])
        t = t.replacingOccurrences(of: #"\\[a-z]+-?\d* ?"#, with: " ", options: [.regularExpression, .caseInsensitive])
        t = t.replacingOccurrences(of: "[{}]", with: " ", options: .regularExpression)
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func docx(_ bytes: Data) throws -> String {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".docx").path
        defer { try? FileManager.default.removeItem(atPath: tmp) }
        try bytes.write(to: URL(fileURLWithPath: tmp))
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        proc.arguments = ["-p", tmp, "word/document.xml"]
        let pipe = Pipe(); proc.standardOutput = pipe; proc.standardError = Pipe()
        try proc.run(); proc.waitUntilExit()
        let xml = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        guard proc.terminationStatus == 0, !xml.isEmpty else { throw DaemonError.invalidRequest("invalid docx") }
        var t = xml
        // `w:p` and `w:br` are paragraphs/breaks; `w:tab` is a tab.
        t = t.replacingOccurrences(of: #"<w:p[ >]"#, with: "\n<w:p ", options: .regularExpression)
        t = t.replacingOccurrences(of: #"</w:p>"#, with: "</w:p>\n", options: .regularExpression)
        t = t.replacingOccurrences(of: #"<w:tab[^>]*/>"#, with: "\t", options: .regularExpression)
        t = t.replacingOccurrences(of: #"<w:br[^>]*/>"#, with: "\n", options: .regularExpression)
        t = t.replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: "&amp;", with: "&").replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">").replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&apos;", with: "'")
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
