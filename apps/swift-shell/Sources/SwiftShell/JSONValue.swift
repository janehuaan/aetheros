import Foundation

/// Minimal JSON value type. Keeps the bridge tolerant: any JSON the webview sends
/// or the daemon emits can round-trip without per-field Codable models.
enum JSONValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    // MARK: Parsing

    static func parse(_ text: String) -> JSONValue? {
        guard let data = text.data(using: .utf8) else { return nil }
        return parse(data)
    }

    static func parse(_ data: Data) -> JSONValue? {
        guard let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return nil }
        return convert(obj)
    }

    static func convert(_ value: Any) -> JSONValue {
        if value is NSNull { return .null }
        if let n = value as? NSNumber {
            // On Darwin, `NSNumber as Bool` succeeds for any nonzero value; check the CF type.
            if CFGetTypeID(n as CFTypeRef) == CFBooleanGetTypeID() { return .bool(n.boolValue) }
            return .number(n.doubleValue)
        }
        if let s = value as? String { return .string(s) }
        if let a = value as? [Any] { return .array(a.map(convert)) }
        if let d = value as? [String: Any] { return .object(d.mapValues(convert)) }
        if let b = value as? Bool { return .bool(b) }
        return .null
    }

    // MARK: Serialization

    func serialized() -> String {
        let foundation = toFoundation()
        guard let data = try? JSONSerialization.data(withJSONObject: foundation, options: [.fragmentsAllowed]) else { return "null" }
        return String(data: data, encoding: .utf8) ?? "null"
    }

    func toFoundation() -> Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n): return n
        case .string(let s): return s
        case .array(let a): return a.map { $0.toFoundation() }
        case .object(let d): return d.mapValues { $0.toFoundation() }
        }
    }

    func encoded() -> Data { serialized().data(using: .utf8) ?? Data() }

    // MARK: Accessors

    var objectValue: [String: JSONValue]? { if case .object(let d) = self { return d }; return nil }
    var arrayValue: [JSONValue]? { if case .array(let a) = self { return a }; return nil }
    var stringValue: String? { if case .string(let s) = self { return s }; return nil }
    var boolValue: Bool? { if case .bool(let b) = self { return b }; return nil }
    var numberValue: Double? { if case .number(let n) = self { return n }; return nil }
    var isNull: Bool { if case .null = self { return true }; return false }

    subscript(key: String) -> JSONValue? { objectValue?[key] }

    static func from(_ value: String?) -> JSONValue { value.map(JSONValue.string) ?? .null }
    static func from(_ value: Bool) -> JSONValue { .bool(value) }
}
