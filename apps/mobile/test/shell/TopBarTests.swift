import UIKit

// Drives ShellView in a window that changes its width and size class, as an iPad window does when it is narrowed
// beside another app and widened again. Only a real split view collapses that way. Prints "ok" or what failed.

func spin() { RunLoop.main.run(until: Date().addingTimeInterval(0.5)) }

var failures: [String] = []

struct Page {
  let name: String
  let symbol: String
  let toolbar: String
}

let document = Page(name: "Field notes", symbol: "doc.text", toolbar: "[]")
let item = Page(
  name: "Database item",
  symbol: "tablecells",
  toolbar: #"[{"placement":"trailing","items":[{"id":"toolbar:item","title":"Item options","symbol":"ellipsis.circle"}]}]"#
)

func configuration(_ page: Page, compactPage: Bool, compactVersion: Int, inspector: Bool = false) -> ShellConfiguration {
  let json = """
  {"sidebar":"docked","inspector":"\(inspector ? "column" : "closed")","layoutClass":"wide","sceneKey":"test","workspaceCommands":[],"createTypes":[],
  "rowTypes":[],"toolbarGroups":\(page.toolbar),"title":"\(page.name)","subtitle":"","symbol":"\(page.symbol)",
  "canBack":true,"canForward":true,"compactPage":\(compactPage),"compactVersion":\(compactVersion),"smokeWidth":0,
  "focus":false,"scheme":"light","titleActions":[],"backHistory":[],"forwardHistory":[],
  "labels":{"back":"Back","forward":"Forward","sidebar":"Sidebar","inspector":"Inspector"},"colors":{},"metrics":{}}
  """
  return try! JSONDecoder().decode(ShellConfiguration.self, from: Data(json.utf8))
}

/// The navigation bars a person can see in the window.
func visibleBars(in view: UIView) -> [UINavigationBar] {
  if view.isHidden || view.alpha == 0 { return [] }
  if let bar = view as? UINavigationBar { return bar.bounds.height > 0 ? [bar] : [] }
  return view.subviews.flatMap(visibleBars)
}

func labels(_ groups: [UIBarButtonItemGroup]) -> [String] {
  groups.flatMap(\.barButtonItems).map { $0.accessibilityLabel ?? $0.title ?? "" }
}

final class Harness {
  let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1180, height: 820))
  let shell = ShellView(appContext: nil)
  let root = UIViewController()
  private var version = 1

  init(showing page: Page) {
    window.rootViewController = root
    window.traitOverrides.horizontalSizeClass = .regular
    window.isHidden = false
    shell.frame = root.view.bounds
    shell.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    root.view.addSubview(shell)
    shell.configure(configuration(page, compactPage: true, compactVersion: version))
    spin()
  }

  /// Navigation in the app: a new compact version says which column a narrow window shows.
  func open(_ page: Page, compactPage: Bool = true, inspector: Bool = false) {
    version += 1
    shell.configure(configuration(page, compactPage: compactPage, compactVersion: version, inspector: inspector))
    spin()
  }

  func resize(width: CGFloat, height: CGFloat, step: String) {
    window.frame.size = CGSize(width: width, height: height)
    window.traitOverrides.horizontalSizeClass = width < 600 ? .compact : .regular
    window.layoutIfNeeded()
    spin()
    // Without this, a split view that never collapsed would pass every check.
    let split = root.children.compactMap { $0 as? UISplitViewController }.first
    if split?.isCollapsed != (width < 600) { failures.append("\(step): the split view did not follow the width") }
  }

  func expectBar(_ page: Page, _ step: String) {
    guard let top = visibleBars(in: window).compactMap(\.topItem).first(where: { labels($0.leadingItemGroups).contains("Back") }) else {
      failures.append("\(step): no top bar")
      return
    }
    let leading = labels(top.leadingItemGroups), trailing = labels(top.trailingItemGroups)
    let actions = ["Inspector"] + (page.toolbar == "[]" ? [] : ["Item options"])
    if leading != ["Sidebar", "Back", "Forward"] || trailing != actions {
      failures.append("\(step): the bar has \(leading) and \(trailing)")
    }
    if top.leadingItemGroups.flatMap(\.barButtonItems).contains(where: { !$0.isEnabled }) {
      failures.append("\(step): a leading button is disabled")
    }
  }

  /// Wide, narrow and wide again, twice: the first narrowing after a page opens is not like the later ones.
  func cycle(_ page: Page, width: CGFloat, height: CGFloat) {
    let orientation = width > height ? "landscape" : "portrait"
    resize(width: width, height: height, step: "\(page.name), \(orientation), start")
    expectBar(page, "\(page.name), \(orientation), start")
    for round in 1...2 {
      for (next, state) in [(CGFloat(375), "narrow"), (width, "wide")] {
        let step = "\(page.name), \(orientation), \(state) \(round)"
        resize(width: next, height: height, step: step)
        expectBar(page, step)
      }
    }
  }
}

func run() {
  UIView.setAnimationsEnabled(false)
  let app = Harness(showing: document)
  app.cycle(document, width: 1180, height: 820)
  app.cycle(document, width: 820, height: 1180)
  app.open(item)
  app.cycle(item, width: 1180, height: 820)
  app.cycle(item, width: 820, height: 1180)

  // A narrow window showing the sidebar has no bar by design. Opening a page from it brings the bar.
  app.resize(width: 1180, height: 820, step: "before the sidebar")
  app.open(document, compactPage: false)
  app.resize(width: 375, height: 820, step: "sidebar, narrow")
  if !visibleBars(in: app.window).isEmpty { failures.append("sidebar, narrow: a bar is over the sidebar") }
  app.open(document)
  app.expectBar(document, "page from the sidebar, narrow")
  app.resize(width: 1180, height: 820, step: "page from the sidebar, wide")
  app.expectBar(document, "page from the sidebar, wide")
  failures += checkInspector()
}

final class Delegate: UIResponder, UIApplicationDelegate {
  func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    DispatchQueue.main.async {
      run()
      print(failures.isEmpty ? "ok" : failures.joined(separator: "\n"))
      fflush(stdout)
      exit(0)
    }
    return true
  }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(Delegate.self))
