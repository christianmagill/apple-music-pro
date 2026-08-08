import Foundation
import SQLite3

func openDatabase(_ path: String) throws -> OpaquePointer {
    var db: OpaquePointer?
    let rc = sqlite3_open(path, &db)
    guard rc == SQLITE_OK, let db = db else {
        let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "Unknown error"
        if let db = db { sqlite3_close(db) }
        throw "Failed to open database: \(msg)"
    }
    return db
}

func exec(_ db: OpaquePointer, _ sql: String) throws {
    var errMsg: UnsafeMutablePointer<CChar>?
    let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
    if rc != SQLITE_OK {
        let msg = errMsg.map { String(cString: $0) } ?? "Unknown error"
        sqlite3_free(errMsg)
        throw "SQL error: \(msg)"
    }
}

func bindText(_ stmt: OpaquePointer, _ index: Int32, _ value: String) {
    sqlite3_bind_text(stmt, index, (value as NSString).utf8String, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
}

func bindInt(_ stmt: OpaquePointer, _ index: Int32, _ value: Int) {
    sqlite3_bind_int(stmt, index, Int32(value))
}

func bindDouble(_ stmt: OpaquePointer, _ index: Int32, _ value: Double) {
    sqlite3_bind_double(stmt, index, value)
}

// MARK: - Single-statement parameterized writes
//
// prepare_v2 → bind → step → finalize for a one-shot statement with bind
// parameters (1-indexed, in array order). Collapses the ~7-line ceremony that
// every one-row write repeats. Use exec() for statements with NO parameters;
// use run() when there are `?` placeholders to bind. Throws on prepare or step
// failure — unlike the old hand-rolled blocks, which silently swallowed both;
// the @raycast write bridges already surface thrown errors as error JSON.
// NOT for statement-reuse loops (bulkInsert) — those bind+reset one compiled
// statement per row for speed and stay hand-rolled.

enum Bind {
    case text(String)
    case int(Int)
    case double(Double)
    case null
}

func run(_ db: OpaquePointer, _ sql: String, _ binds: [Bind] = []) throws {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
        throw "SQL prepare failed: \(String(cString: sqlite3_errmsg(db)))"
    }
    defer { sqlite3_finalize(s) }
    for (i, b) in binds.enumerated() {
        let idx = Int32(i + 1)
        switch b {
        case .text(let v): bindText(s, idx, v)
        case .int(let v): bindInt(s, idx, v)
        case .double(let v): bindDouble(s, idx, v)
        case .null: sqlite3_bind_null(s, idx)
        }
    }
    let rc = sqlite3_step(s)
    guard rc == SQLITE_DONE || rc == SQLITE_ROW else {
        throw "SQL step failed: \(String(cString: sqlite3_errmsg(db)))"
    }
}

// MARK: - Column readers
//
// SQLite returns NULL pointers for NULL columns and for some out-of-range
// indices. These wrappers default empty/zero so callers don't deal with
// the C-API ceremony, plus an explicit nullable variant for columns that
// are semantically optional.

func col(_ stmt: OpaquePointer, _ idx: Int32) -> String {
    guard let cStr = sqlite3_column_text(stmt, idx) else { return "" }
    return String(cString: cStr)
}

func optCol(_ stmt: OpaquePointer, _ idx: Int32) -> String? {
    guard sqlite3_column_type(stmt, idx) != SQLITE_NULL else { return nil }
    guard let cStr = sqlite3_column_text(stmt, idx) else { return nil }
    return String(cString: cStr)
}

func intCol(_ stmt: OpaquePointer, _ idx: Int32) -> Int {
    return Int(sqlite3_column_int(stmt, idx))
}

func doubleCol(_ stmt: OpaquePointer, _ idx: Int32) -> Double {
    return sqlite3_column_double(stmt, idx)
}

// MARK: - Schema introspection
//
// Used by migrations to probe an attached old DB before copying rows: we
// only want to read tables/columns that actually exist there, since older
// snapshots predate the current schema.

func tableExists(_ db: OpaquePointer, name: String, schema: String? = nil) -> Bool {
    let master = schema.map { "\($0).sqlite_master" } ?? "sqlite_master"
    var stmt: OpaquePointer?
    defer { if stmt != nil { sqlite3_finalize(stmt) } }
    guard sqlite3_prepare_v2(db, "SELECT name FROM \(master) WHERE type='table' AND name=?", -1, &stmt, nil) == SQLITE_OK,
          let s = stmt else { return false }
    bindText(s, 1, name)
    return sqlite3_step(s) == SQLITE_ROW
}

func columnExists(_ db: OpaquePointer, table: String, column: String, schema: String? = nil) -> Bool {
    let qualified = schema.map { "\($0).\(table)" } ?? table
    var stmt: OpaquePointer?
    defer { if stmt != nil { sqlite3_finalize(stmt) } }
    guard sqlite3_prepare_v2(db, "PRAGMA table_info(\(qualified))", -1, &stmt, nil) == SQLITE_OK,
          let s = stmt else { return false }
    while sqlite3_step(s) == SQLITE_ROW {
        if col(s, 1) == column { return true }
    }
    return false
}
