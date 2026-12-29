import ExpoModulesCore
import UIKit

final class SheetContentView: ExpoView {
  let onSheetCommand = EventDispatcher()
  var prefersLargeDetent = false
  var acceptsSubmit = false
  /// "mediumLarge" (default), "large", or "form" (leave the form sheet's own size).
  var detents = "mediumLarge"
  /// Swiping down doesn't dismiss: the sheet has unsaved input and asks first (Cancel still works).
  var modalInPresentation = false {
    didSet { presentingController?.isModalInPresentation = modalInPresentation }
  }
  /// The content is dragging something of its own: the sheet doesn't take the touch over to be pulled down itself.
  var holdsStill = false {
    didSet { if holdsStill != oldValue { updatePulling() } }
  }
  /// The sheet's own recognizers that `holdsStill` turned off.
  private var stilled: [UIGestureRecognizer] = []
  private weak var configuredSheet: UISheetPresentationController?
  private weak var presentingController: UIViewController?

  override func didMoveToWindow() {
    super.didMoveToWindow()
    configureSheet()
    updatePulling()
  }

  /// The sheet is moved by pan recognizers on the views around the content.
  private func updatePulling() {
    stilled.forEach { $0.isEnabled = true }
    stilled = []
    guard holdsStill, window != nil else { return }
    var view = superview
    while let current = view, !(current is UIWindow) {
      stilled += (current.gestureRecognizers ?? []).filter { $0 is UIPanGestureRecognizer && $0.isEnabled }
      view = current.superview
    }
    stilled.forEach { $0.isEnabled = false }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    configureSheet()
  }

  private func configureSheet() {
    guard window != nil else { return }
    var responder: UIResponder? = self
    while let current = responder {
      if let controller = current as? UIViewController, let sheet = controller.sheetPresentationController {
        guard sheet !== configuredSheet else { return }
        configuredSheet = sheet
        presentingController = controller
        controller.isModalInPresentation = modalInPresentation
        switch detents {
        case "form":
          sheet.prefersGrabberVisible = false
        case "large":
          sheet.detents = [.large()]
          sheet.selectedDetentIdentifier = .large
          sheet.prefersGrabberVisible = false
        default:
          sheet.detents = [.medium(), .large()]
          sheet.selectedDetentIdentifier = prefersLargeDetent ? .large : .medium
          sheet.prefersGrabberVisible = true
          sheet.prefersScrollingExpandsWhenScrolledToEdge = true
        }
        return
      }
      responder = current.next
    }
  }

  override var keyCommands: [UIKeyCommand]? {
    let close = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(closeSheet))
    close.wantsPriorityOverSystemBehavior = true
    if !acceptsSubmit { return [close] }
    let add = UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(submitSheet))
    add.wantsPriorityOverSystemBehavior = true
    return [close, add]
  }

  @objc private func closeSheet() { onSheetCommand(["command": "close"]) }
  @objc private func submitSheet() { onSheetCommand(["command": "submit"]) }
}

final class SheetBarView: ExpoView {
  let onSheetCommand = EventDispatcher()
  private let bar = UINavigationBar()
  private let item = UINavigationItem()
  private lazy var cancel = UIBarButtonItem(title: nil, style: .plain, target: self, action: #selector(closeSheet))
  private lazy var primary = UIBarButtonItem(title: nil, style: .prominent, target: self, action: #selector(submitSheet))
  private var cancelTitle = ""
  private var primaryTitle = ""
  /// "cancel" (a text button, leading), "close" (the system ✕, trailing when there is no primary action), or "back".
  private var leading = "cancel"

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    let appearance = UINavigationBarAppearance()
    appearance.configureWithTransparentBackground()
    bar.standardAppearance = appearance
    bar.scrollEdgeAppearance = appearance
    item.leftBarButtonItem = cancel
    item.rightBarButtonItem = primary
    item.largeTitleDisplayMode = .never
    bar.items = [item]
    addSubview(bar)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    bar.frame = bounds
  }

  func setTitle(_ title: String) { item.title = title }
  func setCancel(_ title: String) {
    cancelTitle = title
    updateItems()
  }
  func setPrimary(_ title: String) {
    primaryTitle = title
    updateItems()
  }
  func setLeading(_ value: String) {
    leading = value
    updateItems()
  }
  func setCanSubmit(_ enabled: Bool) { primary.isEnabled = enabled }

  private func updateItems() {
    primary.title = primaryTitle
    let trailing = primaryTitle.isEmpty ? nil : primary
    switch leading {
    case "close":
      let close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.closeSheet() })
      close.accessibilityLabel = cancelTitle
      item.leftBarButtonItem = trailing == nil ? nil : close
      item.rightBarButtonItem = trailing ?? close
    case "back":
      let back = UIBarButtonItem(image: UIImage(systemName: "chevron.backward"), primaryAction: UIAction { [weak self] _ in self?.closeSheet() })
      back.accessibilityLabel = cancelTitle
      item.leftBarButtonItem = back
      item.rightBarButtonItem = trailing
    default:
      cancel.title = cancelTitle
      item.leftBarButtonItem = cancel
      item.rightBarButtonItem = trailing
    }
  }

  @objc private func closeSheet() { onSheetCommand(["command": "close"]) }
  @objc private func submitSheet() { onSheetCommand(["command": "submit"]) }
}
