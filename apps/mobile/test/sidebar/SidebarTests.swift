import Foundation

@main
struct SidebarTests {
  static func main() {
    testPersistence()
    testCreation()
    testOptions()
  }

  static func testPersistence() {
    let suite = "sidebar-tests-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    func reopen() -> SidebarPreferences { SidebarPreferences(defaults: UserDefaults(suiteName: suite)!) }

    let first = reopen()
    let second = reopen()
    precondition(first.collapsed("a").isEmpty)
    first.setCollapsed(true, space: "space:1", account: "a")
    precondition(reopen().collapsed("a") == ["space:1"])
    precondition(reopen().collapsed("b").isEmpty)
    second.setCollapsed(true, space: "space:2", account: "a")
    first.setCollapsed(true, space: "space:1", account: "b")
    first.setCollapsed(false, space: "space:1", account: "a")
    precondition(reopen().collapsed("a") == ["space:2"])
    precondition(reopen().collapsed("b") == ["space:1"])
    second.retain(["a"])
    precondition(reopen().collapsed("b").isEmpty)
    precondition(reopen().collapsed("a") == ["space:2"])
    second.setCollapsed(false, space: "space:2", account: "a")
    precondition(reopen().collapsed("a").isEmpty)
  }

  static func testCreation() {
    for id in ["new", "spaceNew"] {
      let command = ShellAction(id: id, title: id)
      let all = ["document", "file", "notebook", "whiteboard"]
      for mask in 0..<(1 << all.count) {
        let types = all.indices.filter { mask & (1 << $0) != 0 }.map { all[$0] }
        let actions = SidebarActions([command], types: types)
        if types.isEmpty { precondition(actions.creation == .hidden) }
        else if mask == 1 { precondition(actions.creation == .document) }
        else { precondition(actions.creation == .menu(types)) }
        precondition(SidebarActions([], types: types).creation == .hidden)
        let disabled = ShellAction(id: id, title: id, reason: "Unavailable")
        precondition(SidebarActions([disabled], types: types).creation == .hidden)
      }
    }
  }

  static func testOptions() {
    let settings = ShellAction(id: "spaceSettings", title: "Settings")
    let importFiles = ShellAction(id: "importFiles", title: "Import", reason: "Offline")
    let add = ShellAction(id: "spaceNew", title: "New")
    let space = SidebarActions([settings, add, importFiles], types: ["document"])
    precondition(space.more == [settings, importFiles])
    precondition(space.command == add)
    let navigation = ["open", "newTab", "side", "copy"].map { ShellAction(id: $0, title: $0) }
    let child = ShellAction(id: "new", title: "New")
    precondition(SidebarActions(navigation + [child], types: ["document"]).more == navigation)
    let viewer = SidebarActions(navigation, types: ["document"])
    precondition(viewer.more == navigation && viewer.creation == .hidden)
  }
}
