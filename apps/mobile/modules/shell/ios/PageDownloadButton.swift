import UIKit

struct PageDownloadAction: Decodable, Equatable {
  let token: String
  let symbol: String
  let checked: Bool
  let label: String
  let value: String
  let hint: String?
  let manage: String
}

/// Keep the same native bar item while progress and permission snapshots change.
/// UIKit handles Dynamic Type, the large content viewer and the long-press menu.
@MainActor
final class PageDownloadButton {
  let item = UIBarButtonItem()
  private var current: PageDownloadAction?

  func update(_ next: PageDownloadAction?, send: @escaping (String, String) -> Void) {
    guard next != current else { return }
    let previous = current
    current = next
    guard let next else {
      item.isEnabled = false
      item.primaryAction = nil
      item.menu = nil
      item.title = nil
      item.image = nil
      item.tintColor = nil
      item.accessibilityLabel = nil
      item.accessibilityValue = nil
      item.accessibilityHint = nil
      return
    }
    let token = next.token
    if previous?.token != token {
      item.primaryAction = UIAction { [weak self] _ in
        guard self?.current?.token == token else { return }
        send("pageDownload", token)
      }
    }
    item.isEnabled = true
    item.width = 44
    item.title = next.label
    item.image = UIImage(systemName: next.symbol, withConfiguration: UIImage.SymbolConfiguration(textStyle: .body))
    item.tintColor = next.checked ? .systemGreen : .secondaryLabel
    item.accessibilityIdentifier = "pageDownload"
    item.accessibilityLabel = next.label
    item.accessibilityValue = next.value
    item.accessibilityHint = next.hint
    let details = [next.value, next.hint].compactMap { $0 }.joined(separator: "\n")
    item.menu = UIMenu(title: details, children: [
      UIAction(title: next.manage, image: UIImage(systemName: "gearshape")) { [weak self] _ in
        guard self?.current?.token == token else { return }
        send("manageDownload", token)
      }
    ])
  }
}
