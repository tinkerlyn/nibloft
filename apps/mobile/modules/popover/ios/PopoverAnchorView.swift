import ExpoModulesCore
import UIKit

/// Base for the native popover contents. JavaScript never renders inside a popover.
class PopoverContentController: UIViewController {
  /// Sends an edit to JavaScript.
  var send: (([String: Any]) -> Void)?
  /// Dismisses the popover from inside, for example after a single choice.
  var finish: (() -> Void)?

  func update(_ configuration: PopoverConfiguration) {}

  func fittedSize(width: CGFloat, maxHeight: CGFloat = 560) -> CGSize {
    view.setNeedsLayout()
    view.layoutIfNeeded()
    let size = view.systemLayoutSizeFitting(
      CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    )
    return CGSize(width: width, height: min(ceil(size.height), maxHeight))
  }
}

/// Wraps a React view. While `open`, presents a UIKit popover anchored to its frame.
/// With `menu`, a long press or secondary click shows the same items as a context menu.
final class PopoverAnchorView: ExpoView, UIPopoverPresentationControllerDelegate, UIContextMenuInteractionDelegate {
  let onPopoverEvent = EventDispatcher()
  let onDismiss = EventDispatcher()
  let onMenuAction = EventDispatcher()

  private var configuration: PopoverConfiguration?
  private var open = false
  private weak var presented: PopoverContentController?
  private var pendingPresent = false
  private var menuItems: [MenuItemConfiguration] = []
  private var menuInteraction: UIContextMenuInteraction?

  func setConfiguration(_ json: String?) {
    guard let json, let decoded = try? JSONDecoder().decode(PopoverConfiguration.self, from: Data(json.utf8)) else {
      configuration = nil
      return
    }
    configuration = decoded
    if let presented {
      presented.overrideUserInterfaceStyle = decoded.interfaceStyle
      presented.update(decoded)
    }
  }

  func setOpen(_ value: Bool) {
    open = value
  }

  func setMenu(_ json: String?) {
    menuItems = PopoverMenu.decode(json)
    if menuItems.isEmpty {
      if let menuInteraction { removeInteraction(menuInteraction) }
      menuInteraction = nil
    } else if menuInteraction == nil {
      let interaction = UIContextMenuInteraction(delegate: self)
      addInteraction(interaction)
      menuInteraction = interaction
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    sync()
  }

  func sync() {
    if open, window != nil, configuration != nil {
      if presented == nil, !pendingPresent {
        pendingPresent = true
        // Present after React has laid out the anchor, so the arrow points at its final frame.
        DispatchQueue.main.async { [weak self] in
          guard let self else { return }
          self.pendingPresent = false
          if self.open, self.window != nil, self.presented == nil { self.present() }
        }
      }
    } else if let presented {
      self.presented = nil
      presented.presentingViewController?.dismiss(animated: true)
    }
  }

  private func hostController() -> UIViewController? {
    var responder: UIResponder? = self
    var host: UIViewController?
    while let current = responder {
      if let controller = current as? UIViewController {
        host = controller
        break
      }
      responder = current.next
    }
    host = host ?? window?.rootViewController
    while let next = host?.presentedViewController, !next.isBeingDismissed {
      host = next
    }
    return host
  }

  private func present() {
    guard let configuration, let host = hostController() else { return }
    let content: PopoverContentController
    switch configuration.kind {
    case "date": content = DatePopoverController(configuration)
    default: content = ListPopoverController(configuration)
    }
    content.overrideUserInterfaceStyle = configuration.interfaceStyle
    content.send = { [weak self] payload in self?.onPopoverEvent(payload) }
    content.finish = { [weak self, weak content] in
      guard let self, let content else { return }
      if self.presented === content { self.presented = nil }
      content.presentingViewController?.dismiss(animated: true)
      self.onDismiss([:])
    }
    content.modalPresentationStyle = .popover
    if let popover = content.popoverPresentationController {
      popover.sourceView = self
      popover.sourceRect = bounds.insetBy(dx: 0, dy: 2)
      popover.permittedArrowDirections = [.up, .down, .left, .right]
      popover.delegate = self
    }
    presented = content
    host.present(content, animated: true)
  }

  // MARK: Popover adaptation

  func adaptivePresentationStyle(for controller: UIPresentationController, traitCollection: UITraitCollection) -> UIModalPresentationStyle {
    traitCollection.horizontalSizeClass == .compact ? .formSheet : .none
  }

  func presentationController(
    _ controller: UIPresentationController,
    viewControllerForAdaptivePresentationStyle style: UIModalPresentationStyle
  ) -> UIViewController? {
    guard style != .none, let content = controller.presentedViewController as? PopoverContentController else { return nil }
    let navigation = UINavigationController(rootViewController: content)
    content.navigationItem.title = configuration?.title
    content.navigationItem.rightBarButtonItem = UIBarButtonItem(
      systemItem: .done,
      primaryAction: UIAction(title: configuration?.done ?? "") { [weak content] _ in content?.finish?() }
    )
    navigation.sheetPresentationController?.detents = [.medium(), .large()]
    return navigation
  }

  func presentationControllerDidDismiss(_ controller: UIPresentationController) {
    presented = nil
    onDismiss([:])
  }

  // MARK: Context menu

  func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
    guard !menuItems.isEmpty else { return nil }
    let items = menuItems
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      PopoverMenu.build(items) { id in self?.onMenuAction(["id": id]) }
    }
  }
}

