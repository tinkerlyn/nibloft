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

  // Swiped down, the sheet is closed for React too. Beside the page UIKit also hides it while the window changes size.
  for (app, expected) in [(narrow.app, 1), (wide.app, 0)] {
    var hidden = 0
    app.shell.onShellEvent.handler = { if $0["action"] as? String == "inspectorHidden" { hidden += 1 } }
    guard let split = app.root.children.compactMap({ $0 as? UISplitViewController }).first else { continue }
    app.shell.splitViewController(split, didHide: .inspector)
    if hidden != expected { failures.append("inspector, hidden by UIKit: \(hidden) events, not \(expected)") }
  }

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
