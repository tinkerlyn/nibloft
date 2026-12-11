import ExpoModulesCore
import UIKit

final class ImportSheetBar: ExpoView {
  let onClose = EventDispatcher()
  let onPrimary = EventDispatcher()
  private let bar = UINavigationBar()
  private let item = UINavigationItem()
  private let titleLabel = UILabel()
  private var primaryEnabled = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    titleLabel.adjustsFontForContentSizeCategory = true
    titleLabel.adjustsFontSizeToFitWidth = true
    titleLabel.minimumScaleFactor = 0.35
    titleLabel.accessibilityTraits.insert(.header)
    titleLabel.textAlignment = .center
    titleLabel.numberOfLines = 1
    item.titleView = titleLabel
    bar.items = [item]
    addSubview(bar)
    NotificationCenter.default.addObserver(self, selector: #selector(activateShortcuts), name: UITextField.textDidEndEditingNotification, object: nil)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: ImportSheetBar, _: UITraitCollection) in
      view.updateTitleWidth()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else { return }
    DispatchQueue.main.async { [weak self] in self?.configureSheet() }
  }

  private func configureSheet() {
    guard window != nil else { return }
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let controller = next as? UIViewController, let sheet = controller.sheetPresentationController {
        sheet.detents = [.medium(), .large()]
        sheet.selectedDetentIdentifier = .large
        sheet.prefersGrabberVisible = true
        break
      }
      responder = next
    }
    activateShortcuts()
  }

  override var canBecomeFirstResponder: Bool { true }
  override var keyCommands: [UIKeyCommand]? {
    [
      UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(closeSheet)),
      UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(closeSheet))
    ]
  }

  @objc private func activateShortcuts() {
    if window != nil { becomeFirstResponder() }
  }

  @objc private func closeSheet() { onClose([:]) }

  override func layoutSubviews() {
    super.layoutSubviews()
    bar.frame = bounds
    updateTitleWidth()
  }

  private func updateTitleWidth() {
    let width = floor(bounds.width * 0.35)
    guard titleLabel.preferredMaxLayoutWidth != width else { return }
    titleLabel.preferredMaxLayoutWidth = width
    titleLabel.frame.size = CGSize(width: width, height: bounds.height)
  }

  func setTitle(_ title: String) {
    titleLabel.text = title
    titleLabel.accessibilityLabel = title
  }

  func setClose(_ label: String) {
    item.leftBarButtonItem = UIBarButtonItem(title: label, primaryAction: UIAction { [weak self] _ in self?.onClose([:]) })
  }

  func setPrimary(_ label: String) {
    guard !label.isEmpty else { item.rightBarButtonItem = nil; return }
    let button = UIBarButtonItem(title: label, style: .done, target: self, action: #selector(primaryAction))
    button.isEnabled = primaryEnabled
    item.rightBarButtonItem = button
  }

  func setPrimaryEnabled(_ enabled: Bool) {
    primaryEnabled = enabled
    item.rightBarButtonItem?.isEnabled = enabled
  }

  @objc private func primaryAction() { onPrimary([:]) }
}
