import Foundation

struct SidebarShortcut: Decodable, Equatable {
  let id: String
  let kind: String
  let title: String
  let symbol: String?
  /// A plugin item's emoji, drawn when the iPad can draw it.
  var icon: String? = nil
  /// Why an inert plugin item does nothing here.
  var hint: String? = nil
}

enum SidebarGrid {
  enum Layout {
    static let minRowHeight: CGFloat = 48
    static let columnMinWidth: CGFloat = 72
    static let columnCaptionFactor: CGFloat = 6
    static let inset: CGFloat = 8
    static let gap: CGFloat = 2
  }

  static func columns(width: CGFloat, captionSize: CGFloat, fullWidth: Bool = false) -> Int {
    if fullWidth { return 1 }
    let minimum = max(Layout.columnMinWidth, captionSize * Layout.columnCaptionFactor)
    return max(1, Int((width - 2 * Layout.inset + Layout.gap) / (minimum + Layout.gap)))
  }

  static func moveEvent(source: String, target: String) -> [String: String] {
    // React Native reserves "target" for the dispatching view's tag.
    ["id": source, "action": "move", "targetId": target]
  }

  /// Use the fewest rows that fit, with the extra tiles in the first rows.
  static func lines(_ items: [SidebarShortcut], columns: Int) -> [ArraySlice<SidebarShortcut>] {
    guard !items.isEmpty else { return [] }
    let rows = 1 + (items.count - 1) / columns
    let (size, extra) = items.count.quotientAndRemainder(dividingBy: rows)
    return (0..<rows).map { row in
      let start = row * size + min(row, extra)
      let end = (row + 1) * size + min(row + 1, extra)
      return items[start..<end]
    }
  }
}
