import ExpoModulesCore
import UIKit

/// The shell reparents React children into UIKit safe-area slots. Track the
/// docked keyboard in the panel's own coordinates, also in a standalone sheet.
final class DiscussionViewport: ExpoView {
  let onKeyboardInset = EventDispatcher()
  private let covered = UIView()
  private var lastInset: CGFloat = 0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    // Both hosts already respect the safe area. When dismissed the inset is zero.
    keyboardLayoutGuide.usesBottomSafeArea = false
    // Keep an Auto Layout participant so guide-only moves trigger layout even
    // when the React frame is unchanged. Yoga owns the actual content.
    covered.isUserInteractionEnabled = false
    covered.translatesAutoresizingMaskIntoConstraints = false
    addSubview(covered)
    NSLayoutConstraint.activate([
      covered.topAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
      covered.bottomAnchor.constraint(equalTo: bottomAnchor),
      covered.leadingAnchor.constraint(equalTo: leadingAnchor),
      covered.trailingAnchor.constraint(equalTo: trailingAnchor)
    ])
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard window != nil else { return }
    let inset = bounds.intersection(covered.frame).height
    guard inset != lastInset else { return }
    lastInset = inset
    onKeyboardInset(["bottom": inset])
  }
}
