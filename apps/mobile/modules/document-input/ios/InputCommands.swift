import UIKit

/// The edit menu, the shortcut bar, the link prompt, pasteboard and drop handling, links and scrolling.
extension DocumentInputView: UITextPasteDelegate {
  /// Link third: about five fit before the menu's arrow.
  static let formatCommands = ["bold", "italic", "link", "underline", "strike", "code"]
  static let commentCommands = ["bold", "italic", "link", "code"]
  static let mentionSymbol = "at"
  static let blockTypes: [(name: String, symbol: String)] = [
    ("paragraph", "text.alignleft"), ("heading1", "1.square"), ("heading2", "2.square"), ("heading3", "3.square"),
    ("bullet", "list.bullet"), ("ordered", "list.number"), ("task", "checklist"), ("quote", "text.quote"),
    ("callout", "lightbulb"), ("toggle", "chevron.right.square"), ("codeBlock", "chevron.left.forwardslash.chevron.right"), ("divider", "minus"),
  ]

  static let moveCommands: [(name: String, symbol: String)] = [("moveUp", "arrow.up"), ("moveDown", "arrow.down")]

  private func command(named name: String, symbol: String? = nil) -> UICommand {
    UICommand(title: labels[name], image: symbol.flatMap { UIImage(systemName: $0) },
              action: #selector(DocumentTextView.runCommand(_:)), propertyList: name)
  }

  static func blockTypeAction(_ name: String) -> UIAction.Identifier { UIAction.Identifier("dev.nibloft.blockType.\(name)") }

  /// The shortcut bar above the keyboard: a menu of block types, Move up, Move down and Mention, indent, outdent and to-do check; undo and redo.
  func configureShortcutBar() {
    func button(_ name: String, _ symbol: String) -> UIBarButtonItem {
      let item = UIBarButtonItem(image: UIImage(systemName: symbol), style: .plain, target: self, action: #selector(barCommand(_:)))
      item.title = labels[name]
      item.accessibilityLabel = labels[name]
      item.accessibilityIdentifier = name
      barItems[name] = item
      return item
    }
    func action(_ name: String, _ symbol: String) -> UIAction {
      UIAction(title: labels[name], image: UIImage(systemName: symbol), identifier: Self.blockTypeAction(name)) { [weak self] _ in self?.command(name) }
    }
    // Actions, not UICommands: the bar is hosted outside the text view's responder chain, so UIKit finds no responder
    // for a command, hides every item and opens no menu.
    let types = UIBarButtonItem(title: labels["blockType"], image: UIImage(systemName: "textformat"),
                                menu: UIMenu(title: labels["blockType"], children: Self.blockTypes.map { action($0.name, $0.symbol) } + [
                                  // Side by side: a menu that opens upwards turns its rows round, which would put Move down above Move up.
                                  UIMenu(title: "", options: .displayInline, preferredElementSize: .medium, children: Self.moveCommands.map { action($0.name, $0.symbol) }),
                                  UIMenu(title: "", options: .displayInline, children: [action("mention", Self.mentionSymbol)]),
                                ]))
    types.accessibilityLabel = labels["blockType"]
    barItems["blockType"] = types
    let assistant = input.inputAssistantItem
    // A comment has its bar in the app, beside the text.
    if comment {
      barItems = [:]
      assistant.leadingBarButtonGroups = []
      assistant.trailingBarButtonGroups = []
      return
    }
    assistant.leadingBarButtonGroups = [UIBarButtonItemGroup(barButtonItems: [
      types, button("indent", "increase.indent"), button("outdent", "decrease.indent"), button("toggleTask", "checkmark.square"),
    ], representativeItem: nil)]
    let undo = button("undo", "arrow.uturn.backward")
    let redo = button("redo", "arrow.uturn.forward")
    undo.isEnabled = undoForwarder.canUndoNow
    redo.isEnabled = undoForwarder.canRedoNow
    assistant.trailingBarButtonGroups = [UIBarButtonItemGroup(barButtonItems: [undo, redo], representativeItem: nil)]
  }

  @objc func barCommand(_ sender: UIBarButtonItem) {
    if let name = sender.accessibilityIdentifier { command(name) }
  }

  /// Formatting on a selection, and what a link or a chip can do.
  func editMenuItems(for range: NSRange) -> [UIMenuElement] {
    var items: [UIMenuElement] = []
    let selected = coordinates.selection(range)
    // Code is plain text.
    let code = selected?.acrossBlocks == false && selected.flatMap { coordinates.index(of: $0.from.block) }.map { projection.blocks[$0].kind } == .codeBlock
    if !readOnly && range.length > 0 && !code { items += (comment ? Self.commentCommands : Self.formatCommands).map { command(named: $0) } }
    let chip = linkChip(at: range)
    let link = linkHref(at: range) != nil
    if chip != nil || link { items.append(command(named: "openLink")) }
    if !readOnly && !comment && link && takesItems(at: range) { items.append(command(named: "showAsChip")) }
    if !readOnly, !comment, let chip, !chip.page { items.append(command(named: "showAsLink")) }
    return items
  }

  func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
    let items = editMenuItems(for: range)
    // First: the menu shows only a few items at once, and the system's own are many.
    return UIMenu(children: (items.isEmpty ? [] : [UIMenu(title: "", options: .displayInline, children: items)]) + suggestedActions)
  }

  /// A tapped link (read-only, where UIKit makes links tappable) is followed by JavaScript, as is a tapped chip or link to a page.
  func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
    if readOnly, case .textAttachment = textItem.content, let chip = linkChip(at: NSRange(location: textItem.range.location, length: 0)),
       let url = URL(string: chip.href) { return openLinkAction(url) }
    guard case .link(let url) = textItem.content else { return defaultAction }
    return openLinkAction(url)
  }

