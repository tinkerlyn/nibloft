import ExpoModulesCore
import UIKit

final class TaskKeysView: ExpoView {
  let onTaskKey = EventDispatcher()
  override var canBecomeFirstResponder: Bool { true }

  override var keyCommands: [UIKeyCommand]? {
    [
      (UIKeyCommand.inputUpArrow, "previous"),
      (UIKeyCommand.inputDownArrow, "next"),
      (" ", "toggle"),
      ("\r", "open")
    ].map { input, key in
      let command = UIKeyCommand(title: "", action: #selector(route), input: input, propertyList: key)
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }

  @objc private func route(_ command: UIKeyCommand) {
    if let key = command.propertyList as? String { onTaskKey(["key": key]) }
  }
}
