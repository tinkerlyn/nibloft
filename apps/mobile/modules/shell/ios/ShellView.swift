import ExpoModulesCore
import UIKit

private final class ContentColumn: UIViewController {
  let slot = UIView()
  var didLayout: () -> Void = {}

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    // The compact navigation stack can be shared with the headerless sidebar.
    navigationController?.setNavigationBarHidden(false, animated: animated)
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    slot.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(slot)
    NSLayoutConstraint.activate([
      slot.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      slot.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      slot.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      slot.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
    ])
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    didLayout()
  }
}

private final class WorkspaceSplit: UISplitViewController {
  var send: (String) -> Void = { _ in }
  var labels: [String: String] = [:]
  var canCloseTab = false
  override var canBecomeFirstResponder: Bool { true }
  override var keyCommands: [UIKeyCommand]? {
    var shortcuts: [(String, String, UIKeyModifierFlags)] = [
      ("sidebar", "\\", .command), ("sidebar", "s", [.control, .command]),
      ("inspector", "i", [.alternate, .command]), ("focus", "f", [.control, .command]),
      ("capture", "n", [.alternate, .command]),
      ("new", "n", .command),
      ("escape", UIKeyCommand.inputEscape, [])
    ]
    if labels["timerToggle"] != nil { shortcuts.append(("timerToggle", "t", [.alternate, .shift])) }
    return shortcuts.map { id, input, flags in
      let command = UIKeyCommand(title: labels[id] ?? "", action: #selector(routeKey), input: input, modifierFlags: flags, propertyList: id)
      if id == "escape" { command.wantsPriorityOverSystemBehavior = true }
      return command
    }
  }

  @objc func routeKey(_ command: UIKeyCommand) {
    if let id = command.propertyList as? String { send(id) }
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    // Let UIKit resolve its standard Close action when there is no workspace tab to close.
    if action == #selector(performClose(_:)) { return canCloseTab }
    return super.canPerformAction(action, withSender: sender)
  }

  override func performClose(_ sender: Any?) {
    if canCloseTab { send("command:tab:close") }
    else { super.performClose(sender) }
  }
}

private final class SidebarEdgeButton: UIButton {
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    let extra = max(0, (hitSize - bounds.width) / 2)
    return bounds.insetBy(dx: -extra, dy: -extra).contains(point)
  }

  var hitSize: CGFloat = 0
}

final class ShellView: ExpoView, UISplitViewControllerDelegate, UIDropInteractionDelegate {
  private let split = WorkspaceSplit(style: .doubleColumn)
  let sidebar = SidebarController()
  private let edge = SidebarEdgeButton(type: .custom)
  private let dropHighlight = UIView()
  private let dropLabel = UILabel()
  private let page = ContentColumn()
  private let inspector = ContentColumn()
  private lazy var back = button("back", symbol: "chevron.left", label: "back")
  private lazy var forward = button("forward", symbol: "chevron.right", label: "forward")
  private var config: ShellConfiguration?
  private var reactChildren: [UIView] = []
  private var lastBounds: [CGFloat] = []
  private var pendingBounds = false
  private var applying = false
  private var restoredAccount: String?
  private var pendingSceneState: String?
  private weak var titledScene: UIWindowScene?
  private var keyWindowObserver: NSObjectProtocol?
  static let workspaceCommandSelector = #selector(WorkspaceSplit.routeKey(_:))
  var workspaceCommands: [WorkspaceCommand] { config?.workspaceCommands ?? [] }
  func workspaceMenuTitle(_ name: String) -> String? { config?.labels["menu:" + name] }

