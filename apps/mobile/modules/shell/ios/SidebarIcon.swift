import Foundation

/// Catalog icons are untrusted metadata. An uploaded icon ID or a URL without
/// local bytes leaves the row's existing page or space symbol in place. The app
/// swaps a custom icon for its cached copy: a verified original in a replica.
enum SidebarIcon: Equatable {
  case glyph(String)
  case inline(URL)

  private static let referenceCharacters = CharacterSet(charactersIn: ":/\\.")

  init?(_ value: String?) {
    guard let value, !value.isEmpty else { return nil }
    if value.hasPrefix("data:"), let url = URL(string: value), Self.isInlineImage(url) {
      self = .inline(url)
    } else if value.hasPrefix("file:"), let url = URL(string: value), Self.isCachedIcon(url) {
      self = .inline(url)
    } else {
      guard value.rangeOfCharacter(from: Self.referenceCharacters) == nil else { return nil }
      self = .glyph(String(value.prefix(1)))
    }
  }

  static func isInlineImage(_ url: URL) -> Bool {
    url.scheme == "data" && url.host == nil
  }

  /// A replica original (`Replica-v1/<account>/originals/<sha256>`), the only files a row or title icon may read.
  static func isCachedIcon(_ url: URL) -> Bool {
    guard url.isFileURL, (url.host ?? "").isEmpty,
          let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return false }
    let root = support.appendingPathComponent("Replica-v1", isDirectory: true).standardizedFileURL.path + "/"
    let file = url.standardizedFileURL
    return file.path.hasPrefix(root) && file.deletingLastPathComponent().lastPathComponent == "originals" &&
      file.lastPathComponent.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
  }

  // The brand header supplies a file URL for its bundled instance mark; rows, cached custom icons.
  static func isLocalImage(_ url: URL) -> Bool {
    isInlineImage(url) || (url.isFileURL && (url.host ?? "").isEmpty)
  }
}
