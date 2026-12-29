import ExpoModulesCore
import UIKit

public final class NibloftShellModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftShell")

    AsyncFunction("copyLink") { (url: String) in
      UIPasteboard.general.url = URL(string: url)
    }.runOnQueue(.main)

    AsyncFunction("copyText") { (text: String) in
      UIPasteboard.general.string = text
    }.runOnQueue(.main)

    Function("textScales") { () -> [String: Double] in
      let styles: [(String, UIFont.TextStyle)] = [
        ("headline", .headline), ("subheadline", .subheadline), ("footnote", .footnote), ("title3", .title3)
      ]
      return Dictionary(uniqueKeysWithValues: styles.map { key, style in
        (key, Double(UIFontMetrics(forTextStyle: style).scaledValue(for: 1)))
      })
    }

    Function("smokeWidth") {
      #if targetEnvironment(simulator)
      let prefix = "--nibloft-r03-width="
      if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix(prefix) }),
         let width = Int(arg.dropFirst(prefix.count)), width > 0 {
        return width
      }
      #endif
      return 0
    }

    AsyncFunction("openWindow") { (account: String) in
      MainActor.assumeIsolated { WorkspaceSceneState.openWindow(account: account) }
    }.runOnQueue(.main)

    Function("showsSidebarBrand") { (account: String) -> Bool in
      SidebarPreferences().showsBrand(account)
    }

    Function("setShowsSidebarBrand") { (account: String, show: Bool) in
      SidebarPreferences().setShowsBrand(show, account: account)
    }

    Function("usesFullWidthSidebarShortcuts") { (account: String) -> Bool in
      SidebarPreferences().usesFullWidth(account)
    }

    Function("setFullWidthSidebarShortcuts") { (account: String, fullWidth: Bool) in
      SidebarPreferences().setFullWidth(fullWidth, account: account)
    }

    Function("collapsedSpaces") { (account: String) -> [String] in
      SidebarPreferences().collapsed(account)
    }

    Function("setSpaceCollapsed") { (account: String, space: String, collapsed: Bool) in
      SidebarPreferences().setCollapsed(collapsed, space: space, account: account)
    }

    Function("recentIcons") { (account: String) -> [String] in
      SidebarPreferences().recentIcons(account)
    }

    Function("setRecentIcons") { (account: String, icons: [String]) in
      SidebarPreferences().setRecentIcons(icons, account: account)
    }

    Function("customIcons") { (account: String) -> String? in
      SidebarPreferences().customIcons(account)
    }

    Function("setCustomIcons") { (account: String, json: String?) in
      SidebarPreferences().setCustomIcons(json, account: account)
    }

    AsyncFunction("retainSceneAccounts") { (accounts: [String]) in
      MainActor.assumeIsolated { WorkspaceSceneState.retain(accounts) }
    }.runOnQueue(.main)

    View(ShellView.self) {
      Prop("sceneState") { (view: ShellView, value: String?) in view.storeSceneState(value) }

      Prop("reminderCount") { (view: ShellView, count: Int) in view.sidebar.updateReminders(count) }
      AsyncFunction("updateTimer") { (view: ShellView, value: String) in
        view.sidebar.updateTimer(try JSONDecoder().decode(SidebarTimer?.self, from: Data(value.utf8)))
      }.runOnQueue(.main)
      Events("onShellEvent")
      Prop("configuration") { (view: ShellView, value: String) in
        if let config = try? JSONDecoder().decode(ShellConfiguration.self, from: Data(value.utf8)) {
          view.configure(config)
        }
      }
      Prop("selection") { (view: ShellView, value: String) in view.sidebar.select(value) }
      Prop("badges") { (view: ShellView, value: String) in
        if let badges = try? JSONDecoder().decode([String: String].self, from: Data(value.utf8)) { view.sidebar.updateBadges(badges) }
      }
      Prop("downloads") { (view: ShellView, value: String) in
        if let downloads = try? JSONDecoder().decode(SidebarDownloads.self, from: Data(value.utf8)) { view.sidebar.updateDownloads(downloads) }
      }
      AsyncFunction("applySidebar") { (view: ShellView, value: String) in
        view.sidebar.apply(try JSONDecoder().decode(SidebarUpdate.self, from: Data(value.utf8)))
      }.runOnQueue(.main)
    }
    View(SidebarGridView.self) {
      Events("onGridHeight", "onShortcut")
      Prop("configuration") { (view: SidebarGridView, value: String) in view.configure(value) }
    }
    View(TabStrip.self) {
      Events("onTabAction")
      Prop("configuration") { (view: TabStrip, value: String) in view.configure(value) }
    }
    View(TabControl.self) {
      Events("onTabAction")
      Prop("configuration") { (view: TabControl, value: String) in view.configure(value) }
    }

    View(DatabaseKeysView.self) {
      Events("onGridKey")
      Prop("editing") { (view: DatabaseKeysView, editing: Bool) in view.editing = editing }
      AsyncFunction("activateGrid") { (view: DatabaseKeysView) in
        _ = view.becomeFirstResponder()
      }.runOnQueue(.main)
    }

    View(SharingMenuButton.self) {
      Events("onPick")
      Prop("configuration") { (view: SharingMenuButton, value: String) in view.configure(value) }
      AsyncFunction("focusMenu") { (view: SharingMenuButton) in view.focusMenu() }.runOnQueue(.main)
    }

    View(SearchFieldView.self) {
      Events("onInput", "onCommand")
      Prop("prompt") { (view: SearchFieldView, value: String) in
        view.setPrompt(value)
      }
      Prop("value") { (view: SearchFieldView, value: String?) in
        if let value, view.field.text != value { view.field.text = value }
      }
      Prop("autoFocus") { (view: SearchFieldView, value: Bool) in
        if value { view.focus() }
      }
      Prop("shiftReturnPrevious", false) { (view: SearchFieldView, value: Bool) in view.field.shiftReturnPrevious = value }
    }

    View(TaskKeysView.self) {
      Events("onTaskKey")
      Prop("arrowsOnly") { (view: TaskKeysView, value: Bool) in view.arrowsOnly = value }
      AsyncFunction("focus") { (view: TaskKeysView) in
        if view.window != nil { _ = view.becomeFirstResponder() }
      }.runOnQueue(.main)
    }

    View(SearchGlyphView.self) {
      Prop("symbol") { (view: SearchGlyphView, value: String) in
        view.glyph.image = UIImage(systemName: value)
      }
    }
    View(SheetContentView.self) {
      Events("onSheetCommand")
      Prop("prefersLargeDetent") { (view: SheetContentView, value: Bool) in view.prefersLargeDetent = value }
      Prop("acceptsSubmit") { (view: SheetContentView, value: Bool) in view.acceptsSubmit = value }
      Prop("detents") { (view: SheetContentView, value: String?) in view.detents = value ?? "mediumLarge" }
      Prop("holdsStill") { (view: SheetContentView, value: Bool) in view.holdsStill = value }
      Prop("modalInPresentation") { (view: SheetContentView, value: Bool) in view.modalInPresentation = value }
    }
    View(SheetBarView.self) {
      Events("onSheetCommand")
      Prop("title") { (view: SheetBarView, value: String) in view.setTitle(value) }
      Prop("cancel") { (view: SheetBarView, value: String) in view.setCancel(value) }
      Prop("primary") { (view: SheetBarView, value: String) in view.setPrimary(value) }
      Prop("canSubmit") { (view: SheetBarView, value: Bool) in view.setCanSubmit(value) }
      Prop("leading") { (view: SheetBarView, value: String?) in view.setLeading(value ?? "cancel") }
    }

    View(DiscussionViewport.self) {
      Events("onKeyboardInset")
    }

    View(ReplyKeysView.self) {
      ViewName("ReplyKeys")
      Events("onReplyKey")
    }

    View(ShellSymbolView.self) {
      ViewName("Symbol")
      Prop("name") { (view: ShellSymbolView, name: String) in
        view.image.image = UIImage(systemName: name)?.withRenderingMode(.alwaysTemplate)
      }
      Prop("color") { (view: ShellSymbolView, color: UIColor) in view.tintColor = color }
    }
  }
}

