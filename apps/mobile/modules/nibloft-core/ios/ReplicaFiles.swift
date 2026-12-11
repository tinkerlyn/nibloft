import CryptoKit
import Foundation
import SQLite3

final class ReplicaLeases: @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var owners: [String: UUID] = [:]
  private let id = UUID()
  private var valid = true
  private var operations = 0

  func acquire(_ path: String) throws {
    try Self.lock.withLock {
      guard valid, Self.owners[path] == nil else {
        throw NSError(domain: "NibloftReplica", code: 1, userInfo: [
          NSLocalizedDescriptionKey: "REPLICA_INACCESSIBLE: the replica is already open or the runtime has been invalidated."
        ])
      }
      Self.owners[path] = id
    }
  }

  func release(_ path: String) {
    Self.lock.withLock {
      if Self.owners[path] == id && (valid || operations == 0) { Self.owners.removeValue(forKey: path) }
    }
  }

  func perform<T>(_ operation: () throws -> T) throws -> T {
    try Self.lock.withLock {
      guard valid else {
        throw NSError(domain: "NibloftReplica", code: 1, userInfo: [
          NSLocalizedDescriptionKey: "REPLICA_INACCESSIBLE: this replica runtime has been invalidated."
        ])
      }
      operations += 1
    }
    defer {
      Self.lock.withLock {
        operations -= 1
        releaseInvalidatedLeases()
      }
    }
    return try ReplicaFiles.checked(operation)
  }

  func invalidate() {
    Self.lock.withLock {
      valid = false
      releaseInvalidatedLeases()
    }
  }

  // A queued file call from an invalidated runtime fails before touching disk.
  // Already-running calls finish before a replacement runtime can acquire the lease.
  private func releaseInvalidatedLeases() {
    if !valid && operations == 0 { Self.owners = Self.owners.filter { $0.value != id } }
  }

  deinit { invalidate() }
}

enum ReplicaFiles {
  private static let protection = FileProtectionType.completeUntilFirstUserAuthentication

