import CryptoKit
import Foundation

/// Scene activities disappear with their window. Keep opaque space IDs and the branding choice here,
/// keyed by the same server, instance and user tuple as the account replica.
struct SidebarPreferences {
  private static let prefix = "nibloft.collapsedSpaces."
  private static let hiddenBrand = "nibloft.sidebarBrandHidden."
  private static let lock = NSLock()
  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) { self.defaults = defaults }

  private func key(_ account: String, prefix: String = Self.prefix) -> String {
    prefix + Data(SHA256.hash(data: Data(account.utf8))).base64EncodedString()
  }

  func showsBrand(_ account: String) -> Bool {
    !defaults.bool(forKey: key(account, prefix: Self.hiddenBrand))
  }

  func setShowsBrand(_ show: Bool, account: String) {
    let key = key(account, prefix: Self.hiddenBrand)
    if show { defaults.removeObject(forKey: key) }
    else { defaults.set(true, forKey: key) }
  }

  func collapsed(_ account: String) -> [String] {
    defaults.stringArray(forKey: key(account)) ?? []
  }

  func setCollapsed(_ collapsed: Bool, space: String, account: String) {
    // Change just this space so another window's choices survive.
    Self.lock.withLock {
      let key = key(account)
      var ids = Set(defaults.stringArray(forKey: key) ?? [])
      if collapsed { ids.insert(space) } else { ids.remove(space) }
      if ids.isEmpty { defaults.removeObject(forKey: key) }
      else { defaults.set(Array(ids), forKey: key) }
    }
  }

  func retain(_ accounts: [String]) {
    let prefixes = [Self.prefix, Self.hiddenBrand]
    let keep = Set(accounts.flatMap { account in prefixes.map { key(account, prefix: $0) } })
    Self.lock.withLock {
      for key in defaults.dictionaryRepresentation().keys where !keep.contains(key) && prefixes.contains(where: key.hasPrefix) {
        defaults.removeObject(forKey: key)
      }
    }
  }
}