  /// A held link, or a held link chip, which is an attachment to the system. Never the system's own menu: its preview
  /// loads a web page as soon as someone holds the link, and its Open does nothing for a page, whose link has no scheme.
  func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem, defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
    let place = NSRange(location: textItem.range.location, length: 0)
    if case .textAttachment = textItem.content, let chip = linkChip(at: place), let url = URL(string: chip.href) {
      let link = readOnly || chip.page ? [] : [UIAction(title: labels["showAsLink"], image: UIImage(systemName: "link")) { [weak self] _ in
        self?.submit(.showLinkAs("link"), range: chip.place)
      }]
      return .init(preview: nil, menu: UIMenu(children: linkActions(url) + link))
    }
    guard case .link(let url) = textItem.content else { return .init(menu: defaultMenu) }
    let chip = readOnly || comment || !takesItems(at: place) ? [] : [UIAction(title: labels["showAsChip"], image: UIImage(systemName: "capsule")) { [weak self] _ in
      self?.submit(.showLinkAs("chip"), range: place)
    }]
    return .init(preview: nil, menu: UIMenu(children: linkActions(url) + chip))
  }

  /// Open Link, and Copy Link for an address that means something outside the app.
  private func linkActions(_ url: URL) -> [UIAction] {
    guard url.scheme != nil else { return [openLinkAction(url)] }
    return [openLinkAction(url), UIAction(title: labels["copyLink"], image: UIImage(systemName: "doc.on.doc")) { _ in
      UIPasteboard.general.string = url.absoluteString
    }]
  }

  private func openLinkAction(_ url: URL) -> UIAction {
    UIAction(title: labels["openLink"], image: UIImage(systemName: "arrow.up.forward")) { [weak self] _ in
      self?.emit(NativeEvent(type: "openLink", href: url.absoluteString))
    }
  }

  private func takesItems(at range: NSRange) -> Bool {
    coordinates.point(range.location).flatMap { coordinates.index(of: $0.block) }.map { projection.blocks[$0].takesItems } ?? false
  }

  /// The href of the link at the start of the range, or just before a caret.
  func linkHref(at range: NSRange) -> String? {
    guard let point = coordinates.point(range.location), let index = coordinates.index(of: point.block) else { return nil }
    let block = projection.blocks[index]
    let run = block.run(at: point.offset) ?? (range.length == 0 && point.offset > 0 ? block.run(at: point.offset - 1) : nil)
    return run?.marks?.first(where: { $0.type == .link })?.href
  }

  func openLinkAtSelection() {
    guard let href = linkHref(at: input.selectedRange) ?? linkChip(at: input.selectedRange)?.href else { refuse(.unsupported); return }
    emit(NativeEvent(type: "openLink", href: href))
  }

  private var presenter: UIViewController? {
    var controller = window?.rootViewController
    while let presented = controller?.presentedViewController { controller = presented }
    return controller
  }

  /// The link prompt: a native alert with the address. JavaScript checks it with the read view's link rules.
  func promptLink() {
    guard let selection = beginLinkPrompt() else { return }
    let current = firstLink(in: selection) ?? linkHref(at: input.selectedRange)
    let alert = UIAlertController(title: labels["linkTitle"], message: nil, preferredStyle: .alert)
    alert.addTextField { [labels] field in
      field.text = current
      field.placeholder = labels["linkPlaceholder"]
      field.keyboardType = .URL
      field.autocapitalizationType = .none
      field.autocorrectionType = .no
      field.clearButtonMode = .whileEditing
    }
    alert.addAction(UIAlertAction(title: labels["cancel"], style: .cancel) { [weak self] _ in
      self?.linkPrompt = nil
      self?.cancelLinkPrompt()
    })
    if current != nil {
      alert.addAction(UIAlertAction(title: labels["removeLink"], style: .destructive) { [weak self] _ in self?.finishLinkPrompt(nil) })
    }
    alert.addAction(UIAlertAction(title: labels["save"], style: .default) { [weak self, weak alert] _ in
      self?.finishLinkPrompt(alert?.textFields?.first?.text ?? "")
    })
    linkPrompt = alert
    presenter?.present(alert, animated: true) { [weak self, weak alert] in
      guard let alert, self?.linkPrompt !== alert else { return }
      Self.dismissWhenSettled(alert)
    }
  }

  /// Closes an open link prompt as Cancel does.
  func dismissLinkPrompt() {
    guard let prompt = linkPrompt else { return }
    linkPrompt = nil
    Self.dismissWhenSettled(prompt)
    cancelLinkPrompt()
  }

  /// The address of the first link in a selection, as the web's link dialog shows it.
  private func firstLink(in selection: InputSelection) -> String? {
    guard let first = coordinates.index(of: selection.from.block), let last = coordinates.index(of: selection.to.block), first <= last else { return nil }
    for index in first...last {
      let block = projection.blocks[index]
      let from = index == first ? selection.from.offset : 0
      let to = index == last ? selection.to.offset : block.length
      var start = 0
      for run in block.runs {
        let end = start + run.text.utf16.count
        if start < to, end > from, let href = run.marks?.first(where: { $0.type == .link })?.href { return href }
        start = end
      }
    }
    return nil
  }

  /// Sends the prompt's answer. Nil or an empty address removes the link.
  func finishLinkPrompt(_ text: String?) {
    guard let prompt = linkPrompt else { return }
    linkPrompt = nil
    // A button tap dismisses the alert itself; an answer given otherwise closes it once its transition has settled.
    Self.dismissWhenSettled(prompt)
    let href = text?.trimmingCharacters(in: .whitespacesAndNewlines)
    answerLinkPrompt(href?.isEmpty == false ? href : nil)
  }

  /// Dismisses an alert that is on screen once no transition is under way; a dismissal asked for mid-transition is dropped.
  private static func dismissWhenSettled(_ alert: UIAlertController, attempts: Int = 40) {
    guard alert.presentingViewController != nil, attempts > 0 else { return }
    if alert.isBeingPresented || alert.isBeingDismissed || alert.transitionCoordinator != nil {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { dismissWhenSettled(alert, attempts: attempts - 1) }
    } else {
      alert.dismiss(animated: false)
    }
  }

  /// Text dropped on the view arrives here and is pasted as plain text, like the Paste command.
  func textPasteConfigurationSupporting(_ textPasteConfigurationSupporting: any UITextPasteConfigurationSupporting,
                                        performPasteOf attributedString: NSAttributedString, to textRange: UITextRange) -> UITextRange {
    let location = input.offset(from: input.beginningOfDocument, to: textRange.start)
    let length = input.offset(from: textRange.start, to: textRange.end)
    submit(.paste(attributedString.string), range: NSRange(location: location, length: length))
    return textRange
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { reportScroll() }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { reportScroll() }
  func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { reportScroll() }

  func reportScroll() {
    emit(NativeEvent(type: "scroll", offset: Double(input.contentOffset.y)))
  }
}
