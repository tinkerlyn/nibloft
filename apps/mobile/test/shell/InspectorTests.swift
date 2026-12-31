import UIKit

// In a narrow window UIKit shows the inspector as a sheet, outside React Native's root view. Wherever it is, exactly one
// recognizer must hear a touch on its content: with none its buttons are dead, with two each tap counts twice. A touch
// can't be made here, so this looks for the touched view as UIKit does and counts the recognizers above it.
func checkInspector() -> [String] {
  var failures: [String] = []

  func start() -> (app: Harness, content: UIView) {
    let app = Harness(showing: document)
    // React Native's root view has one.
    RCTSurfaceTouchHandler().attach(to: app.root.view)
    let content = UIView()
    app.shell.mountChildComponentView(UIView(), index: 0)
    app.shell.mountChildComponentView(content, index: 1)
    return (app, content)
  }

  func expectOneListener(_ content: UIView, inShell: Bool, _ step: String) {
    if content.window == nil { failures.append("\(step): the inspector is not on screen") }
    if (sequence(first: content, next: \.superview).contains { $0 is ShellView }) != inShell {
      failures.append("\(step): the inspector is in the wrong place")
    }
    // UIKit looks for the touched view before it picks the recognizers.
    _ = content.superview?.hitTest(.zero, with: nil)
    let listeners = sequence(first: content, next: \.superview).flatMap { $0.gestureRecognizers ?? [] }
      .filter { $0 is RCTSurfaceTouchHandler && $0.isEnabled }
    if listeners.count != 1 { failures.append("\(step): \(listeners.count) recognizers hear a touch") }
  }

  let wide = start()
  wide.app.open(document, inspector: true)
  expectOneListener(wide.content, inShell: true, "inspector, wide")

  // The first opening since the app started, in a window that is narrow already.
  let narrow = start()
  narrow.app.resize(width: 375, height: 820, step: "inspector, narrow")
  narrow.app.open(document, inspector: true)
  let split = narrow.app.root.children.compactMap { $0 as? UISplitViewController }.first
  guard let split, let sheet = split.presentedViewController, narrow.content.isDescendant(of: sheet.view) else {
    return failures + ["inspector, narrow: no sheet opened"]
  }
  // This process has no window on the Mac's screen, so UIKit prepares the sheet but never puts it into the window.
  narrow.app.window.addSubview(sheet.view)
  expectOneListener(narrow.content, inShell: false, "inspector, narrow")

  // Swiped down, or closed with a tap on the page beside it, the inspector is closed for React too. Beside the page
  // UIKit also hides it for a moment while the window changes size: then it is there again, or narrower than before.
  func expectHidden(_ app: Harness, _ expected: Int, _ step: String, _ hide: (UISplitViewController) -> Void) {
    var hidden = 0
    app.shell.onShellEvent.handler = { if $0["action"] as? String == "inspectorHidden" { hidden += 1 } }
    guard let split = app.root.children.compactMap({ $0 as? UISplitViewController }).first else { return }
    hide(split)
    spin()
    if hidden != expected { failures.append("inspector, \(step): \(hidden) events, not \(expected)") }
  }
  expectHidden(narrow.app, 1, "swiped down") { narrow.app.shell.splitViewController($0, didHide: .inspector) }
  expectHidden(wide.app, 0, "hidden for a moment") { wide.app.shell.splitViewController($0, didHide: .inspector) }
  expectHidden(wide.app, 0, "hidden while the window changes size") {
    $0.hide(.inspector)
    wide.app.shell.splitViewController($0, didHide: .inspector)
    wide.app.resize(width: 900, height: 820, step: "inspector, smaller window")
  }
  wide.app.open(document)
  wide.app.open(document, inspector: true)
  expectHidden(wide.app, 1, "closed beside the page") {
    $0.hide(.inspector)
    wide.app.shell.splitViewController($0, didHide: .inspector)
  }

  // No second sheet opens beside the inspector's: a shortcut for the page closes it first. Beside the page it may stay.
  func expectShortcut(_ id: String, inspector: Bool, narrow: Bool, _ expected: [String]) {
    let app = start().app
    if narrow { app.resize(width: 375, height: 820, step: "shortcut, narrow") }
    app.open(document, inspector: inspector)
    var events: [String] = []
    app.shell.onShellEvent.handler = {
      if let action = $0["action"] as? String, action == "inspectorHidden" || action == id { events.append(action) }
    }
    let split = app.root.children.compactMap { $0 as? UISplitViewController }.first
    let key = UIKeyCommand(title: "", action: NSSelectorFromString("routeKey:"), input: "k", modifierFlags: .command, propertyList: id)
    split?.perform(key.action!, with: key)
    spin()
    if events != expected { failures.append("shortcut \(id), inspector \(inspector), narrow \(narrow): \(events), not \(expected)") }
  }
  expectShortcut("capture", inspector: true, narrow: true, ["inspectorHidden", "capture"])
  expectShortcut("inspector", inspector: true, narrow: true, ["inspector"])
  expectShortcut("escape", inspector: true, narrow: true, ["escape"])
  expectShortcut("capture", inspector: false, narrow: true, ["capture"])
  expectShortcut("capture", inspector: true, narrow: false, ["capture"])

  // Somebody writes in the sheet: UIKit asks upwards from the field who takes a command of the menu bar, and doesn't get
  // from the sheet to the split view. The column passes it on then.
  func expectMenu(narrow: Bool) {
    let step = "menu, \(narrow ? "narrow" : "wide")"
    let (app, content) = start()
    if narrow { app.resize(width: 375, height: 820, step: step) }
    app.open(document, inspector: true)
    let route = NSSelectorFromString("routeKey:")
    var events: [String] = []
    app.shell.onShellEvent.handler = { if let action = $0["action"] as? String, action == "back" { events.append(action) } }
    let taker = sequence(first: content as UIResponder, next: \.next).first { $0.canPerformAction(route, withSender: nil) }
    if narrow, taker is UISplitViewController { failures.append("\(step): only the split view takes it, which UIKit doesn't reach") }
    taker?.perform(route, with: UIKeyCommand(title: "", action: route, input: "[", modifierFlags: .command, propertyList: "back"))
    spin()
    if events != ["back"] { failures.append("\(step): \(events)") }
  }
  expectMenu(narrow: true)
  expectMenu(narrow: false)

  // The window is made wide and narrow again: UIKit moves the column from the sheet to the split view and back.
  guard let column = narrow.content.superview?.superview else { return failures + ["inspector, narrow: no column"] }
  for round in 1...2 {
    narrow.app.shell.addSubview(column)
    expectOneListener(narrow.content, inShell: true, "inspector, wide again \(round)")
    sheet.view.addSubview(column)
    expectOneListener(narrow.content, inShell: false, "inspector, narrow again \(round)")
  }
  return failures
}
