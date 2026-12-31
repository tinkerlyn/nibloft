import UIKit

struct PopoverConfiguration: Decodable {
  let kind: String
  let scheme: String?
  let title: String?
  let done: String?
  let date: DateConfiguration?
  let list: ListConfiguration?
  let icons: IconsConfiguration?
  let signs: SignsConfiguration?
  /// `title` anchors the popover to the navigation bar title of the anchor's screen, where the page icon is drawn.
  let anchor: String?
  /// Points at the bottom of the window something else covers (the Pencil palette): the popover then opens above or
  /// below its anchor, wherever more of it shows, and never beside it.
  let avoidBottom: Double?

  var interfaceStyle: UIUserInterfaceStyle {
    scheme == "dark" ? .dark : scheme == "light" ? .light : .unspecified
  }
}

struct DateDraftValue: Codable, Equatable {
  var start: String
  var startTime: String
  var end: String
  var endTime: String
  var hasEnd: Bool
  var withTime: Bool
}

struct DateLabels: Decodable {
  let date: String
  let start: String
  let end: String
  let endDate: String
  let includeTime: String
  let time: String
  let startTime: String
  let endTime: String
  let clear: String
  let today: String
}

struct DateConfiguration: Decodable {
  let draft: DateDraftValue
  let language: String
  let mondayFirst: Bool
  let labels: DateLabels
  /// Only a day to pick (moving a calendar entry): no time, end or clear, and picking a day closes the popover.
  let dayOnly: Bool?
  /// A single date with an optional time (a task's due date): no end date.
  let noEnd: Bool?
}

struct ListItem: Decodable, Equatable {
  let id: String
  let title: String
  var selected: Bool
  let fill: String?
  let label: String?
  let initials: String?
  let symbol: String?
  let disabled: Bool?
  let hint: String?
  /// What VoiceOver says instead of the title.
  let spoken: String?
  let openable: Bool?
}

struct ListSection: Decodable, Equatable {
  let title: String?
  let items: [ListItem]
}

/// Something that can be done with the typed text, as JavaScript worked it out for that text.
struct ListAction: Decodable, Equatable {
  let id: String
  let title: String
}

struct ListConfiguration: Decodable {
  let multiple: Bool
  let searchable: Bool
  let searchPrompt: String
  /// Native filters option lists. Entity lists are filtered by JavaScript from `query` events.
  let filtersLocally: Bool
  let sections: [ListSection]
  /// A format with one `%@` for the search text, shown as the last row while the search text is new.
  let create: String?
  let createSymbol: String?
  /// Shown instead of `create` while there is a text. Return does the first.
  let actions: [ListAction]?
  let message: String?
  let footer: String?
  let more: String?
  let previous: String?
  let openLabel: String?
}

struct IconItem: Decodable, Equatable {
  /// The value picked: an emoji, or `icon:<id>` for a custom icon.
  let id: String
  /// The name read by VoiceOver and shown as a tooltip, in the interface language.
  let label: String
  /// A custom icon, drawn from `image` (a `file://` URL of its cached copy) or as a placeholder until there is one.
  let custom: Bool?
  let image: String?
}

struct IconTab: Decodable, Equatable {
  let id: String
  let title: String
}

struct IconSection: Decodable, Equatable {
  /// Search results have no heading.
  let title: String?
  let items: [IconItem]
}

struct IconsConfiguration: Decodable, Equatable {
  /// Emoji and custom icons, when the server has a custom icon library; `tab` is the selected one.
  let tabs: [IconTab]?
  let tab: String?
  let searchPrompt: String
  /// No random choice when absent (custom icons).
  let random: String?
  /// Shown only while there is an icon to remove.
  let remove: String?
  /// Loading or no result, shown instead of the grid.
  let message: String?
  /// The emoji data is not loaded yet: nothing to draw at random.
  let loading: Bool?
  let sections: [IconSection]
}

struct SignItem: Decodable, Equatable {
  let id: String
  /// The emoji drawn.
  let sign: String
  /// Its name, read by VoiceOver and shown as a tooltip.
  let label: String
  let selected: Bool
}

struct SignsConfiguration: Decodable, Equatable {
  let items: [SignItem]
  /// A text under them, and how VoiceOver reads it.
  let note: String?
  let spokenNote: String?
}

struct MenuItemConfiguration: Decodable {
  let id: String
  let title: String
  let symbol: String?
  let subtitle: String?
  let disabled: Bool?
  let destructive: Bool?
  let group: String?
}

enum PopoverColor {
  static func parse(_ hex: String?) -> UIColor? {
    guard var text = hex?.trimmingCharacters(in: .whitespaces), text.hasPrefix("#") else { return nil }
    text.removeFirst()
    guard text.count == 6 || text.count == 8, let value = UInt64(text, radix: 16) else { return nil }
    let hasAlpha = text.count == 8
    let r = CGFloat((value >> (hasAlpha ? 24 : 16)) & 0xff) / 255
    let g = CGFloat((value >> (hasAlpha ? 16 : 8)) & 0xff) / 255
    let b = CGFloat((value >> (hasAlpha ? 8 : 0)) & 0xff) / 255
    let a = hasAlpha ? CGFloat(value & 0xff) / 255 : 1
    return UIColor(red: r, green: g, blue: b, alpha: a)
  }
}

enum PopoverMenu {
  static func decode(_ json: String?) -> [MenuItemConfiguration] {
    guard let json, let items = try? JSONDecoder().decode([MenuItemConfiguration].self, from: Data(json.utf8)) else { return [] }
    return items
  }

  /// Items sharing a `group` form one inline section, in order of first appearance.
  static func build(_ items: [MenuItemConfiguration], title: String = "", pick: @escaping (String) -> Void) -> UIMenu {
    var order: [String] = []
    var groups: [String: [UIMenuElement]] = [:]
    for item in items {
      var attributes: UIMenuElement.Attributes = []
      if item.disabled == true { attributes.insert(.disabled) }
      if item.destructive == true { attributes.insert(.destructive) }
      let action = UIAction(
        title: item.title,
        subtitle: item.subtitle,
        image: item.symbol.flatMap { UIImage(systemName: $0) },
        attributes: attributes
      ) { _ in pick(item.id) }
      let key = item.group ?? ""
      if groups[key] == nil { order.append(key) }
      groups[key, default: []].append(action)
    }
    let sections = order.map { UIMenu(options: .displayInline, children: groups[$0] ?? []) }
    return UIMenu(title: title, children: sections.count == 1 ? sections[0].children : sections)
  }
}

/// Folds case and diacritics, as the web option search does.
func popoverNormalized(_ text: String) -> String {
  text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil).trimmingCharacters(in: .whitespacesAndNewlines)
}
