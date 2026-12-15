import CryptoKit
import Foundation

/// Scene activities disappear with their window. Keep only opaque space IDs here,
/// keyed by the same server, instance and user tuple as the account replica.
struct SidebarPreferences {
  private static let prefix = "nibloft.collapsedSpaces."
  private static let lock = NSLock()
  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) { self.defaults = defaults }

  private func key(_ account: String) -> String {
    Self.prefix + Data(SHA256.hash(data: Data(account.utf8))).base64EncodedString()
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
    let keep = Set(accounts.map(key))
    Self.lock.withLock {
      for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(Self.prefix) && !keep.contains(key) {
        defaults.removeObject(forKey: key)
      }
    }
  }
}
