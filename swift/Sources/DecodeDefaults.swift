import Foundation

// Tolerant decoding for AppleScript/JXA-sourced payloads. Music reports
// `missing value` for properties a track simply doesn't have (dead or
// cloud-ghost items commonly lack duration, numbering, even a title), and
// that lands as JSON null in the snapshot/delta files. A strict [Double] or
// Double field then fails the WHOLE decode over one degenerate track —
// aborting the library build with an error the user can't self-diagnose
// (seen in the wild: DecodingError.valueNotFound at tracks.durations[428]).
// These wrappers declare, at the field, that null collapses to a neutral
// default instead of poisoning the payload. Fields where nil is meaningful
// downstream (e.g. duration — the songs.duration column is nullable) should
// stay plain optionals rather than use these.

protocol NullCollapsible { static var nullDefault: Self { get } }
extension Int: NullCollapsible { static var nullDefault: Int { 0 } }
extension Double: NullCollapsible { static var nullDefault: Double { 0 } }
extension Bool: NullCollapsible { static var nullDefault: Bool { false } }
extension String: NullCollapsible { static var nullDefault: String { "" } }

/// Scalar field: JSON null decodes as the type's neutral default.
@propertyWrapper
struct NullDefaulted<T: Codable & NullCollapsible>: Codable {
    var wrappedValue: T
    init(wrappedValue: T) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        wrappedValue = (try? c.decode(T.self)) ?? T.nullDefault
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

/// Bulk parallel array (JXA whole-library property reads): null elements
/// decode as the type's neutral default, so one ghost track can't fail
/// the array.
@propertyWrapper
struct NullPatchedArray<Element: Codable & NullCollapsible>: Codable {
    var wrappedValue: [Element]
    init(wrappedValue: [Element]) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode([Element?].self)
        wrappedValue = raw.map { $0 ?? Element.nullDefault }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}