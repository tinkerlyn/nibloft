import ExpoModulesCore
import UIKit

final class SheetContentView: ExpoView {
  let onSheetCommand = EventDispatcher()
  var prefersLargeDetent = false
  var acceptsSubmit = false
  private weak var configuredSheet: UISheetPresentationController?

  override func didMoveToWindow() {
    super.didMoveToWindow()
    configureSheet()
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
        sheet.detents = [.medium(), .large()]
        sheet.selectedDetentIdentifier = prefersLargeDetent ? .large : .medium
        sheet.prefersGrabberVisible = true
        sheet.prefersScrollingExpandsWhenScrolledToEdge = true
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
  private lazy var primary = UIBarButtonItem(title: nil, style: .done, target: self, action: #selector(submitSheet))

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    let appearance = UINavigationBarAppearance()
    appearance.configureWithTransparentBackground()
    bar.standardAppearance = appearance
    bar.scrollEdgeAppearance = appearance
    item.leftBarButtonItem = cancel
    item.rightBarButtonItem = primary
    bar.items = [item]
    addSubview(bar)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    bar.frame = bounds
  }

  func setTitle(_ title: String) { item.title = title }
  func setCancel(_ title: String) { cancel.title = title }
  func setPrimary(_ title: String) { primary.title = title }
  func setCanSubmit(_ enabled: Bool) { primary.isEnabled = enabled }

  @objc private func closeSheet() { onSheetCommand(["command": "close"]) }
  @objc private func submitSheet() { onSheetCommand(["command": "submit"]) }
}
