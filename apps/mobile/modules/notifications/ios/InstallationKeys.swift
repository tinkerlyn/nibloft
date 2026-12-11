import CryptoKit
import Foundation
import Security

extension Data {
  var pushBase64URL: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  init(pushBase64URL value: String) throws {
    let encoded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let padded = encoded.padding(toLength: (encoded.count + 3) / 4 * 4, withPad: "=", startingAt: 0)
    guard let data = Data(base64Encoded: padded), data.pushBase64URL == value else { throw PushKeyError.invalid }
    self = data
  }
}

enum PushKeyError: Error { case storage, invalid, missing }

struct InstallationKeys {
  private func query(_ slot: String) throws -> [String: Any] {
    guard slot.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { throw PushKeyError.invalid }
    return [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "dev.nibloft.ipad") + ".push.v1",
      kSecAttrAccount as String: slot,
      kSecAttrSynchronizable as String: false,
    ]
  }

  func load(_ slot: String) throws -> Curve25519.Signing.PrivateKey? {
    var request = try query(slot)
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let bytes = result as? Data else { throw PushKeyError.storage }
    return try Curve25519.Signing.PrivateKey(rawRepresentation: bytes)
  }

  func ensure(_ slot: String) throws -> String {
    if let key = try load(slot) { return key.publicKey.rawRepresentation.pushBase64URL }
    let key = Curve25519.Signing.PrivateKey()
    var item = try query(slot)
    item[kSecValueData as String] = key.rawRepresentation
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(item as CFDictionary, nil)
    if status == errSecDuplicateItem, let existing = try load(slot) { return existing.publicKey.rawRepresentation.pushBase64URL }
    guard status == errSecSuccess else { throw PushKeyError.storage }
    return key.publicKey.rawRepresentation.pushBase64URL
  }

  func remove(_ slot: String) throws {
    let status = SecItemDelete(try query(slot) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw PushKeyError.storage }
  }

  func sign(_ slot: String, _ bytes: String) throws -> String {
    guard let key = try load(slot) else { throw PushKeyError.missing }
    return try key.signature(for: Data(pushBase64URL: bytes)).pushBase64URL
  }

  func hmac(_ secret: String, _ bytes: String) throws -> String {
    let key = try SymmetricKey(data: Data(pushBase64URL: secret))
    return try Data(HMAC<SHA256>.authenticationCode(for: Data(pushBase64URL: bytes), using: key)).pushBase64URL
  }
}
