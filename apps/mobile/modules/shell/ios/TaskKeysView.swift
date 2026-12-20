import ExpoModulesCore
import UIKit

final class TaskKeysView: ExpoView {
  let onTaskKey = EventDispatcher()
  /// Only the arrow keys: Space and Return stay with whatever has the keyboard focus (a settings list).
  var arrowsOnly = false
  override var canBecomeFirstResponder: Bool { true }

  override var keyCommands: [UIKeyCommand]? {
    ([
      (UIKeyCommand.inputUpArrow, "previous"),
      (UIKeyCommand.inputDownArrow, "next"),
      (" ", "toggle"),
      ("\r", "open"),
      ("d", "date"),
      ("a", "assignees")
    ] as [(String, String)]).filter { !arrowsOnly || $0.1 == "previous" || $0.1 == "next" }.map { input, key in
      let command = UIKeyCommand(title: "", action: #selector(route), input: input, propertyList: key)
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }

  @objc private func route(_ command: UIKeyCommand) {
    if let key = command.propertyList as? String { onTaskKey(["key": key]) }
  }
}