final class ReplyKeysView: ExpoView {
  let onReplyKey = EventDispatcher()

  override var keyCommands: [UIKeyCommand]? {
    let submit = UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(sendReply))
    let newline = UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(insertNewline))
    let cancel = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(cancelReply))
    submit.wantsPriorityOverSystemBehavior = true
    newline.wantsPriorityOverSystemBehavior = true
    cancel.wantsPriorityOverSystemBehavior = true
    return [submit, newline, cancel]
  }

  @objc private func sendReply() { onReplyKey(["key": "send"]) }
  @objc private func insertNewline() { onReplyKey(["key": "newline"]) }
  @objc private func cancelReply() { onReplyKey(["key": "cancel"]) }
}

final class ShellSymbolView: ExpoView {
  let image = UIImageView()
  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    image.contentMode = .scaleAspectFit
    image.isAccessibilityElement = false
    // A symbol image speaks its symbol name ("trash", "photo.on.rectangle"), and React Native builds
    // the label of a button from the labels of everything inside it. An explicit empty label on the
    // image and on this view keeps the symbol name out of the button's spoken label.
    image.accessibilityLabel = ""
    isAccessibilityElement = false
    accessibilityLabel = ""
    addSubview(image)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    image.frame = bounds
  }
}

struct ShellConfiguration: Decodable, Equatable {
  let sidebar: String
  let inspector: String
  let layoutClass: String
  let sceneKey: String
  let workspaceCommands: [WorkspaceCommand]
  let sidebarBrand: SidebarBrand?
  let fullWidthShortcuts: Bool?
  let loadSidebarIcons: Bool?
  let createTypes: [String]
  let rowTypes: [String]
  let gallerySpaces: [String]?
  let galleryPlacement: Bool?
  let toolbarGroups: [ShellToolbarGroup]
  var pageDownload: PageDownloadAction?
  let title: String
  let subtitle: String
  let symbol: String
  let icon: String?
  let canBack: Bool
  let canForward: Bool
  let compactPage: Bool
  let compactVersion: Int
  let renameId: String?
  let smokeWidth: Double
  let focus: Bool
  let scheme: String
  let titleActions: [ShellAction]
  let backHistory: [ShellAction]
  let forwardHistory: [ShellAction]
  let labels: [String: String]
  let colors: [String: String]
  let metrics: [String: Double]
}