/// A plain UIButton whose primary action shows a UIMenu anchored to it.
final class MenuButtonView: ExpoView {
  let onMenuAction = EventDispatcher()
  private let button = UIButton(configuration: .plain())
  private var symbol = "ellipsis"
  private var title = ""

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.showsMenuAsPrimaryAction = true
    button.isPointerInteractionEnabled = true
    button.preferredMenuElementOrder = .fixed
    addSubview(button)
    applySymbol()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
  }

  func setMenu(_ json: String) {
    let items = PopoverMenu.decode(json)
    button.menu = PopoverMenu.build(items) { [weak self] id in self?.onMenuAction(["id": id]) }
  }

  func setSymbol(_ name: String) {
    symbol = name
    applySymbol()
  }

  func setLabel(_ label: String) {
    button.accessibilityLabel = label
    button.toolTip = label
  }

  func setColor(_ color: UIColor) {
    button.tintColor = color
  }

  /// A visible title turns the button into a pull-down: the title, then the symbol.
  func setTitle(_ value: String) {
    title = value
    applySymbol()
  }

  private func applySymbol() {
    var configuration = button.configuration ?? .plain()
    if title.isEmpty {
      configuration.title = nil
      configuration.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(textStyle: .body, scale: .medium))
      configuration.contentInsets = .zero
    } else {
      configuration.title = title
      configuration.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(textStyle: .footnote, scale: .small))
      configuration.imagePlacement = .trailing
      configuration.imagePadding = 4
      configuration.titleLineBreakMode = .byTruncatingTail
      configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
    }
    button.configuration = configuration
  }
}

private struct SegmentItem: Decodable, Equatable {
  let id: String
  let title: String
}

/// A UISegmentedControl. It reports its natural width so React can lay it out.
final class SegmentedView: ExpoView {
  let onSelect = EventDispatcher()
  let onContentWidth = EventDispatcher()
  private let control = UISegmentedControl()
  private var items: [SegmentItem] = []
  private var selected: String?
  private var reportedWidth: CGFloat = 0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    control.apportionsSegmentWidthsByContent = true
    control.addAction(UIAction { [weak self] _ in
      guard let self, self.items.indices.contains(self.control.selectedSegmentIndex) else { return }
      let id = self.items[self.control.selectedSegmentIndex].id
      self.selected = id
      self.onSelect(["id": id])
    }, for: .valueChanged)
    addSubview(control)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    control.frame = bounds
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    report()
  }

  func setItems(_ json: String) {
    let next = (try? JSONDecoder().decode([SegmentItem].self, from: Data(json.utf8))) ?? []
    guard next != items else { return }
    items = next
    control.removeAllSegments()
    for (index, item) in items.enumerated() {
      control.insertSegment(withTitle: item.title, at: index, animated: false)
    }
    applySelection()
    report()
  }

  func setSelected(_ id: String) {
    selected = id
    applySelection()
  }

  private func applySelection() {
    control.selectedSegmentIndex = items.firstIndex { $0.id == selected } ?? UISegmentedControl.noSegment
  }

  private func report() {
    let width = ceil(control.intrinsicContentSize.width)
    guard width != reportedWidth else { return }
    reportedWidth = width
    onContentWidth(["width": width])
  }
}

/// The same square and filled checkmark square that Tasks uses, drawn at the body text size.
final class CheckboxView: ExpoView {
  private let image = UIImageView()
  private var checked = false
  private var checkedColor: UIColor = .tintColor
  private var uncheckedColor: UIColor = .secondaryLabel

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    image.contentMode = .scaleAspectFit
    image.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
    image.isAccessibilityElement = false
    isUserInteractionEnabled = false
    addSubview(image)
    apply()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    image.frame = bounds
  }

  func setChecked(_ value: Bool) {
    checked = value
    apply()
  }

  func setColor(_ color: UIColor) {
    checkedColor = color
    apply()
  }

  func setUncheckedColor(_ color: UIColor) {
    uncheckedColor = color
    apply()
  }

  private func apply() {
    image.image = UIImage(systemName: checked ? "checkmark.square.fill" : "square")
    image.tintColor = checked ? checkedColor : uncheckedColor
  }
}