  static func root() throws -> String {
    try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
      appropriateFor: nil, create: true).appendingPathComponent("Replica-v1", isDirectory: true).path
  }

  static func list(_ path: String) throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: path)
  }

  static func fingerprint(_ path: String) throws -> [String: Any] {
    var info = stat()
    if lstat(path, &info) != 0 { throw posix() }
    guard (info.st_mode & S_IFMT) == S_IFREG else { throw failure("Expected a regular replica original") }
    return [
      "size": Int(info.st_size),
      "modified": "\(info.st_mtimespec.tv_sec):\(info.st_mtimespec.tv_nsec)",
      "changed": "\(info.st_ctimespec.tv_sec):\(info.st_ctimespec.tv_nsec)",
      "inode": "\(info.st_dev):\(info.st_ino)",
    ]
  }

  static func size(_ path: String) throws -> Int {
    var info = stat()
    if stat(path, &info) != 0 { throw posix() }
    return Int(info.st_size)
  }

  static func append(_ path: String, _ data: Data) throws {
    let handle = try FileHandle(forWritingTo: URL(fileURLWithPath: path))
    defer { try? handle.close() }
    try handle.seekToEnd()
    try handle.write(contentsOf: data)
  }

  private static func failure(_ message: String) -> NSError {
    NSError(domain: "NibloftReplica", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }

  static func checked<T>(_ operation: () throws -> T) throws -> T {
    do {
      return try operation()
    } catch {
      var cause: NSError? = error as NSError
      while let current = cause {
        if (current.domain == NSPOSIXErrorDomain && current.code == Int(ENOSPC)) ||
            (current.domain == NSCocoaErrorDomain && current.code == NSFileWriteOutOfSpaceError) {
          throw failure("REPLICA_FULL: no space is available for a replica file.")
        }
        if (current.domain == NSPOSIXErrorDomain && [Int(EACCES), Int(EPERM)].contains(current.code)) ||
            (current.domain == NSCocoaErrorDomain && [NSFileReadNoPermissionError, NSFileWriteNoPermissionError].contains(current.code)) {
          throw failure("REPLICA_INACCESSIBLE: replica file access was denied.")
        }
        cause = current.userInfo[NSUnderlyingErrorKey] as? NSError
      }
      throw error
    }
  }

  private static func posix() -> NSError {
    NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
  }

  static func exists(_ path: String) throws -> Bool {
    var info = stat()
    if lstat(path, &info) == 0 { return true }
    if errno == ENOENT { return false }
    throw posix()
  }

  private static func parent(_ path: String) -> String {
    URL(fileURLWithPath: path).deletingLastPathComponent().path
  }

  static func mkdir(_ path: String, _ excluded: Bool) throws {
    let created = try !exists(path)
    if created {
      do {
        try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: false,
          attributes: [.protectionKey: protection, .posixPermissions: 0o700])
      } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileWriteFileExistsError {
        // Another scene may have initialized the shared root first.
      }
    }
    try protect(path, excluded)
    if created { try sync(parent(path)) }
  }

  static func protect(_ path: String, _ excluded: Bool) throws {
    let manager = FileManager.default
    let keys: Set<URLResourceKey> = [.isExcludedFromBackupKey, .fileProtectionKey, .isDirectoryKey]
    var url = URL(fileURLWithPath: path)
    let before = try url.resourceValues(forKeys: keys)
    if before.fileProtection != .completeUntilFirstUserAuthentication {
      try manager.setAttributes([.protectionKey: protection], ofItemAtPath: path)
    }
    if before.isExcludedFromBackup != excluded {
      var values = URLResourceValues()
      values.isExcludedFromBackup = excluded
      try url.setResourceValues(values)
    }
    let after = try URL(fileURLWithPath: path).resourceValues(forKeys: keys)
    let attributes = try manager.attributesOfItem(atPath: path)
    let reported = (attributes[.protectionKey] as? FileProtectionType)?.rawValue
      ?? attributes[.protectionKey] as? String
      ?? after.fileProtection?.rawValue
    var protectionMatches = reported == protection.rawValue || after.fileProtection == .completeUntilFirstUserAuthentication
    #if targetEnvironment(simulator)
    // CoreSimulator does not expose a directory protection class through Foundation.
    // Regular files must still report the requested class.
    protectionMatches = protectionMatches || (reported == nil && after.isDirectory == true)
    #else
    if !protectionMatches && after.isDirectory == true {
      let fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
      guard fd >= 0 else { throw posix() }
      defer { close(fd) }
      // The APFS file-system reference assigns numeric class 3 to Class C.
      protectionMatches = fcntl(fd, F_GETPROTECTIONCLASS) == 3
    }
    #endif
    guard protectionMatches, after.isExcludedFromBackup == excluded else {
      throw failure("REPLICA_INACCESSIBLE: unexpected replica attributes (directory: \(after.isDirectory ?? false), class: \(reported ?? "unavailable"), backup excluded: \(String(describing: after.isExcludedFromBackup))).")
    }
  }

  static func create(_ path: String, _ excluded: Bool) throws {
    try writeData(path, Data(), excluded)
  }

  static func writeText(_ path: String, _ value: String, _ excluded: Bool) throws {
    try writeData(path, Data(value.utf8), excluded)
  }

  static func readText(_ path: String) throws -> String {
    try String(contentsOf: URL(fileURLWithPath: path), encoding: .utf8)
  }

  static func draftFingerprint(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func cellDraftPath(_ directory: String, _ key: String) -> String {
    directory + "/cell-draft-" + draftFingerprint(key)
  }

  static func writeCellDraft(_ path: String, _ value: String?) throws {
    guard let value else { try remove(path); return }
    let staging = path + ".tmp"
    try remove(staging)
    defer { try? remove(staging) }
    try writeText(staging, value, true)
    try replace(staging, path)
  }

  private static func writeData(_ path: String, _ data: Data, _ excluded: Bool) throws {
    try data.write(to: URL(fileURLWithPath: path), options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
    try protect(path, excluded)
    try sync(path)
    try sync(parent(path))
  }

  static func copy(_ source: String, _ destination: String, _ excluded: Bool) throws {
    if clonefile(source, destination, UInt32(CLONE_NOOWNERCOPY)) != 0 {
      guard errno == ENOTSUP || errno == EXDEV else { throw posix() }
      try FileManager.default.copyItem(atPath: source, toPath: destination)
    }
    try protect(destination, excluded)
    try sync(destination)
    try sync(parent(destination))
  }

  static func remove(_ path: String) throws {
    guard try exists(path) else { return }
    try FileManager.default.removeItem(atPath: path)
    try sync(parent(path))
  }

  static func replace(_ from: String, _ to: String) throws {
    // Atomically replace one protected marker on the same volume.
    if rename(from, to) != 0 { throw posix() }
    try sync(parent(to))
    try sync(parent(from))
  }

  static func move(_ from: String, _ to: String) throws {
    // Fail on collisions and never fall back to copying across volumes.
    if renamex_np(from, to, UInt32(RENAME_EXCL)) != 0 { throw posix() }
    // Persist the destination before confirming the source unlink.
    try sync(parent(to))
    try sync(parent(from))
  }

  static func sync(_ path: String) throws {
    let fd = open(path, O_RDONLY | O_NOFOLLOW)
    guard fd >= 0 else { throw posix() }
    defer { close(fd) }
    var info = stat()
    if fstat(fd, &info) != 0 { throw posix() }
    if info.st_mode & S_IFMT == S_IFREG {
      if fcntl(fd, F_FULLFSYNC) == 0 { return }
      if errno != EINVAL && errno != ENOTSUP { throw posix() }
    }
    if fsync(fd) != 0 { throw posix() }
  }

  static func digest(_ path: String) throws -> [String: Any] {
    let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
    defer { try? handle.close() }
    var hash = SHA256()
    var size = 0
    while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty {
      hash.update(data: chunk)
      size += chunk.count
    }
    return ["hash": hash.finalize().map { String(format: "%02x", $0) }.joined(), "size": size]
  }

  // Caller must hold the namespace lease before opening any Expo SQLite connection.
  static func version(_ directory: String) throws -> Int {
    let name = "replica.sqlite"
    let source = directory + "/" + name
    let wal = source + "-wal"
    let key = URL(fileURLWithPath: directory).lastPathComponent
    let scratch = parent(parent(directory)) + "/probes/" + key
    let probe: String
    let hasWal = try exists(wal)
    if hasWal {
      // SQLite read-only WAL opens can create/update SHM. On APFS, clone the
      // main file and WAL copy-on-write and let SQLite recover only the copy.
      try remove(scratch)
      try mkdir(scratch, true)
      probe = scratch + "/" + name
    } else {
      // With no WAL, an immutable read avoids locks and rollback journal replay.
      // R01 uses WAL permanently after the initial empty file is switched.
      probe = source
      try remove(scratch)
    }
    defer { if hasWal { try? remove(scratch) } }
    if hasWal {
      for (from, to) in [(source, probe), (wal, probe + "-wal")] {
        if clonefile(from, to, UInt32(CLONE_NOOWNERCOPY)) != 0 { throw posix() }
        try protect(to, true)
      }
    }

    var uri = URLComponents(url: URL(fileURLWithPath: probe), resolvingAgainstBaseURL: false)!
    uri.queryItems = [URLQueryItem(name: hasWal ? "mode" : "immutable", value: hasWal ? "ro" : "1")]
    var db: OpaquePointer?
    let opened = sqlite3_open_v2(uri.string!, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil)
    defer { sqlite3_close(db) }
    func check(_ code: Int32, _ expected: Int32) throws {
      guard code != expected else { return }
      let message = sqlite3_errmsg(db).map { String(cString: $0) } ?? "SQLite error"
      if code == SQLITE_CANTOPEN || code == SQLITE_PERM {
        throw failure("REPLICA_INACCESSIBLE: unable to inspect the replica schema.")
      }
      if code == SQLITE_CORRUPT || code == SQLITE_NOTADB {
        throw failure("SQLITE_CORRUPT: the replica schema could not be read.")
      }
      if code == SQLITE_FULL { throw failure("REPLICA_FULL: unable to inspect the replica schema.") }
      throw failure(message)
    }
    try check(opened, SQLITE_OK)
    var statement: OpaquePointer?
    try check(sqlite3_prepare_v2(db, "PRAGMA user_version", -1, &statement, nil), SQLITE_OK)
    defer { sqlite3_finalize(statement) }
    try check(sqlite3_step(statement), SQLITE_ROW)
    return Int(sqlite3_column_int(statement, 0))
  }
}