struct ShellToolbarGroup: Decodable, Equatable {
  struct Item: Decodable, Equatable {
    let id: String
    let title: String
    let symbol: String
    let disabled: Bool?
  }
  let placement: String
  let items: [Item]
}

func makeMenu(_ commands: [ShellAction], handler: @escaping (String) -> Void) -> UIMenu {
  let groups = Dictionary(grouping: commands, by: { $0.group ?? 0 })
  return UIMenu(children: groups.keys.sorted().map { group in
    UIMenu(options: .displayInline, children: groups[group, default: []].map { command in
    var attributes: UIMenuElement.Attributes = []
    if command.reason != nil { attributes.insert(.disabled) }
    if command.destructive == true { attributes.insert(.destructive) }
    return UIAction(title: command.title, subtitle: command.reason, attributes: attributes) { _ in handler(command.id) }
    })
  })
}

extension ShellConfiguration {
  func color(_ name: String, fallback: UIColor) -> UIColor {
    guard let value = colors[name] else { return fallback }
    if value.hasPrefix("#"), let hex = UInt32(value.dropFirst(), radix: 16) {
      return UIColor(red: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
    }
    let parts = value.drop(while: { $0 != "(" }).dropFirst().dropLast().split(separator: ",")
      .compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4 else { return fallback }
    return UIColor(red: parts[0] / 255, green: parts[1] / 255, blue: parts[2] / 255, alpha: parts[3])
  }
}

final class SearchFieldView: ExpoView, UITextFieldDelegate {
  let field = SearchTextField()
  let onInput = EventDispatcher()
  let onCommand = EventDispatcher()
  private var prompt = ""

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    field.delegate = self
    field.adjustsFontForContentSizeCategory = true
    field.font = .preferredFont(forTextStyle: .body)
    field.returnKeyType = .search
    field.addTarget(self, action: #selector(edited), for: .editingChanged)
    field.route = { [weak self] value in self?.onCommand(["command": value]) }
    addSubview(field)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: SearchFieldView, _: UITraitCollection) in
      view.updatePlaceholder()
    }
  }

  func setPrompt(_ value: String) {
    prompt = value
    field.accessibilityLabel = value
    updatePlaceholder()
  }

  private func updatePlaceholder() {
    let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
    field.attributedPlaceholder = NSAttributedString(string: prompt, attributes: [.font: font])
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    field.frame = bounds
  }

  func focus() {
    DispatchQueue.main.async { [weak self] in self?.field.becomeFirstResponder() }
  }

  @objc private func edited() {
    if field.markedTextRange == nil { onInput(["text": field.text ?? ""]) }
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    onCommand(["command": "open"])
    return false
  }
}

final class SearchTextField: UISearchTextField {
  var route: (String) -> Void = { _ in }
  /// Shift-Return goes to the previous result (Find in a document, where Return goes to the next).
  var shiftReturnPrevious = false

  override var keyCommands: [UIKeyCommand]? {
    var keys: [(String, UIKeyModifierFlags, String)] = [
      (UIKeyCommand.inputUpArrow, [], "previous"),
      (UIKeyCommand.inputDownArrow, [], "next"),
      (UIKeyCommand.inputEscape, [], "close")
    ]
    if shiftReturnPrevious { keys.append(("\r", .shift, "previous")) }
    return (super.keyCommands ?? []) + keys.map { input, flags, command in
      let action = UIKeyCommand(title: "", action: #selector(pressed), input: input, modifierFlags: flags, propertyList: command)
      action.wantsPriorityOverSystemBehavior = true
      return action
    }
  }

  @objc private func pressed(_ command: UIKeyCommand) {
    if let value = command.propertyList as? String { route(value) }
  }
}

final class SearchGlyphView: ExpoView {
  let glyph = UIImageView()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    glyph.contentMode = .scaleAspectFit
    glyph.tintColor = .secondaryLabel
    glyph.isAccessibilityElement = false
    addSubview(glyph)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    glyph.frame = bounds
  }
}
