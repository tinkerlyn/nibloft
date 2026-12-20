import CryptoKit
import Foundation

/// Scene activities disappear with their window. Keep opaque space IDs, sidebar appearance choices, the
/// recently used icons and the last list of the server's custom icons here, keyed by the same server, instance and user tuple as the account replica.
/// They go when the account leaves the device.
struct SidebarPreferences {
  private static let prefix = "nibloft.collapsedSpaces."
  private static let hiddenBrand = "nibloft.sidebarBrandHidden."
  private static let fullWidth = "nibloft.sidebarShortcutsFullWidth."
  private static let recentIcons = "nibloft.recentIcons."
  private static let customIcons = "nibloft.customIcons."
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

  func usesFullWidth(_ account: String) -> Bool {
    defaults.bool(forKey: key(account, prefix: Self.fullWidth))
  }

  func setFullWidth(_ fullWidth: Bool, account: String) {
    let key = key(account, prefix: Self.fullWidth)
    if fullWidth { defaults.set(true, forKey: key) }
    else { defaults.removeObject(forKey: key) }
  }

  func recentIcons(_ account: String) -> [String] {
    defaults.stringArray(forKey: key(account, prefix: Self.recentIcons)) ?? []
  }

  func setRecentIcons(_ icons: [String], account: String) {
    let key = key(account, prefix: Self.recentIcons)
    if icons.isEmpty { defaults.removeObject(forKey: key) }
    else { defaults.set(icons, forKey: key) }
  }

  /// JSON of the server's custom icon list, as the app last read it.
  func customIcons(_ account: String) -> String? {
    defaults.string(forKey: key(account, prefix: Self.customIcons))
  }

  func setCustomIcons(_ json: String?, account: String) {
    let key = key(account, prefix: Self.customIcons)
    if let json { defaults.set(json, forKey: key) }
    else { defaults.removeObject(forKey: key) }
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
    let prefixes = [Self.prefix, Self.hiddenBrand, Self.fullWidth, Self.recentIcons, Self.customIcons]
    let keep = Set(accounts.flatMap { account in prefixes.map { key(account, prefix: $0) } })
    Self.lock.withLock {
      for key in defaults.dictionaryRepresentation().keys where !keep.contains(key) && prefixes.contains(where: key.hasPrefix) {
        defaults.removeObject(forKey: key)
      }
    }
  }
}
