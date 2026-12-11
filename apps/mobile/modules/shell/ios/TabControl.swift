import ExpoModulesCore
import UIKit

private struct TabConfiguration: Decodable {
  let title: String
  let symbol: String?
  let label: String?
  let position: String?
  let selected: Bool?
  let menu: [ShellAction]?
}

final class TabControl: ExpoView {
  let onTabAction = EventDispatcher()
  private let button = UIButton(type: .system)

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.isPointerInteractionEnabled = true
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.addAction(UIAction { [weak self] _ in self?.onTabAction(["id": "activate"]) }, for: .primaryActionTriggered)
    addSubview(button)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
  }

  func configure(_ json: String) {
    guard let tab = try? JSONDecoder().decode(TabConfiguration.self, from: Data(json.utf8)) else { return }
    // A real UIButton participates in Full Keyboard Access, including the tab's system menu.
    var style: UIButton.Configuration = tab.selected == true ? .tinted() : .plain()
    style.title = tab.title.isEmpty ? nil : tab.title
    // Keep symbols inside their 44-point controls at accessibility text sizes.
    if let symbol = tab.symbol {
      let configuration = UIImage.SymbolConfiguration(pointSize: UIFont.systemFontSize, weight: .semibold)
      style.image = UIImage(systemName: symbol, withConfiguration: configuration)
      style.preferredSymbolConfigurationForImage = configuration
    }
    style.imagePadding = 6
    style.titleLineBreakMode = .byTruncatingTail
    style.contentInsets = .init(top: 0, leading: 8, bottom: 0, trailing: 8)
    if !tab.title.isEmpty {
      style.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
        var attributes = incoming
        attributes.font = UIFont.preferredFont(forTextStyle: .body)
        return attributes
      }
    }
    button.configuration = style
    button.accessibilityLabel = tab.label ?? tab.title
    button.accessibilityValue = tab.position
    if tab.selected == true { button.accessibilityTraits.insert(.selected) }
    else { button.accessibilityTraits.remove(.selected) }
    if let menu = tab.menu {
      button.menu = makeMenu(menu) { [weak self] id in self?.onTabAction(["id": id]) }
      button.showsMenuAsPrimaryAction = true
    } else {
      button.menu = nil
      button.showsMenuAsPrimaryAction = false
    }
  }
}
