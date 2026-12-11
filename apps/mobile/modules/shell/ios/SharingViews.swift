import ExpoModulesCore
import UIKit

final class SharingSheetHost: ExpoView {
  let onClose = EventDispatcher()
  var formHeight: CGFloat = 560 {
    didSet { updateDetent() }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: SharingSheetHost, _) in
      view.updateDetent()
    }
  }

  override var canBecomeFirstResponder: Bool { true }
  override var keyCommands: [UIKeyCommand]? {
    [
      UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(closeSheet)),
      UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(closeSheet)),
    ]
  }

  @objc private func closeSheet() { onClose([:]) }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window != nil else { return }
      self.becomeFirstResponder()
      self.updateDetent()
    }
  }

  private func updateDetent() {
    var responder: UIResponder? = next
    while let current = responder {
      if let controller = current as? UIViewController, let sheet = controller.sheetPresentationController {
        if traitCollection.preferredContentSizeCategory.isAccessibilityCategory {
          sheet.detents = [.large()]
          sheet.selectedDetentIdentifier = .large
          sheet.prefersGrabberVisible = false
        } else {
          let form = UISheetPresentationController.Detent.Identifier("nibloftShare")
          let height = formHeight
          sheet.detents = [.custom(identifier: form) { min(height, $0.maximumDetentValue) }, .large()]
          sheet.selectedDetentIdentifier = form
          sheet.prefersGrabberVisible = true
        }
        return
      }
      responder = current.next
    }
  }
}

final class SharingTitleBar: ExpoView {
  let onClose = EventDispatcher()
  private let bar = UINavigationBar()
  private let item = UINavigationItem()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    item.largeTitleDisplayMode = .never
    bar.setItems([item], animated: false)
    addSubview(bar)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    bar.frame = bounds
  }

  func configure(title: String?, close: String?) {
    if let title { item.title = title }
    if let close {
      let button = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.onClose([:]) })
      button.accessibilityLabel = close
      item.rightBarButtonItem = button
    }
  }
}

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
    var configuration = UIButton.Configuration.bordered()
    configuration.title = c.title
    configuration.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(textStyle: .caption1))
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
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
    let options = c.options.map { option in
      UIAction(title: option.label, attributes: option.destructive == true ? .destructive : [], state: option.selected == true ? .on : .off) { [weak self] _ in
        self?.onPick(["id": option.id])
      }
    }
    button.menu = UIMenu(children: options)
  }
}
