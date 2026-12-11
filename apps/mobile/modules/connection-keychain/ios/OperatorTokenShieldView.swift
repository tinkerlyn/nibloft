import ExpoModulesCore
import UIKit

final class OperatorTokenShieldView: ExpoView {
  private let shield = OperatorTokenShield()

  override func didMoveToWindow() {
    super.didMoveToWindow()
    shield.attach(to: window)
  }
}
