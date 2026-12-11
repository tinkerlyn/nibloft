import UIKit

struct WorkspaceCommand: Decodable, Equatable {
  let id: String
  let title: String
  let input: String
  let modifiers: [String]
  let menu: String
  let destructive: Bool?

  var flags: UIKeyModifierFlags {
    var flags: UIKeyModifierFlags = []
    if modifiers.contains("command") { flags.insert(.command) }
    if modifiers.contains("shift") { flags.insert(.shift) }
    if modifiers.contains("alternate") { flags.insert(.alternate) }
    return flags
  }

  func keyCommand(_ action: Selector) -> UIKeyCommand {
    let attributes: UIMenuElement.Attributes = destructive == true ? .destructive : []
    // Keep UIKit text-editing commands ahead of workspace shortcuts.
    return UIKeyCommand(title: title, action: action, input: input, modifierFlags: flags, propertyList: id, attributes: attributes)
  }
}

@MainActor
enum WorkspaceMenus {
  private static var installed = false
  private static weak var focusedShell: ShellView?
  private static let shells = NSHashTable<ShellView>.weakObjects()

  static func connect(_ shell: ShellView) {
    shells.add(shell)
    if !installed {
      installed = true
      let configuration = UIMainMenuSystem.Configuration()
      configuration.documentPreference = .removed
      // iPadOS supplies New Window and Close in its window controls.
      configuration.newScenePreference = .removed
      // The main menu is app-wide. Resolve its commands against the scene with the key window.
      UIMainMenuSystem.shared.setBuildConfiguration(configuration) { builder in
        guard let shell = activeShell else { return }
        let commands = shell.workspaceCommands
        for (parent, name) in [(UIMenu.Identifier.file, "file"), (.window, "window")] {
          if parent == .file && commands.contains(where: { $0.id == "command:tab:close" }) { builder.remove(menu: .close) }
          let items = commands.filter { $0.menu == name }.map { $0.keyCommand(ShellView.workspaceCommandSelector) }
          if !items.isEmpty {
            builder.insertChild(UIMenu(options: .displayInline, children: items), atStartOfMenu: parent)
          }
        }
        for menu in ["go", "page"] {
          let items = commands.filter { $0.menu == menu }.map { $0.keyCommand(ShellView.workspaceCommandSelector) }
          if !items.isEmpty, let title = shell.workspaceMenuTitle(menu) {
            builder.insertSibling(UIMenu(title: title, identifier: .init("com.nibloft." + menu), children: items), beforeMenu: .window)
          }
        }
      }
    }
    if shell.window?.isKeyWindow == true { focus(shell) }
  }

  static func focus(_ shell: ShellView) {
    focusedShell = shell
    UIMainMenuSystem.shared.setNeedsRebuild()
  }

  private static var activeShell: ShellView? {
    if focusedShell?.window?.isKeyWindow == true { return focusedShell }
    return shells.allObjects.first(where: { $0.window?.isKeyWindow == true && $0.window?.windowScene?.activationState == .foregroundActive })
      ?? shells.allObjects.first(where: { $0.window?.isKeyWindow == true })
  }

  static func disconnect(_ shell: ShellView) {
    shells.remove(shell)
    if focusedShell === shell { focusedShell = nil }
    UIMainMenuSystem.shared.setNeedsRebuild()
  }
}
