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
    case "icons": content = IconPopoverController(configuration)
    case "signs": content = SignsPopoverController(configuration)
    default: content = ListPopoverController(configuration)
    }
    content.overrideUserInterfaceStyle = configuration.interfaceStyle
    content.send = { [weak self] payload in self?.onPopoverEvent(payload) }
    content.finish = { [weak self, weak content] in
      guard let self, let content else { return }
      if self.presented === content { self.presented = nil }
      // Once it is leaving, a second dismiss would go to the presenter and close the sheet the anchor sits in.
      let shown = content.navigationController ?? content
      guard !shown.isBeingDismissed, let presenter = shown.presentingViewController else { return }
      presenter.dismiss(animated: true)
      self.onDismiss([:])
    }
    content.modalPresentationStyle = .popover
    if let popover = content.popoverPresentationController {
      if configuration.anchor == "title", let title = navigationTitle() {
        popover.sourceView = title
        popover.sourceRect = title.bounds
      } else {
        popover.sourceView = self
        popover.sourceRect = bounds.insetBy(dx: 0, dy: 2)
      }
      popover.permittedArrowDirections = arrowDirections(configuration)
      popover.delegate = self
    }
    presented = content
    host.present(content, animated: true)
  }

  /// Every direction, or with `avoidBottom` only up or down: above the anchor when the room below it, less the covered
  /// band, is the smaller. Beside the anchor, a tall popover would run down into that band.
  private func arrowDirections(_ configuration: PopoverConfiguration) -> UIPopoverArrowDirection {
    guard let avoid = configuration.avoidBottom, let window else { return [.up, .down, .left, .right] }
    let frame = convert(bounds, to: window)
    let above = frame.minY - window.safeAreaInsets.top
    let below = window.bounds.height - frame.maxY - max(avoid, window.safeAreaInsets.bottom)
    return below >= above ? .up : .down
  }

  /// The view drawing the navigation bar title (where the page icon is) of the screen holding this anchor.
  /// Falls back to the anchor itself when the bar draws its title some other way.
  private func navigationTitle() -> UIView? {
    var controller: UIViewController?
    var responder: UIResponder? = self
    while let current = responder {
      if let found = current as? UIViewController, found.navigationController != nil {
        controller = found
        break
      }
      responder = current.next
    }
    guard let controller, let bar = controller.navigationController?.navigationBar, !bar.isHidden else { return nil }
    let item = controller.navigationItem
    let title = item.attributedTitle.map { String($0.characters) } ?? item.title ?? ""
    guard !title.isEmpty else { return nil }
    func find(_ view: UIView) -> UIView? {
      if let label = view as? UILabel, !label.isHidden, label.window != nil,
         let text = label.attributedText?.string ?? label.text, !text.isEmpty, title.hasPrefix(text) || text.hasPrefix(title) {
        return label
      }
      for child in view.subviews {
        if let found = find(child) { return found }
      }
      return nil
    }
    return find(bar)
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
    // Above the first accessibility size the glyph alone would outgrow its 44 pt box.
    // The large content viewer shows it, with its label, on a long press instead.
    button.scalesLargeContentImage = true
    addInteraction(UILargeContentViewerInteraction())
    addSubview(button)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: MenuButtonView, _: UITraitCollection) in
      view.applySymbol()
    }
    applySymbol()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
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
    button.largeContentTitle = label
  }

  func setColor(_ color: UIColor) {
    button.configuration?.baseForegroundColor = color
  }

  /// New row leads with a plus like its direct-action counterpart. View names end in a chevron.
  func setTitle(_ value: String) {
    title = value
    applySymbol()
  }

  private func applySymbol() {
    var configuration = button.configuration ?? .plain()
    // A titled button wraps its title instead, so only the bare glyph stops growing.
    button.maximumContentSizeCategory = title.isEmpty ? .accessibilityMedium : nil
    button.showsLargeContentViewer = title.isEmpty
    button.largeContentImage = title.isEmpty ? UIImage(systemName: symbol) : nil
    if title.isEmpty {
      configuration.title = nil
      configuration.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(textStyle: .body, scale: .medium))
      configuration.contentInsets = .zero
    } else {
      configuration.title = title
      configuration.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15))
      configuration.imagePlacement = symbol == "chevron.down" ? .trailing : .leading
      configuration.imagePadding = 4
      // The size React Native draws, to the half point: its hidden copy of the title reserves the width. The preferred font
      // grows more, and a font scaled by the metrics is rounded up, so both would cut the title beside free room.
      let size = UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: 15, compatibleWith: traitCollection)
      let font = UIFont.systemFont(ofSize: size)
      configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
        var attributes = incoming
        attributes.font = font
        return attributes
      }
      configuration.titleLineBreakMode = symbol == "chevron.down" ? .byTruncatingTail : .byWordWrapping
      configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
    }
    button.configuration = configuration
    button.titleLabel?.numberOfLines = symbol == "chevron.down" ? 1 : 0
  }
}

private struct SegmentItem: Decodable, Equatable {
  let id: String
  let title: String
}

/// UIKit can keep its own visual height. The full host remains tappable.
private final class ViewSegments: UISegmentedControl {
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    bounds.insetBy(dx: 0, dy: min(0, (bounds.height - 44) / 2)).contains(point)
  }
}

/// A UISegmentedControl. It reports its natural width so React can lay it out.
final class SegmentedView: ExpoView {
  let onSelect = EventDispatcher()
  let onContentWidth = EventDispatcher()
  private let control = ViewSegments()
  private var items: [SegmentItem] = []
  private var selected: String?
  private var reportedWidth: CGFloat = 0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    // Equal segments let the host reserve at least 44 pt even for a one-letter view.
    control.apportionsSegmentWidthsByContent = false
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLegibilityWeight.self]) { (view: SegmentedView, _: UITraitCollection) in
      view.updateFonts()
    }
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
    control.center = CGPoint(x: bounds.midX, y: bounds.midY)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateFonts()
  }

  private func updateFonts() {
    let metrics = UIFontMetrics(forTextStyle: .footnote)
    for (state, weight) in [(UIControl.State.normal, UIFont.Weight.medium), (.selected, .semibold)] {
      let font = metrics.scaledFont(for: .systemFont(ofSize: 13, weight: weight), compatibleWith: traitCollection)
      control.setTitleTextAttributes([.font: font], for: state)
    }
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
    guard window != nil else { return }
    let attributes = control.titleTextAttributes(for: .selected)
    let widest = items.map { ceil(($0.title as NSString).size(withAttributes: attributes).width) }.max() ?? 0
    let width = max(max(44, widest + 24) * CGFloat(items.count), ceil(control.intrinsicContentSize.width))
    guard width > 0, width != reportedWidth else { return }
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
