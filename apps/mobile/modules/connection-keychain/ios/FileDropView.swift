import ExpoModulesCore
import UIKit

/// Takes files that are dragged here from another app and shows where they go. Drags of this app's own pages are not files.
final class FileDropView: ExpoView, UIDropInteractionDelegate {
  let onFiles = EventDispatcher()
  private let mark = UIView()
  var enabled = true

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    mark.isUserInteractionEnabled = false
    mark.isHidden = true
    mark.layer.cornerRadius = 10
    mark.layer.borderWidth = 2
    addInteraction(UIDropInteraction(delegate: self))
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    mark.frame = bounds
  }

  private func show(_ over: Bool) {
    if over {
      mark.backgroundColor = tintColor.withAlphaComponent(0.08)
      mark.layer.borderColor = tintColor.withAlphaComponent(0.6).cgColor
      if mark.superview == nil { addSubview(mark) }
      bringSubviewToFront(mark)
      mark.frame = bounds
    }
    mark.isHidden = !over
  }

  func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
    enabled && session.localDragSession == nil && session.items.contains { DroppedFiles.type(of: $0.itemProvider) != nil }
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
    UIDropProposal(operation: enabled ? .copy : .cancel)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: UIDropSession) { show(enabled) }
  func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) { show(false) }
  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) { show(false) }

  func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
    show(false)
    guard enabled else { return }
    DroppedFiles.receive(session.items.map(\.itemProvider)) { [weak self] files, failed in
      self?.onFiles(["files": files, "failed": failed])
    }
  }
}
