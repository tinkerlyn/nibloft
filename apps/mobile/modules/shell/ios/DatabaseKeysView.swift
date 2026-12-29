import ExpoModulesCore
import UIKit

final class DatabaseKeysView: ExpoView {
  let onGridKey = EventDispatcher()
  var editing = false

  override var canBecomeFirstResponder: Bool { true }

  override var keyCommands: [UIKeyCommand]? {
    var keys: [(String, String, UIKeyModifierFlags)] = [
      ("tab", "\t", []),
      ("backtab", "\t", .shift),
      ("escape", UIKeyCommand.inputEscape, [])
    ]
    if !editing {
      keys += [
        ("up", UIKeyCommand.inputUpArrow, []),
        ("down", UIKeyCommand.inputDownArrow, []),
        ("left", UIKeyCommand.inputLeftArrow, []),
        ("right", UIKeyCommand.inputRightArrow, []),
        ("return", "\r", []),
        ("moveUp", UIKeyCommand.inputUpArrow, .alternate),
        ("moveDown", UIKeyCommand.inputDownArrow, .alternate)
      ]
    }
    return keys.map { name, input, flags in
      let key = UIKeyCommand(title: "", action: #selector(routeKey), input: input, modifierFlags: flags, propertyList: name)
      key.wantsPriorityOverSystemBehavior = true
      return key
    }
  }

  @objc private func routeKey(_ command: UIKeyCommand) {
    if let key = command.propertyList as? String { onGridKey(["key": key]) }
  }
}
