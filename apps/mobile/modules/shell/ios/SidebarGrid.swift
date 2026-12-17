import Foundation

struct SidebarShortcut: Decodable, Equatable {
  let id: String
  let kind: String
  let title: String
  let symbol: String?
}

enum SidebarGrid {
  enum Layout {
    static let minRowHeight: CGFloat = 48
    static let columnMinWidth: CGFloat = 72
    static let columnCaptionFactor: CGFloat = 6
    static let maxColumns = 3
    static let inset: CGFloat = 8
    static let gap: CGFloat = 2
  }

  static func columns(width: CGFloat, captionSize: CGFloat, fullWidth: Bool = false) -> Int {
    if fullWidth { return 1 }
    let minimum = max(Layout.columnMinWidth, captionSize * Layout.columnCaptionFactor)
    return max(1, min(Layout.maxColumns, Int((width - 2 * Layout.inset + Layout.gap) / (minimum + Layout.gap))))
  }

  static func moveEvent(source: String, target: String) -> [String: String] {
    // React Native reserves "target" for the dispatching view's tag.
    ["id": source, "action": "move", "targetId": target]
  }

  /// Keep the original destination and tool rows until the user interleaves
  /// them. Never sort the saved order back into groups after a drop.
  static func lines(_ items: [SidebarShortcut], columns: Int) -> [[SidebarShortcut?]] {
    let split = items.prefix { $0.kind == "destination" }.count
    let groups = items.dropFirst(split).allSatisfy { $0.kind == "tool" }
      ? [items.prefix(split), items.dropFirst(split)] : [items[...]]
    return groups.filter { !$0.isEmpty }.flatMap { group -> [[SidebarShortcut?]] in
      let count = min(columns, group.count)
      return stride(from: group.startIndex, to: group.endIndex, by: count).map { start in
        (start..<(start + count)).map { $0 < group.endIndex ? group[$0] : nil }
      }
    }
  }
}
