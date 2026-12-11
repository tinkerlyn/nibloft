import UIKit

/// UIKit installs the cover synchronously before taking an inactive window snapshot.
final class OperatorTokenShield: NSObject {
  private weak var window: UIWindow?
  private let cover = UIView()

  override init() {
    super.init()
    cover.backgroundColor = .systemBackground
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    cover.accessibilityViewIsModal = true
    let events = NotificationCenter.default
    events.addObserver(self, selector: #selector(resign), name: UIApplication.willResignActiveNotification, object: nil)
    events.addObserver(self, selector: #selector(activate), name: UIApplication.didBecomeActiveNotification, object: nil)
    events.addObserver(self, selector: #selector(sceneResigned), name: UIScene.willDeactivateNotification, object: nil)
    events.addObserver(self, selector: #selector(sceneActivated), name: UIScene.didActivateNotification, object: nil)
  }

  func attach(to window: UIWindow?) {
    cover.removeFromSuperview()
    self.window = window
    if window?.windowScene?.activationState != .foregroundActive || UIApplication.shared.applicationState != .active { resign() }
  }

  @objc private func resign() {
    guard let window else { return }
    cover.frame = window.bounds
    window.addSubview(cover)
  }

  @objc private func activate() {
    if window?.windowScene?.activationState == .foregroundActive { cover.removeFromSuperview() }
  }

  @objc private func sceneResigned(_ event: Notification) {
    if window?.windowScene === event.object as? UIWindowScene { resign() }
  }

  @objc private func sceneActivated(_ event: Notification) {
    if window?.windowScene === event.object as? UIWindowScene && UIApplication.shared.applicationState == .active { activate() }
  }
}
