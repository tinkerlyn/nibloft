import Foundation

/// Catalog icons are untrusted metadata. An uploaded icon ID or a URL without
/// local bytes leaves the row's existing page or space symbol in place.
enum SidebarIcon: Equatable {
  case glyph(String)
  case inline(URL)

  private static let referenceCharacters = CharacterSet(charactersIn: ":/\\.")

  init?(_ value: String?) {
    guard let value, !value.isEmpty else { return nil }
    if value.hasPrefix("data:"), let url = URL(string: value), Self.isInlineImage(url) {
      self = .inline(url)
    } else {
      guard value.rangeOfCharacter(from: Self.referenceCharacters) == nil else { return nil }
      self = .glyph(String(value.prefix(1)))
    }
  }

  static func isInlineImage(_ url: URL) -> Bool {
    url.scheme == "data" && url.host == nil
  }

  // Only the brand header supplies a file URL, for its bundled instance mark.
  static func isLocalImage(_ url: URL) -> Bool {
    isInlineImage(url) || (url.isFileURL && (url.host ?? "").isEmpty)
  }
}
