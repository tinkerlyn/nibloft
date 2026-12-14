import ExpoModulesCore
import UIKit

private struct SharingMenuConfiguration: Decodable {
  struct Option: Decodable {
    let id: String
    let label: String
    let selected: Bool?
    let destructive: Bool?
  }
  let title: String
  let label: String
  let options: [Option]
  let disabled: Bool
}

final class SharingMenuButton: ExpoView {
  let onPick = EventDispatcher()
  private let button = UIButton(type: .system)

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.showsMenuAsPrimaryAction = true
    button.isPointerInteractionEnabled = true
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.titleLabel?.numberOfLines = 0
    addSubview(button)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
  }

  override var preferredFocusEnvironments: [UIFocusEnvironment] { [button] }

  func focusMenu() {
    setNeedsFocusUpdate()
    updateFocusIfNeeded()
    UIAccessibility.post(notification: .layoutChanged, argument: button)
  }

  func configure(_ json: String) {
    guard let c = try? JSONDecoder().decode(SharingMenuConfiguration.self, from: Data(json.utf8)) else { return }
    // A pop-up button as Settings draws one: tinted text and the up-and-down chevron, no fill.
    var configuration = UIButton.Configuration.plain()
    configuration.title = c.title
    configuration.image = UIImage(systemName: "chevron.up.chevron.down", withConfiguration: UIImage.SymbolConfiguration(textStyle: .footnote, scale: .small))
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 4)
    configuration.imagePlacement = .trailing
    configuration.imagePadding = 6
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var attributes = incoming
      attributes.font = UIFont.preferredFont(forTextStyle: .body)
      return attributes
    }
    button.configuration = configuration
    button.accessibilityLabel = c.label
    button.isEnabled = !c.disabled
    let action = { (option: SharingMenuConfiguration.Option) in
      UIAction(title: option.label, attributes: option.destructive == true ? .destructive : [], state: option.selected == true ? .on : .off) { [weak self] _ in
        self?.onPick(["id": option.id])
      }
    }
    // Roles first; Remove access and Cancel invitation in their own section below a separator.
    let choices = c.options.filter { $0.destructive != true }.map(action)
    let destructive = c.options.filter { $0.destructive == true }.map(action)
    button.menu = UIMenu(children: destructive.isEmpty ? choices : choices + [UIMenu(options: .displayInline, children: destructive)])
  }
}
