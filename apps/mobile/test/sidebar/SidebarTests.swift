import Foundation

@main
struct SidebarTests {
  static func main() {
    testIcons()
    testGrid()
    testPersistence()
    testCreation()
    testOptions()
  }

  static func testIcons() {
    for glyph in ["👩🏽‍💻", "🇭🇺", "1️⃣", "★", "A"] {
      precondition(SidebarIcon(glyph) == .glyph(glyph))
      precondition(SidebarIcon(String(repeating: glyph, count: 12)) == .glyph(glyph))
    }
    let data = URL(string: "data:image/png;base64,QQ==")!
    precondition(SidebarIcon(data.absoluteString) == .inline(data))
    precondition(SidebarIcon.isLocalImage(data))
    let mark = URL(fileURLWithPath: "/bundle/instance-logo.png")
    precondition(SidebarIcon.isLocalImage(mark))
    precondition(SidebarIcon(mark.absoluteString) == nil)
    for reference in ["https://example.test/a", "HtTpS://example.test/b", "http://example.test", "//example.test",
                      "/api/icons/id/image", "icon:id", "custom:id", "file://example.test/a", "data://host/a"] {
      precondition(SidebarIcon(reference) == nil)
      precondition(!SidebarIcon.isLocalImage(URL(string: reference)!))
    }
    for value in [nil, "", " https://example.test ", "https://[", "example.test", "icons/a"] {
      precondition(SidebarIcon(value) == nil)
    }
  }

  static func testGrid() {
    let ids = ["home", "reminders", "search", "capture", "timer"]
    let tiles = ids.enumerated().map { index, id in
      SidebarShortcut(id: id, kind: index < 2 ? "destination" : "tool", title: id, symbol: nil)
    }
    let columns = SidebarGrid.columns(width: 300, captionSize: 11)
    precondition(columns == 3)
    precondition(SidebarGrid.columns(width: 300, captionSize: 11, fullWidth: true) == 1)
    let move = SidebarGrid.moveEvent(source: "home", target: "capture")
    precondition(move["id"] == "home" && move["action"] == "move" && move["targetId"] == "capture")
    precondition(move["target"] == nil)
    precondition(SidebarGrid.columns(width: 260, captionSize: 11) == 3)
    precondition(SidebarGrid.columns(width: 200, captionSize: 11) == 2)
    precondition(SidebarGrid.columns(width: 300, captionSize: 24) == 1)
    let grid = SidebarGrid.lines(tiles, columns: columns)
    precondition(grid.map { $0.compactMap { $0?.id } } == [["home", "reminders"], ["search", "capture", "timer"]])
    for count in 1...3 {
      for mask in 0..<(1 << tiles.count) {
        var visible = tiles.indices.filter { mask & (1 << $0) != 0 }.map { tiles[$0] }
        for _ in 0...visible.count {
          let lines = SidebarGrid.lines(visible, columns: count)
          precondition(lines.allSatisfy { !$0.isEmpty && $0.count <= count })
          precondition(lines.flatMap { $0.compactMap { $0 } } == visible)
          if !visible.isEmpty { visible.append(visible.removeFirst()) }
        }
      }
    }
  }

  static func testPersistence() {
    let suite = "sidebar-tests-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    func reopen() -> SidebarPreferences { SidebarPreferences(defaults: UserDefaults(suiteName: suite)!) }

    let first = reopen()
    let second = reopen()
    precondition(!first.usesFullWidth("a"))
    first.setFullWidth(true, account: "a")
    first.setFullWidth(true, account: "b")
    precondition(second.usesFullWidth("a") && !second.usesFullWidth("c"))
    precondition(first.showsBrand("a"))
    first.setShowsBrand(false, account: "a")
    precondition(!second.showsBrand("a") && !reopen().showsBrand("a"))
    precondition(second.showsBrand("b"))
    second.setShowsBrand(false, account: "b")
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
    precondition(reopen().usesFullWidth("a") && !reopen().usesFullWidth("b"))
    precondition(!reopen().showsBrand("a") && reopen().showsBrand("b"))
    second.setShowsBrand(true, account: "a")
    precondition(reopen().showsBrand("a"))
    precondition(reopen().collapsed("b").isEmpty)
    precondition(reopen().collapsed("a") == ["space:2"])
    second.setCollapsed(false, space: "space:2", account: "a")
    precondition(reopen().collapsed("a").isEmpty)
  }

  static func testCreation() {
    let types = ["document", "file", "notebook", "whiteboard"]
    let newPage = ShellAction(id: "new", title: "New page")
    precondition(SidebarActions([newPage], types: types, pageMenu: true, template: true).creation ==
                 .menu(["emptyPage", "fromTemplate", "file", "notebook", "whiteboard"]))
    precondition(SidebarActions([newPage], types: ["document"], pageMenu: true).creation == .menu(["emptyPage"]))
    for id in ["new", "spaceNew"] {
      let command = ShellAction(id: id, title: id)
      let all = ["document", "file", "notebook", "whiteboard"]
      for mask in 0..<(1 << all.count) {
        let types = all.indices.filter { mask & (1 << $0) != 0 }.map { all[$0] }
        let actions = SidebarActions([command], types: types, isSection: id == "spaceNew")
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
    let space = SidebarActions([settings, add, importFiles], types: ["document"], isSection: true)
    precondition(space.more.isEmpty && space.command == add)
    precondition(space.voice == [settings, add])
    let readOnly = SidebarActions([settings], types: ["document"], isSection: true)
    precondition(readOnly.more.isEmpty && readOnly.creation == .hidden && readOnly.voice == [settings])
    let navigation = ["open", "newTab", "side", "copy"].map { ShellAction(id: $0, title: $0) }
    let child = ShellAction(id: "new", title: "New")
    let page = SidebarActions(navigation + [child, importFiles], types: ["document"])
    precondition(page.more == navigation + [importFiles])
    precondition(page.voice == navigation.dropFirst() + [child])
    let viewer = SidebarActions(navigation, types: ["document"])
    precondition(viewer.more == navigation && viewer.creation == .hidden)
  }
}