  private var compactVersion: Int?
  private var smokeSized = false
  private var pendingSidebarVisibility = false
  let onShellEvent = EventDispatcher()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    // Let React Native own both content trees while UIKit owns their window positions.
    split.delegate = self
    split.setViewController(sidebar, for: .primary)
    split.setViewController(page, for: .secondary)
    split.primaryBackgroundStyle = .sidebar
    split.displayModeButtonVisibility = .never
    split.presentsWithGesture = true
    split.view.translatesAutoresizingMaskIntoConstraints = false
    addSubview(split.view)
    NSLayoutConstraint.activate([
      split.view.leadingAnchor.constraint(equalTo: leadingAnchor),
      split.view.trailingAnchor.constraint(equalTo: trailingAnchor),
      split.view.topAnchor.constraint(equalTo: topAnchor),
      split.view.bottomAnchor.constraint(equalTo: bottomAnchor)
    ])
    edge.isHidden = true
    edge.isPointerInteractionEnabled = true
    edge.accessibilityIdentifier = "sidebar.edge"
    edge.addAction(UIAction { [weak self] _ in self?.route("sidebar") }, for: .primaryActionTriggered)
    addSubview(edge)
    // In overlay mode UIKit puts a dimming view on top of the content. Receive drops at their common ancestor.
    split.view.addInteraction(UIDropInteraction(delegate: self))
    dropHighlight.isUserInteractionEnabled = false
    dropLabel.font = .preferredFont(forTextStyle: .headline)
    dropLabel.adjustsFontForContentSizeCategory = true
    dropLabel.numberOfLines = 0
    dropLabel.textAlignment = .center
    dropLabel.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    dropHighlight.addSubview(dropLabel)
    sidebar.didLayout = { [weak self] in self?.positionEdge() }
    page.didLayout = { [weak self] in
      self?.positionEdge()
      self?.reportBounds()
    }
    inspector.didLayout = { [weak self] in self?.reportBounds() }
    sidebar.send = { [weak self] in self?.onShellEvent($0) }
    split.send = { [weak self] id in self?.route(id) }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if let keyWindowObserver { NotificationCenter.default.removeObserver(keyWindowObserver) }
    keyWindowObserver = nil
    if window == nil {
      if titledScene?.title == config?.title { titledScene?.title = "" }
      titledScene = nil
      WorkspaceMenus.disconnect(self)
      if split.parent != nil {
        split.willMove(toParent: nil)
        split.removeFromParent()
      }
      return
    }
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let parent = next as? UIViewController {
        if split.parent == nil {
          parent.addChild(split)
          split.didMove(toParent: parent)
        }
        break
      }
      responder = next
    }
    WorkspaceMenus.connect(self)
    keyWindowObserver = NotificationCenter.default.addObserver(forName: UIWindow.didBecomeKeyNotification, object: window, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { if let self { WorkspaceMenus.focus(self) } }
    }
    titledScene = window?.windowScene
    if let config {
      titledScene?.title = config.title
      setMinimumWindowSize(config)
      sizeSmokeWindow(config)
      restoreWorkspace(config)
      applyColumns(config)
    }
    split.becomeFirstResponder()
    reportBounds()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    positionEdge()
    reportBounds()
  }

  public override func mountChildComponentView(_ childComponentView: UIView, index: Int) {
    reactChildren.insert(childComponentView, at: index)
    mountSlots()
  }

  public override func unmountChildComponentView(_ childComponentView: UIView, index: Int) {
    reactChildren.removeAll { $0 === childComponentView }
    childComponentView.removeFromSuperview()
    mountSlots()
  }

  private func mountSlots() {
    page.loadViewIfNeeded()
    inspector.loadViewIfNeeded()
    for (index, child) in reactChildren.prefix(2).enumerated() {
      let slot = index == 0 ? page.slot : inspector.slot
      if child.superview !== slot { slot.addSubview(child) }
    }
    reportBounds()
  }

  func configure(_ next: ShellConfiguration) {
    guard config != next else { return }
    let previous = config
    config = next
    split.canCloseTab = next.workspaceCommands.contains { $0.id == "command:tab:close" }
    sidebar.config = next
    split.labels = next.labels
    if next.workspaceCommands != previous?.workspaceCommands, window != nil {
      UIMainMenuSystem.shared.setNeedsRebuild()
    }
    split.overrideUserInterfaceStyle = next.scheme == "dark" ? .dark : .light
    split.view.tintColor = next.color("tint", fallback: .tintColor)
    // Continue the toolbar backdrop to the pane strips. Keep the page itself on its reading surface.
    page.view.backgroundColor = next.color("chrome", fallback: .systemBackground)
    page.slot.backgroundColor = next.color("background", fallback: .systemBackground)
    inspector.view.backgroundColor = .clear
    if next.metrics != previous?.metrics {
      let m = next.metrics
      split.minimumPrimaryColumnWidth = m["sidebarMin"] ?? UISplitViewController.automaticDimension
      split.maximumPrimaryColumnWidth = m["sidebarMax"] ?? UISplitViewController.automaticDimension
      split.preferredPrimaryColumnWidth = m["sidebarWidth"] ?? UISplitViewController.automaticDimension
      split.minimumInspectorColumnWidth = m["inspectorMin"] ?? UISplitViewController.automaticDimension
      split.maximumInspectorColumnWidth = m["inspectorMax"] ?? UISplitViewController.automaticDimension
      split.preferredInspectorColumnWidth = m["inspectorWidth"] ?? UISplitViewController.automaticDimension
      split.minimumSecondaryColumnWidth = m["contentMin"] ?? UISplitViewController.automaticDimension
    }
    titledScene?.title = next.title
    updateToolbar(next, previous: previous)
    if next.renameId != previous?.renameId {
      if let id = next.renameId { sidebar.beginRename("page:" + id) }
      else { _ = sidebar.cancelRename() }
    }
    if window != nil {
      setMinimumWindowSize(next)
      sizeSmokeWindow(next)
      restoreWorkspace(next)
      if previous?.sidebar != next.sidebar || previous?.inspector != next.inspector || previous?.layoutClass != next.layoutClass || previous?.compactVersion != next.compactVersion {
        applyColumns(next)
      }
    }
  }

  private func applyColumns(_ config: ShellConfiguration) {
    applying = true
    defer { applying = false }
    let inspectorOpen = config.inspector != "closed"
    if !inspectorOpen && split.viewController(for: .inspector) != nil {
      split.hide(.inspector)
    }
    if split.isCollapsed {
      if compactVersion != config.compactVersion {
        compactVersion = config.compactVersion
        if config.compactPage { split.show(.secondary) } else { split.show(.primary) }
      }
    } else {
      compactVersion = nil
      let behavior: UISplitViewController.SplitBehavior = config.layoutClass == "medium" || config.sidebar == "overlay" ? .overlay : .tile
      let display: UISplitViewController.DisplayMode =
        config.sidebar == "docked" ? .oneBesideSecondary : config.sidebar == "overlay" ? .oneOverSecondary : .secondaryOnly
      let collapsingSidebar = config.sidebar != "docked" && config.sidebar != "overlay"
      if collapsingSidebar && split.isShowing(.primary) { split.hide(.primary) }
      if split.preferredSplitBehavior != behavior { split.preferredSplitBehavior = behavior }
      if split.preferredDisplayMode != display { split.preferredDisplayMode = display }
      if !collapsingSidebar && !split.isShowing(.primary) { split.show(.primary) }
    }
    if inspectorOpen {
      if split.viewController(for: .inspector) == nil {
        split.setViewController(inspector, for: .inspector)
      }
      if !split.isShowing(.inspector) { split.show(.inspector) }
    }
  }

  private func restoreWorkspace(_ config: ShellConfiguration) {
    guard let session = window?.windowScene?.session, restoredAccount != config.sceneKey else { return }
    restoredAccount = config.sceneKey
    if let previous = WorkspaceSceneState.account(session), previous != config.sceneKey {
      WorkspaceSceneState.remove(from: session)
    }
    let saved = WorkspaceSceneState.snapshot(session, for: config.sceneKey)
    DispatchQueue.main.async { [weak self] in
      guard let self, self.config?.sceneKey == config.sceneKey else { return }
      var event: [String: Any] = ["action": "restoreWorkspace"]
      if let saved { event["text"] = saved }
      self.onShellEvent(event)
      self.storeSceneState(self.pendingSceneState)
    }
  }

  func storeSceneState(_ value: String?) {
    pendingSceneState = value
    guard let value, let account = restoredAccount, let session = window?.windowScene?.session else { return }
    WorkspaceSceneState.save(value, account: account, in: session)
  }

  private func updateToolbar(_ config: ShellConfiguration, previous: ShellConfiguration?) {
    let item = page.navigationItem
    item.style = .browser
    if let icon = config.icon, !icon.contains("/") && URL(string: icon)?.scheme == nil {
      item.attributedTitle = AttributedString(icon + " " + config.title)
    } else if let image = UIImage(systemName: config.symbol) {
      let title = NSMutableAttributedString(attachment: NSTextAttachment(image: image))
      title.append(NSAttributedString(string: " " + config.title))
      item.attributedTitle = try? AttributedString(title, including: \.uiKit)
    } else {
      item.attributedTitle = nil
      item.title = config.title
    }
    item.subtitle = config.subtitle.isEmpty ? nil : config.subtitle
    if !config.titleActions.isEmpty {
      item.titleMenuProvider = { [weak self] _ in makeMenu(config.titleActions) { self?.route($0) } }
    } else {
      item.titleMenuProvider = nil
    }
    item.largeTitleDisplayMode = .never
    item.hidesBackButton = true
    updateHistory(back, actions: config.backHistory, previousActions: previous?.backHistory, enabled: config.canBack, label: config.labels["back"] ?? "back")
    updateHistory(forward, actions: config.forwardHistory, previousActions: previous?.forwardHistory, enabled: config.canForward, label: config.labels["forward"] ?? "forward")
    // Rebuild groups only for changes to item membership, labels, or registered groups.
    // History actions and enabled states update above without replacing their buttons.
    guard previous?.sidebar != config.sidebar || previous?.sidebarButton != config.sidebarButton ||
          previous?.compactPage != config.compactPage || previous?.focus != config.focus ||
          previous?.labels != config.labels || previous?.toolbarGroups != config.toolbarGroups else { return }
    var leading: [UIBarButtonItem] = []
    updateEdge(config)
    if config.sidebarButton == "toolbar" {
      leading.append(button("sidebar", symbol: "sidebar.left", config: config))
    }
    if !config.focus {
      leading += [back, forward]
    }
    let trailing = config.focus ? [] : [button("inspector", symbol: "sidebar.right", config: config)]
    let groups = config.focus ? [] : config.toolbarGroups
    item.leadingItemGroups = (leading.isEmpty ? [] : [UIBarButtonItemGroup(barButtonItems: leading, representativeItem: nil)]) +
      groups.filter { $0.placement == "leading" }.map(makeToolbarGroup)
    item.trailingItemGroups = (trailing.isEmpty ? [] : [UIBarButtonItemGroup(barButtonItems: trailing, representativeItem: nil)]) +
      groups.filter { $0.placement == "trailing" }.map(makeToolbarGroup)
    inspector.navigationItem.title = config.labels["inspector"]
    inspector.navigationItem.rightBarButtonItem = button("inspector", symbol: "xmark", config: config)
  }

  private func updateEdge(_ config: ShellConfiguration) {
    edge.isHidden = config.sidebarButton == "toolbar" || (config.sidebar == "stack" && !config.compactPage)
    guard !edge.isHidden else { return }
    let expanded = config.sidebar == "docked" || config.sidebar == "overlay"
    var style = UIButton.Configuration.glass()
    style.contentInsets = .zero
    style.cornerStyle = .capsule
    style.image = UIImage(systemName: expanded ? "chevron.backward" : "chevron.forward",
                          withConfiguration: UIImage.SymbolConfiguration(textStyle: .footnote, scale: .small))
    style.baseForegroundColor = .secondaryLabel
    edge.configuration = style
    edge.overrideUserInterfaceStyle = split.overrideUserInterfaceStyle
    edge.accessibilityLabel = config.labels["sidebar"]
    edge.hitSize = config.metrics["rowHeight"] ?? 0
    positionEdge()
  }

  private func positionEdge() {
    guard !edge.isHidden, let config, let diameter = config.metrics["edgeDiameter"] else { return }
    let expanded = config.sidebar == "docked" || config.sidebar == "overlay"
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    let inset = diameter / 2
    let area = safeAreaLayoutGuide.layoutFrame
    var center = CGPoint(x: rtl ? area.maxX - inset : area.minX + inset, y: area.minY + edge.hitSize * 2)
    if expanded && sidebar.viewIfLoaded?.window != nil {
      center = sidebar.view.convert(sidebar.edgeAnchor, to: self)
    }
    center.y = min(max(center.y, area.minY + edge.hitSize), area.maxY - edge.hitSize)
    center.x = min(max(center.x, area.minX + inset), area.maxX - inset)
    edge.bounds = CGRect(x: 0, y: 0, width: diameter, height: diameter)
    edge.center = center
  }

  private func updateHistory(
    _ item: UIBarButtonItem, actions: [ShellAction], previousActions: [ShellAction]?, enabled: Bool, label: String
  ) {
    item.isEnabled = enabled
    if item.accessibilityLabel != label {
      item.title = label
      item.accessibilityLabel = label
    }
    if actions != previousActions {
      item.menu = actions.isEmpty ? nil : makeMenu(actions) { [weak self] in self?.route($0) }
    }
  }

  private func makeToolbarGroup(_ group: ShellToolbarGroup) -> UIBarButtonItemGroup {
    UIBarButtonItemGroup(barButtonItems: group.items.map { entry in
      let item = UIBarButtonItem(title: entry.title, image: UIImage(systemName: entry.symbol),
                                 primaryAction: UIAction { [weak self] _ in self?.route(entry.id) })
      item.isEnabled = entry.disabled != true
      return item
    }, representativeItem: nil)
  }

  private func button(_ action: String, symbol: String, config: ShellConfiguration) -> UIBarButtonItem {
    button(action, symbol: symbol, label: config.labels[action] ?? action)
  }

  private func button(_ action: String, symbol: String, label: String) -> UIBarButtonItem {
    let item = UIBarButtonItem(title: label, image: UIImage(systemName: symbol), primaryAction: UIAction { [weak self] _ in self?.route(action) })
    item.accessibilityLabel = label
    return item
  }

  private func route(_ action: String) {
    if action == "escape" && sidebar.cancelRename() {
      onShellEvent(["action": "renameCancel"])
      return
    }
    onShellEvent(["action": action])
  }

  private func setMinimumWindowSize(_ config: ShellConfiguration) {
    guard let width = config.metrics["windowMinWidth"], let height = config.metrics["windowMinHeight"],
          let restrictions = window?.windowScene?.sizeRestrictions else { return }
    // UIKit applies these limits during live window resizing.
    let minimum = CGSize(width: width, height: height)
    if restrictions.minimumSize != minimum { restrictions.minimumSize = minimum }
  }

  private func sizeSmokeWindow(_ config: ShellConfiguration) {
    #if targetEnvironment(simulator)
    guard !smokeSized, config.smokeWidth > 0, let window else { return }
    smokeSized = true
    let width = config.smokeWidth
    let medium = config.metrics["mediumBreakpoint"] ?? width
    DispatchQueue.main.async { [weak self, weak window] in
      guard let self, let window else { return }
      var frame = window.frame
      frame.size.width = width
      window.frame = frame
      self.split.traitOverrides.horizontalSizeClass = width < medium ? .compact : .regular
      window.layoutIfNeeded()
      self.reportBounds()
    }
    #endif
  }

  private func reportBounds() {
    guard window != nil, !pendingBounds else { return }
    pendingBounds = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.pendingBounds = false
      guard let window = self.window else { return }
      let page = self.page.slot.bounds
      let inspector = self.inspector.slot.bounds
      let compact = self.split.isCollapsed || self.split.traitCollection.horizontalSizeClass == .compact
      let values = [window.bounds.width, page.width, page.height, inspector.width, inspector.height, compact ? 1 : 0]
      guard values != self.lastBounds else { return }
      self.lastBounds = values
      self.onShellEvent(["action": "bounds", "width": window.bounds.width, "height": page.height, "text": String(Double(page.width)), "inspectorWidth": inspector.width, "inspectorHeight": inspector.height, "compact": compact])
    }
  }

  func splitViewController(_ svc: UISplitViewController, topColumnForCollapsingToProposedTopColumn proposed: UISplitViewController.Column) -> UISplitViewController.Column {
    config?.compactPage == true ? .secondary : .primary
  }

  func splitViewControllerDidCollapse(_ svc: UISplitViewController) {
    reportBounds()
  }

  func splitViewControllerDidExpand(_ svc: UISplitViewController) {
    reportBounds()
  }

  func splitViewController(_ svc: UISplitViewController, willChangeTo displayMode: UISplitViewController.DisplayMode) {
    reportBounds()
  }

  func splitViewController(_ svc: UISplitViewController, didShow column: UISplitViewController.Column) {
    if column == .primary {
      positionEdge()
      reportSidebarVisibility()
    }
  }

  func splitViewController(_ svc: UISplitViewController, didHide column: UISplitViewController.Column) {
    if column == .primary { reportSidebarVisibility() }
  }

  private func reportSidebarVisibility() {
    guard !applying, !pendingSidebarVisibility else { return }
    pendingSidebarVisibility = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.pendingSidebarVisibility = false
      guard let config = self.config else { return }
      let requested = config.sidebar == "docked" || config.sidebar == "overlay" || (config.sidebar == "stack" && !config.compactPage)
      let showing = self.split.isShowing(.primary)
      if requested != showing { self.onShellEvent(["action": "sidebarVisibility", "sidebar": showing]) }
    }
  }
}

