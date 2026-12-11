import ExpoModulesCore
import UIKit

public final class NibloftShellModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftShell")

    AsyncFunction("copyLink") { (url: String) in
      UIPasteboard.general.url = URL(string: url)
    }.runOnQueue(.main)

    Function("smokeWidth") {
      #if targetEnvironment(simulator)
      let prefix = "--nibloft-r03-width="
      if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix(prefix) }),
         let width = Int(arg.dropFirst(prefix.count)), width > 0 {
        return width
      }
      #endif
      return 0
    }

    View(ShellView.self) {
      Prop("timerHeight") { (view: ShellView, height: Double) in view.setTimerHeight(CGFloat(height)) }
      Events("onShellEvent")
      Prop("configuration") { (view: ShellView, value: String) in
        if let config = try? JSONDecoder().decode(ShellConfiguration.self, from: Data(value.utf8)) {
          view.configure(config)
        }
      }
      Prop("selection") { (view: ShellView, value: String) in view.sidebar.select(value) }
      Prop("badges") { (view: ShellView, value: String) in
        if let badges = try? JSONDecoder().decode([String: String].self, from: Data(value.utf8)) { view.sidebar.updateBadges(badges) }
      }
      AsyncFunction("applySidebar") { (view: ShellView, value: String) in
        view.sidebar.apply(try JSONDecoder().decode(SidebarUpdate.self, from: Data(value.utf8)))
      }.runOnQueue(.main)
    }
  }
}

struct ShellConfiguration: Decodable, Equatable {
  let sidebar: String
  let inspector: String
  let layoutClass: String
  let sceneKey: String
  let expanded: [String]
  let collapsed: [String]
  let restored: Bool
  let dockedPreference: Bool
  let inspectorPreference: Bool
  let inspectorTabs: [String: String]
  let toolbarGroups: [ShellToolbarGroup]
  let title: String
  let subtitle: String
  let symbol: String
  let icon: String?
  let canBack: Bool
  let canForward: Bool
  let compactPage: Bool
  let compactVersion: Int
  let renameId: String?
  let smokeWidth: Double
  let focus: Bool
  let scheme: String
  let titleActions: [ShellAction]
  let backHistory: [ShellAction]
  let forwardHistory: [ShellAction]
  let labels: [String: String]
  let colors: [String: String]
  let metrics: [String: Double]
}

struct ShellAction: Decodable, Equatable {
  let id: String
  let title: String
  var reason: String? = nil
  var destructive: Bool? = nil
  var group: Int? = nil
}

struct ShellToolbarGroup: Decodable, Equatable {
  struct Item: Decodable, Equatable {
    let id: String
    let title: String
    let symbol: String
    let disabled: Bool?
  }
  let placement: String
  let items: [Item]
}

func makeMenu(_ commands: [ShellAction], handler: @escaping (String) -> Void) -> UIMenu {
  let groups = Dictionary(grouping: commands, by: { $0.group ?? 0 })
  return UIMenu(children: groups.keys.sorted().map { group in
    UIMenu(options: .displayInline, children: groups[group, default: []].map { command in
    var attributes: UIMenuElement.Attributes = []
    if command.reason != nil { attributes.insert(.disabled) }
    if command.destructive == true { attributes.insert(.destructive) }
    return UIAction(title: command.title, subtitle: command.reason, attributes: attributes) { _ in handler(command.id) }
    })
  })
}

extension ShellConfiguration {
  func color(_ name: String, fallback: UIColor) -> UIColor {
    guard let value = colors[name] else { return fallback }
    if value.hasPrefix("#"), let hex = UInt32(value.dropFirst(), radix: 16) {
      return UIColor(red: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
    }
    let parts = value.drop(while: { $0 != "(" }).dropFirst().dropLast().split(separator: ",")
      .compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4 else { return fallback }
    return UIColor(red: parts[0] / 255, green: parts[1] / 255, blue: parts[2] / 255, alpha: parts[3])
  }
}
