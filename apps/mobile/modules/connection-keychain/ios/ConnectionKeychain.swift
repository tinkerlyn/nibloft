import Darwin
import Foundation
import Security

final class ConnectionKeychain {
  private let files = FileManager.default
  private let storageOptions: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]

  private let namespace: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "dev.nibloft.ipad") + ".connection.v1",
    kSecAttrSynchronizable as String: false,
  ]

  func loadCatalog() throws -> String? {
    let url = try prepare().appendingPathComponent("catalog.json")
    guard files.fileExists(atPath: url.path) else { return nil }
    return try String(contentsOf: url, encoding: .utf8)
  }

  func saveCatalog(_ catalog: String) throws {
    let url = try prepare().appendingPathComponent("catalog.json")
    let data = Data(catalog.utf8)
    try data.write(to: url, options: storageOptions)
    try? data.write(to: url.deletingLastPathComponent().appendingPathComponent("catalog.backup.json"), options: storageOptions)
  }

  func loadCatalogBackup() throws -> String? {
    let url = try prepare().appendingPathComponent("catalog.backup.json")
    guard files.fileExists(atPath: url.path) else { return nil }
    return try String(contentsOf: url, encoding: .utf8)
  }

  func restoreCatalog(_ value: String) throws {
    let directory = try prepare()
    let current = directory.appendingPathComponent("catalog.json")
    let damaged = directory.appendingPathComponent("catalog.damaged.json")
    if files.fileExists(atPath: current.path) {
      try Data(contentsOf: current).write(to: damaged, options: storageOptions)
    }
    try saveCatalog(value)
  }

  func read(_ account: String) throws -> String? {
    _ = try prepare()
    var query = item(account)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    try check(status)
    guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
      throw StorageError.invalidItem
    }
    return value
  }

  func write(_ account: String, _ value: String) throws {
    _ = try prepare()
    var query = item(account)
    let data = Data(value.utf8)
    let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if status == errSecItemNotFound {
      query[kSecValueData as String] = data
      query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      try check(SecItemAdd(query as CFDictionary, nil))
    } else {
      try check(status)
    }
  }

  func remove(_ account: String) throws {
    _ = try prepare()
    try delete(item(account))
  }

  private func prepare() throws -> URL {
    var directory = try files.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("NibloftConnection", isDirectory: true)
    let marker = directory.appendingPathComponent("installation")
    if !files.fileExists(atPath: marker.path) {
      try files.createDirectory(at: directory, withIntermediateDirectories: true)
      // A restored sandbox must never cause a new installation to adopt this install's Keychain items.
      var attributes = URLResourceValues()
      attributes.isExcludedFromBackup = true
      try directory.setResourceValues(attributes)
      try delete(namespace)
      try Data([1]).write(to: marker, options: storageOptions)
    }
    return directory
  }

  private func item(_ account: String) -> [String: Any] {
    var query = namespace
    query[kSecAttrAccount as String] = account
    return query
  }

  private func delete(_ query: [String: Any]) throws {
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecItemNotFound { try check(status) }
  }

  private func check(_ status: OSStatus) throws {
    guard status == errSecSuccess else { throw StorageError.keychainUnavailable }
  }

  private enum StorageError: Error { case keychainUnavailable, invalidItem }
}

struct ConnectionClock {
  // Continuous time includes device sleep and survives relaunches within the same boot.
  static func read() -> [String: Any] {
    let elapsed = Double(mach_continuous_time()) * millisecondRatio
    return ["elapsedMs": elapsed, "wallMs": Date().timeIntervalSince1970 * 1000, "bootId": (bootId as Any?) ?? NSNull()]
  }

  private static let millisecondRatio: Double = {
    var timebase = mach_timebase_info_data_t()
    mach_timebase_info(&timebase)
    return Double(timebase.numer) / Double(timebase.denom) / 1_000_000
  }()

  private static let bootId: String? = {
    var length = 0
    guard sysctlbyname("kern.bootsessionuuid", nil, &length, nil, 0) == 0, length > 1, length < 128 else { return nil }
    var buffer = [UInt8](repeating: 0, count: length)
    let status = buffer.withUnsafeMutableBytes { sysctlbyname("kern.bootsessionuuid", $0.baseAddress, &length, nil, 0) }
    guard status == 0 else { return nil }
    return String(decoding: buffer.prefix { $0 != 0 }, as: UTF8.self)
  }()
}