extension ShellView {
  func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
    sidebar.dragSource(session) != nil && !split.isCollapsed
  }

  private func dropHalf(_ session: UIDropSession) -> (row: String, zone: String, frame: CGRect)? {
    guard let row = sidebar.dragSource(session), !split.isCollapsed, page.slot.window != nil else { return nil }
    var area = page.slot.convert(page.slot.bounds, to: self).intersection(bounds)
    if config?.sidebar == "overlay", let primary = sidebar.viewIfLoaded {
      let covered = primary.convert(primary.bounds, to: self).intersection(area)
      if !covered.isNull {
        if effectiveUserInterfaceLayoutDirection == .rightToLeft {
          area.size.width = covered.minX - area.minX
        } else {
          area.size.width = area.maxX - covered.maxX
          area.origin.x = covered.maxX
        }
      }
    }
    let point = session.location(in: self)
    guard !area.isEmpty, area.contains(point) else { return nil }
    let left = point.x < area.midX
    return (row, left ? "left" : "right", area.divided(atDistance: area.width / 2, from: left ? .minXEdge : .maxXEdge).slice)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
    guard let half = dropHalf(session), let config else {
      dropHighlight.removeFromSuperview()
      return UIDropProposal(operation: .cancel)
    }
    dropHighlight.frame = half.frame
    dropHighlight.backgroundColor = config.color("dropInside", fallback: .tertiarySystemFill)
    dropHighlight.layer.borderColor = config.color("dropLine", fallback: .tintColor).cgColor
    dropHighlight.layer.borderWidth = config.metrics["focusLine"] ?? 0
    dropLabel.text = config.labels["side"]
    dropLabel.textColor = config.color("label", fallback: .label)
    dropLabel.frame = dropHighlight.bounds
    if dropHighlight.superview == nil { addSubview(dropHighlight) }
    return UIDropProposal(operation: .copy)
  }

  func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
    dropHighlight.removeFromSuperview()
    guard let half = dropHalf(session) else { return }
    onShellEvent(["action": "paneDrop", "row": half.row, "zone": half.zone])
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) {
    dropHighlight.removeFromSuperview()
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) {
    dropHighlight.removeFromSuperview()
  }
}
