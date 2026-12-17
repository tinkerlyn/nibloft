import ExpoModulesCore
import UIKit

/// The settings editor hosts the same self-sizing toolbar as the sidebar.
/// Only this instance accepts local shortcut drags. Sidebar drags still open panes.
final class SidebarGridView: ExpoView, UIDragInteractionDelegate, UIDropInteractionDelegate {
  private struct Configuration: Decodable {
    let items: [SidebarShortcut]
    let hidden: Bool
    let fullWidth: Bool
    let action: String
    let earlier: String
    let later: String
  }

  private let toolbar = SidebarToolbar()
  private var configuration: String?
  private var items: [SidebarShortcut] = []
  private var dragActive = false
  private var deferred: String?
  private var landing: CGPoint?
  private var reported: CGFloat = 0
  private weak var destination: UIButton?
  let onGridHeight = EventDispatcher()
  let onShortcut = EventDispatcher()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addSubview(toolbar)
    toolbar.addInteraction(UIDropInteraction(delegate: self))
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLegibilityWeight.self]) { (view: SidebarGridView, _: UITraitCollection) in
      view.setNeedsLayout()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, window != nil else { return }
    toolbar.fitColumns(width: bounds.width)
    let size = toolbar.systemLayoutSizeFitting(
      CGSize(width: bounds.width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
    let height = ceil(size.height)
    toolbar.frame = CGRect(x: 0, y: 0, width: bounds.width, height: height)
    if height > 0 && reported != height {
      reported = height
      onGridHeight(["height": height])
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { setNeedsLayout() }
  }

  func configure(_ json: String) {
    if dragActive {
      deferred = json
      return
    }
    guard json != configuration, let config = try? JSONDecoder().decode(Configuration.self, from: Data(json.utf8)) else { return }
    let focused = items.first { toolbar.tile($0.id)?.accessibilityElementIsFocused() == true }?.id
    configuration = json
    items = config.items
    toolbar.configure(items, fullWidth: config.fullWidth, force: true)
    toolbar.send = { [weak self] _, id in self?.onShortcut(["id": id, "action": config.hidden ? "show" : "hide"]) }
    for (index, item) in items.enumerated() {
      guard let tile = toolbar.tile(item.id) else { continue }
      tile.accessibilityLabel = "\(config.action), \(item.title)"
      tile.toolTip = config.action
      let mark = UIImageView(image: UIImage(systemName: config.hidden ? "plus.circle.fill" : "minus.circle.fill"))
      mark.tintColor = config.hidden ? .systemGreen : .systemRed
      mark.isAccessibilityElement = false
      mark.translatesAutoresizingMaskIntoConstraints = false
      tile.addSubview(mark)
      NSLayoutConstraint.activate([
        mark.topAnchor.constraint(equalTo: tile.topAnchor, constant: 2),
        mark.trailingAnchor.constraint(equalTo: tile.trailingAnchor, constant: -2),
        mark.widthAnchor.constraint(equalToConstant: 16),
        mark.heightAnchor.constraint(equalTo: mark.widthAnchor)
      ])
      guard !config.hidden, items.count > 1 else { continue }
      tile.addInteraction(UIDragInteraction(delegate: self))
      tile.accessibilityCustomActions = [-1, 1].compactMap { offset in
        guard items.indices.contains(index + offset) else { return nil }
        let target = items[index + offset].id
        return UIAccessibilityCustomAction(name: offset < 0 ? config.earlier : config.later) { [weak self] _ in
          self?.move(item.id, to: target)
          return true
        }
      }
    }
    setNeedsLayout()
    if let focused, let tile = toolbar.tile(focused) {
      UIAccessibility.post(notification: .layoutChanged, argument: tile)
    }
  }

  private func move(_ source: String, to target: String) {
    onShortcut(SidebarGrid.moveEvent(source: source, target: target))
  }

  func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: UIDragSession) -> [UIDragItem] {
    guard let button = interaction.view as? UIButton else { return [] }
    let item = UIDragItem(itemProvider: NSItemProvider())
    item.localObject = button
    return [item]
  }

  func dragInteraction(_ interaction: UIDragInteraction, sessionWillBegin session: UIDragSession) {
    dragActive = true
    landing = nil
  }

  func dragInteraction(_ interaction: UIDragInteraction, session: UIDragSession, didEndWith operation: UIDropOperation) {
    dragActive = false
    landing = nil
    if let next = deferred {
      deferred = nil
      configure(next)
    }
  }

  func dragInteraction(_ interaction: UIDragInteraction, sessionIsRestrictedToDraggingApplication session: UIDragSession) -> Bool { true }

  private func source(_ session: UIDropSession) -> String? {
    guard session.localDragSession != nil, session.items.count == 1,
          let button = session.items.first?.localObject as? UIButton, let id = button.accessibilityIdentifier,
          toolbar.tile(id) === button else { return nil }
    return id
  }

  func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
    source(session) != nil
  }

  private func highlight(_ button: UIButton?) {
    destination?.isHighlighted = false
    destination = button
    button?.isHighlighted = true
  }

  private func target(_ session: UIDropSession, excluding id: String) -> UIButton? {
    let point = session.location(in: toolbar)
    // Each balanced row has its own tile width. Use the actual tile frames and
    // keep the drop tied to the destination ID through the settings update.
    return items.lazy.compactMap { self.toolbar.tile($0.id) }.first {
      $0.accessibilityIdentifier != id && $0.convert($0.bounds, to: toolbar).contains(point)
    }
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
    let button = source(session).flatMap { target(session, excluding: $0) }
    highlight(button)
    return UIDropProposal(operation: button == nil ? .cancel : .move)
  }

  func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
    defer { highlight(nil) }
    guard let id = source(session), let button = target(session, excluding: id), let target = button.accessibilityIdentifier else { return }
    landing = button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: toolbar)
    move(id, to: target)
  }

  func dropInteraction(_ interaction: UIDropInteraction, previewForDropping item: UIDragItem,
                       withDefault defaultPreview: UITargetedDragPreview) -> UITargetedDragPreview? {
    guard let landing, toolbar.window != nil else { return defaultPreview }
    return defaultPreview.retargetedPreview(with: UIDragPreviewTarget(container: toolbar, center: landing))
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) { highlight(nil) }
  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) { highlight(nil) }
}
