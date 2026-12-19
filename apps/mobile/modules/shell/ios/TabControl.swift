import ExpoModulesCore
import UIKit

private struct TabConfiguration: Decodable, Equatable {
  let id: String
  let title: String
  let label: String
  let position: String
  let pinned: Bool
  let selected: Bool
  let menu: [ShellAction]
}

private final class WorkspaceTab: UIView {
  private let button = UIButton(type: .system)
  private let close = UIButton(type: .system)
  private let divider = UIView()
  private var model: TabConfiguration?
  private var hovered = false
  var send: (String) -> Void = { _ in }

  override init(frame: CGRect) {
    super.init(frame: frame)
    [button, close].forEach { addSubview($0); $0.isPointerInteractionEnabled = true }
    button.addAction(UIAction { [weak self] _ in self?.send("activate") }, for: .primaryActionTriggered)
    close.addAction(UIAction { [weak self] _ in self?.send("close") }, for: .primaryActionTriggered)
    close.setImage(UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)), for: .normal)
    close.tintColor = .secondaryLabel
    divider.backgroundColor = .separator
    divider.isUserInteractionEnabled = false
    addSubview(divider)
    addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hover)))
  }
  required init?(coder: NSCoder) { nil }

  @objc private func hover(_ recognizer: UIHoverGestureRecognizer) {
    hovered = recognizer.state == .began || recognizer.state == .changed
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    close.isHidden = model?.selected != true && !hovered
    let width: CGFloat = close.isHidden ? 0 : 44
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    close.frame = CGRect(x: rtl ? bounds.width - width : 0, y: 0, width: width, height: bounds.height)
    button.frame = CGRect(x: rtl ? 0 : width, y: 0, width: bounds.width - width, height: bounds.height)
    divider.frame = CGRect(x: 0, y: 10, width: 1 / traitCollection.displayScale, height: bounds.height - 20)
  }

  func configure(_ tab: TabConfiguration, first: Bool) {
    divider.isHidden = first
    guard model != tab else { return }
    model = tab
    var style = UIButton.Configuration.plain()
    style.title = tab.title
    style.titleLineBreakMode = .byTruncatingTail
    style.contentInsets = .init(top: 0, leading: 6, bottom: 0, trailing: 6)
    style.baseForegroundColor = tab.selected ? .label : .secondaryLabel
    style.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var attributes = incoming
      attributes.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(
        for: .systemFont(ofSize: 15, weight: tab.selected ? .semibold : .regular), maximumPointSize: 30)
      return attributes
    }
    if tab.pinned {
      style.image = UIImage(systemName: "pin.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12))
      style.imagePadding = 5
    }
    button.configuration = style
    button.accessibilityLabel = tab.label
    button.accessibilityValue = tab.position
    if tab.selected { button.accessibilityTraits.insert(.selected) }
    else { button.accessibilityTraits.remove(.selected) }
    // A tap selects. Holding or secondary-clicking the title opens the same actions as VoiceOver.
    button.menu = makeMenu(tab.menu) { [weak self] in self?.send($0) }
    button.accessibilityCustomActions = tab.menu.map { action in
      UIAccessibilityCustomAction(name: action.title) { [weak self] _ in self?.send(action.id); return true }
    }
    close.accessibilityLabel = tab.menu.first { $0.id == "close" }.map { "\($0.title), \(tab.title)" }
    backgroundColor = tab.selected ? .tertiarySystemFill : .clear
    setNeedsLayout()
  }
}

/// One scrollable, equal-width strip per pane. The pane owns its width even in a stacked split.
final class TabStrip: ExpoView {
  let onTabAction = EventDispatcher()
  private let scroll = UIScrollView()
  private var tabs: [TabConfiguration] = []
  private var views: [String: WorkspaceTab] = [:]
  private var revealSelection = true

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.showsHorizontalScrollIndicator = false
    scroll.scrollsToTop = false
    addSubview(scroll)
  }

  func configure(_ json: String) {
    guard let next = try? JSONDecoder().decode([TabConfiguration].self, from: Data(json.utf8)), next != tabs else { return }
    let ids = Set(next.map(\.id))
    for tab in tabs where !ids.contains(tab.id) { views.removeValue(forKey: tab.id)?.removeFromSuperview() }
    revealSelection = revealSelection || tabs.map(\.id) != next.map(\.id) || tabs.first(where: \.selected)?.id != next.first(where: \.selected)?.id
    tabs = next
    for (index, tab) in tabs.enumerated() {
      let view = views[tab.id] ?? WorkspaceTab()
      if view.superview == nil {
        views[tab.id] = view
        scroll.addSubview(view)
        view.send = { [weak self, id = tab.id] action in self?.onTabAction(["tab": id, "id": action]) }
      }
      view.configure(tab, first: index == 0)
    }
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, !tabs.isEmpty else { return }
    let resize = scroll.bounds.width != bounds.width
    scroll.frame = bounds
    let width = max(144, bounds.width / CGFloat(tabs.count))
    let scale = traitCollection.displayScale
    func edge(_ index: Int) -> CGFloat { (CGFloat(index) * width * scale).rounded() / scale }
    scroll.contentSize = CGSize(width: edge(tabs.count), height: bounds.height)
    for (index, tab) in tabs.enumerated() {
      let frame = CGRect(x: edge(index), y: 0, width: edge(index + 1) - edge(index), height: bounds.height)
      views[tab.id]?.frame = frame
      if tab.selected && (resize || revealSelection) { scroll.scrollRectToVisible(frame, animated: false) }
    }
    revealSelection = false
  }
}

// Symbol-only pane commands share the same UIKit pointer and keyboard behaviour.
final class TabControl: ExpoView {
  let onTabAction = EventDispatcher()
  private let button = UIButton(type: .system)

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.isPointerInteractionEnabled = true
    button.tintColor = .secondaryLabel
    button.addAction(UIAction { [weak self] _ in self?.onTabAction(["id": "activate"]) }, for: .primaryActionTriggered)
    addSubview(button)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
  }

  func configure(_ json: String) {
    guard let item = try? JSONDecoder().decode([String: String].self, from: Data(json.utf8)), let symbol = item["symbol"] else { return }
    button.setImage(UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: UIFont.systemFontSize, weight: .semibold)), for: .normal)
    button.accessibilityLabel = item["label"]
    // A toggle (the pin) says whether it is on, to VoiceOver and by its tint, and explains itself in a tooltip.
    button.accessibilityHint = item["hint"]
    button.toolTip = item["hint"]
    let on = item["selected"] == "true"
    if on { button.accessibilityTraits.insert(.selected) } else { button.accessibilityTraits.remove(.selected) }
    button.tintColor = on ? .tintColor : .secondaryLabel
  }
}
