import ExpoModulesCore
import UIKit

private struct MarkedOverlay {
  var target: InputSelection
  /// The selection spanned several blocks: its deletion was sent as composing began, and the text goes where the caret is
  /// after it.
  var deletes = false
  var original: NSAttributedString
  var range: NSRange
  var revision: Int
}

final class DocumentInputView: ExpoView, UITextViewDelegate {
  let onInputEvent = EventDispatcher()
  let input = DocumentTextView(usingTextLayoutManager: true)
  private var appearance: InputAppearance?
  private(set) var projection = InputSnapshot(revision: -1, blocks: []) {
    didSet {
      cachedCoordinates = nil
      insetTop()
    }
  }
  private var cachedCoordinates: DocumentCoordinates?
  /// The displayed projection's offsets, built once per revision.
  var coordinates: DocumentCoordinates {
    if let cachedCoordinates { return cachedCoordinates }
    let built = DocumentCoordinates(projection.blocks)
    cachedCoordinates = built
    return built
  }
  var renderer: InputRenderer {
    InputRenderer(appearance: appearance, traits: traitCollection, width: max(1, bounds.width - input.textContainerInset.left - input.textContainerInset.right),
                  labels: labels, open: { [weak self] ref in self?.emit(NativeEvent(type: "open", block: ref)) })
  }
  private(set) var labels = InputLabels()
  private(set) var readOnly = false
  /// The text is a comment (`setComment`).
  private(set) var comment = false
  /// Files can be pasted: the app is told, and takes them from the pasteboard.
  var takesFiles = false
  private let placeholder = UILabel()
  private var reportedHeight: CGFloat = 0
  /// Return or Command-Return was pressed, and waits for what was typed before it. True: it sends also from a list or from code.
  private var returned: Bool?
  /// While the person's edits are answered: where the caret is meanwhile is not where they leave it.
  private var answering = false
  private var initialScrollOffset: CGFloat?
  let undoForwarder = ForwardingUndoManager()
  var barItems: [String: UIBarButtonItem] = [:]
  /// The open link prompt.
  var linkPrompt: UIAlertController?
  private var markerViews: [String: UIView] = [:]
  private var spareBars: [UIView] = []
  private var spareLabels: [MarkerLabel] = []
  private var spareBoxes: [CheckboxButton] = []
  private var spareArrows: [DisclosureButton] = []
  /// Set when colours, fonts, labels or width change, so the card views are made again.
  private var cardsStale = false
  private var lastWidth: CGFloat = 0
  private var needsRestyle = false
  private(set) var mutating = false
  fileprivate var handlingMarked = false
  private var markedOverlay: MarkedOverlay?
  private var deferred: [InputDelivery] = []
  private var drainingDeferred = false
  private var resyncing = false
  private var requests = InputQueue()
  private var lastSelection: InputSelection?
  var pasteboard = UIPasteboard.general
  var copied: CopiedText?
  private(set) var textFocused = false
  private var reportedFocus = false
  private var opened = false
  /// The "@" being typed, for the list JavaScript shows, and whether the list takes the arrow keys, Return and Escape.
  var mention: TypedMention?
  var mentionCount = 0
  var keySought: KeyPlace?
  var listOpen = false
  private var displayLink: CADisplayLink?
  private var paint: [(sequence: Int, received: CFTimeInterval, ready: CFTimeInterval)] = []

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    input.owner = self
    input.delegate = self
    input.backgroundColor = .clear
    input.textContainerInset = UIEdgeInsets(top: 12, left: 2, bottom: 24, right: 2)
    input.textContainer.lineFragmentPadding = 0
    input.keyboardDismissMode = .interactive
    input.autocorrectionType = .default
    input.spellCheckingType = .default
    input.smartQuotesType = .default
    input.smartDashesType = .default
    input.allowsEditingTextAttributes = false
    input.isFindInteractionEnabled = true
    input.writingToolsBehavior = .none
    input.textDragInteraction?.isEnabled = false
    input.pasteDelegate = self
    undoForwarder.owner = self
    addSubview(input)
    configureShortcutBar()
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillChange(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillChange(_:)), name: UIResponder.keyboardWillHideNotification, object: nil)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: DocumentInputView, _) in
      view.restyle()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if input.frame != bounds {
      input.frame = bounds
      insetKeyboard()
    }
    if bounds.width > 0 && abs(bounds.width - lastWidth) > 0.5 {
      lastWidth = bounds.width
      restyle()
    }
    layoutMarkers()
    if let offset = initialScrollOffset, !projection.blocks.isEmpty, input.contentSize.height > 0 {
      initialScrollOffset = .infinity
      if offset.isFinite { input.setContentOffset(CGPoint(x: 0, y: min(offset, max(0, input.contentSize.height - input.bounds.height))), animated: false) }
    }
  }

  /// TextKit leaves out the space above the Document's first block, and with it the upper edge of a callout's or code's box there.
  private func insetTop() {
    let renderer = renderer
    let top = (comment ? 8 : 12) + (projection.blocks.first.map { renderer.calloutPadding * CGFloat($0.callouts?.count ?? 0) + renderer.codeInsets($0).top } ?? 0)
    if input.textContainerInset.top != top { input.textContainerInset.top = top }
  }

  /// How far the on-screen keyboard covers the bottom of the view.
  private(set) var keyboardOverlap: CGFloat = 0

  /// The on-screen keyboard covers the bottom of the text view: its content is inset by the overlap, so the caret and the
  /// last lines scroll above the keyboard. A hardware keyboard's shortcut bar overlaps little or nothing.
  @objc private func keyboardWillChange(_ note: Notification) {
    guard window != nil, let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
    keyboardFrame = note.name == UIResponder.keyboardWillHideNotification ? nil : end
    insetKeyboard()
  }
  private var keyboardFrame: CGRect?

  /// Again when the view moves or changes its size under an open keyboard: the page of an item scrolls to its text. Whoever
  /// moves the page looks for something else than the cursor: the text isn't scrolled back to it then.
  private func insetKeyboard(showingCursor: Bool = true) {
    // The field of a comment stands above the keyboard.
    guard let window, !comment else { return }
    let covered = keyboardFrame.map { bounds.maxY - convert($0, from: window.screen.coordinateSpace).minY } ?? 0
    let overlap = max(0, min(bounds.height, covered))
    guard abs(overlap - keyboardOverlap) > 0.5 else { return }
    keyboardOverlap = overlap
    input.contentInset.bottom = overlap
    input.verticalScrollIndicatorInsets.bottom = overlap
    if showingCursor && keyboardFrame != nil && input.isFirstResponder { input.scrollRangeToVisible(input.selectedRange) }
    refreshMention()
  }

  /// The scroll view of the page that this view is in, if there is one.
  private weak var page: UIScrollView?
  private var pageOffset: NSKeyValueObservation?
  private func followPage() {
    page = window == nil ? nil : sequence(first: superview, next: { $0?.superview }).first { $0 is UIScrollView } as? UIScrollView
    pageOffset = page?.observe(\.contentOffset) { [weak self] _, _ in
      MainActor.assumeIsolated { if self?.keyboardFrame != nil { self?.insetKeyboard(showingCursor: false) } }
    }
  }

  /// Whether a drag that starts in the text moves the page around it: down to where the whole text view is in sight, and
  /// back up from the text's own beginning. Else the text scrolls. A page that has no more than fits never moves.
  func leavesToPage(_ velocity: CGPoint) -> Bool {
    guard let page, page.isScrollEnabled, abs(velocity.y) > abs(velocity.x) else { return false }
    let top = -page.adjustedContentInset.top
    if velocity.y > 0 { return input.contentOffset.y <= -input.adjustedContentInset.top + 1 && page.contentOffset.y > top + 1 }
    let visible = page.bounds.maxY - page.adjustedContentInset.bottom
    let end = page.contentSize.height + page.adjustedContentInset.bottom - page.bounds.height
    return convert(bounds, to: page).maxY > visible + 1 && page.contentOffset.y < end - 1
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    followPage()
    if window == nil {
      displayLink?.invalidate()
      displayLink = nil
      paint.removeAll()
    }
  }

  var storage: NSTextStorage? {
    (input.textLayoutManager?.textContentManager as? NSTextContentStorage)?.textStorage
  }

  private func write(_ change: (NSTextStorage) -> Void) {
    guard let manager = input.textLayoutManager?.textContentManager,
          let storage else { return }
    let previous = mutating
    mutating = true
    manager.performEditingTransaction {
      storage.beginEditing()
      change(storage)
      storage.endEditing()
    }
    mutating = previous
  }

  func install(_ json: String) {
    guard projection.revision == -1, let snapshot = decode(InputSnapshot.self, json) else { return }
    reset(snapshot)
  }

  func setAppearance(_ json: String) {
    guard let appearance = decode(InputAppearance.self, json) else { return }
    self.appearance = appearance
    input.tintColor = renderer.tint
    input.linkTextAttributes = [.foregroundColor: renderer.tint, .underlineStyle: NSUnderlineStyle.single.rawValue]
    restyle()
  }

  private func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T? {
    try? JSONDecoder().decode(type, from: Data(json.utf8))
  }

  func setLabels(_ json: String) {
    guard let labels = decode(InputLabels.self, json) else { return }
    self.labels = labels
    input.accessibilityLabel = labels["body"]
    input.accessibilityHint = comment ? labels["placeholder"] : nil
    configureShortcutBar()
    restyle()
  }

  /// A field for a comment: Return sends it (`pressReturn`), its formatting is what a comment has, and it tells how tall its
  /// text is, for the app to make it as tall up to a point.
  func setComment(_ value: Bool) {
    guard value != comment else { return }
    comment = value
    requests.comment = value
    input.isFindInteractionEnabled = !value
    input.returnKeyType = value ? .send : .default
    input.textContainerInset = value ? UIEdgeInsets(top: 8, left: 12, bottom: 8, right: 12) : UIEdgeInsets(top: 12, left: 2, bottom: 24, right: 2)
    placeholder.isAccessibilityElement = false
    placeholder.numberOfLines = 1
    placeholder.lineBreakMode = .byTruncatingTail
    if value { input.addSubview(placeholder) } else { placeholder.removeFromSuperview() }
    configureShortcutBar()
    restyle()
  }

  /// In an empty comment. VoiceOver has it as the field's hint.
  private func layoutPlaceholder() {
    guard comment else { return }
    let first = projection.blocks.first
    placeholder.isHidden = !(projection.blocks.count == 1 && first?.kind == .paragraph && first?.length == 0 && (first?.quote ?? 0) == 0) || composing
    guard !placeholder.isHidden else { return }
    let font = renderer.font(appearance?.body)
    let inset = input.textContainerInset
    placeholder.text = labels["placeholder"]
    placeholder.font = font
    placeholder.textColor = renderer.secondary
    let caret = input.caretRect(for: input.beginningOfDocument)
    placeholder.frame = CGRect(x: inset.left, y: caret.midY - ceil(font.lineHeight) / 2, width: max(1, renderer.width), height: ceil(font.lineHeight))
  }

  fileprivate func reportHeight() {
    guard comment, bounds.width > 0, !projection.blocks.isEmpty else { return }
    let height = ceil(input.contentSize.height)
    guard abs(height - reportedHeight) > 0.5 else { return }
    reportedHeight = height
    emit(NativeEvent(type: "height", offset: Double(height)))
  }

  /// Return in a comment: once what was typed before it is on display, it sends the comment, or in a list, a quote and code
  /// begins the next line. Command-Return sends it from anywhere.
  func pressReturn(anywhere: Bool = false) {
    if readOnly { return }
    if markedOverlay != nil { finishComposition() }
    returned = anywhere
    answerReturn()
  }

  /// Whether Return sends the comment where the caret is.
  var returnSends: Bool? {
    guard let selection, let index = coordinates.index(of: selection.from.block) else { return nil }
    let block = projection.blocks[index]
    return block.kind == .paragraph && !block.listIndented && (block.quote ?? 0) == 0
  }

  private func answerReturn() {
    guard let anywhere = returned, idle, !mutating, let sends = returnSends else { return }
    returned = nil
    if anywhere || sends { emit(NativeEvent(type: "submit")) }
    else { submit(.text("\n"), returning: true) }
  }

  func setReadOnly(_ value: Bool) {
    readOnly = value
    input.isEditable = !value
    if value, markedOverlay != nil { finishComposition() }
    if value { endMention() }
    layoutMarkers()
  }

  /// The page is about to show another of its tabs, with this view hidden. Typing ends first, and what is open for the text
  /// closes, so that no later key reaches a text nobody sees. Returns whether the text was being typed in.
  func leave() -> Bool {
    let typing = input.isFirstResponder || linkPrompt != nil || input.findInteraction?.isFindNavigatorVisible == true
    if composing { finishComposition() }
    endMention()
    dismissLinkPrompt()
    if input.findInteraction?.isFindNavigatorVisible == true { input.findInteraction?.dismissFindNavigator() }
    input.endEditing(true)
    return typing
  }

  /// The tab with the text is shown again: typing goes on where it was left. The selection is the text view's own.
  /// The field of a comment asks for the focus the same way when it opens, before it stands in a window.
  func comeBack(attempts: Int = 10) {
    guard !readOnly, !input.isFirstResponder else { return }
    // A draft that is there again, or a comment that is changed, goes on at its end.
    if comment && !opened && projection.revision >= 0 {
      opened = true
      setSelection(coordinates.selection(NSRange(location: input.textStorage.length, length: 0)))
    }
    let shown = window != nil && sequence(first: self as UIView, next: { $0.superview }).allSatisfy { $0.alpha > 0 && !$0.isHidden && $0.isUserInteractionEnabled }
    // UIKit gives the focus to nothing that is still hidden: the page shows this view with its next frame.
    if shown && input.becomeFirstResponder() || attempts == 0 { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak self] in self?.comeBack(attempts: attempts - 1) }
  }

  func setInitialScrollOffset(_ offset: Double) {
    if initialScrollOffset == nil { initialScrollOffset = CGFloat(offset) }
  }

  func emit(_ event: NativeEvent) {
    guard let data = try? JSONEncoder().encode(event) else { return }
    onInputEvent(["json": String(decoding: data, as: UTF8.self)])
  }

  func refuse(_ reason: InputRefusal) { refuse(RefusedInput(reason: reason)) }

  private func refuse(_ refusal: RefusedInput) {
    emit(NativeEvent(type: "refused", reason: refusal.reason, name: refusal.name))
  }

  private func requestSnapshot() {
    guard !resyncing else { return }
    resyncing = true
    emit(NativeEvent(type: "resync"))
  }

  private func reset(_ snapshot: InputSnapshot) {
    guard !snapshot.blocks.isEmpty, Set(snapshot.blocks.map(\.ref)).count == snapshot.blocks.count else { return }
    let retained = selection
    endMention()
    projection = snapshot
    requests.clear()
    resyncing = false
    write { $0.setAttributedString(renderer.blocks(snapshot.blocks[...], trailingSeparator: false)) }
    let usable = retained.flatMap { coordinates.range($0) == nil ? nil : $0 }
    setSelection(usable ?? InputSelection(InputPoint(block: snapshot.blocks[0].ref, offset: 0)))
    layoutMarkers()
  }

  private func restyle() {
    cardsStale = true
    guard !projection.blocks.isEmpty else { return }
    guard markedOverlay == nil else { needsRestyle = true; return }
    insetTop()
    let retained = selection
    write { storage in
      let styled = renderer.blocks(projection.blocks[...], trailingSeparator: false)
      styled.enumerateAttributes(in: NSRange(location: 0, length: styled.length)) { attrs, range, _ in
        storage.setAttributes(attrs, range: range)
      }
    }
    setSelection(retained)
    needsRestyle = false
    layoutMarkers()
    sendNext()
  }

  func deliver(_ json: String) {
    guard let delivery = decode(InputDelivery.self, json) else { requestSnapshot(); return }
    if markedOverlay != nil { deferred.append(delivery); return }
    receive(delivery)
  }

  private func receive(_ delivery: InputDelivery) {
    requests.beginDelivery(over: selection)
    defer { requests.endDelivery() }
    switch delivery.type {
    case .snapshot:
      if let snapshot = delivery.snapshot { reset(snapshot) }
    case .remote:
      guard let patch = delivery.patch, apply(patch, by: .others) else { requestSnapshot(); return }
      refreshMention()
      if patch.operations.contains(where: { $0.type == .replaceBlocks }) { refreshFound() }
    case .copied: addStructure(delivery)
    case .state:
      undoForwarder.canUndoNow = delivery.canUndo ?? false
      undoForwarder.canRedoNow = delivery.canRedo ?? false
      // Only on a change: the shortcut bar lays itself out again when an item changes.
      if barItems["undo"]?.isEnabled != undoForwarder.canUndoNow { barItems["undo"]?.isEnabled = undoForwarder.canUndoNow }
      if barItems["redo"]?.isEnabled != undoForwarder.canRedoNow { barItems["redo"]?.isEnabled = undoForwarder.canRedoNow }
    case .acks:
      guard let acks = delivery.acks, requests.awaits(acks) else { return }
      var signTyped = false
      answering = comment
      defer { if answering { answering = false; reportSelection() } }
      for (index, ack) in acks.enumerated() {
        if let patch = ack.patch, !apply(patch, by: .person) { requestSnapshot(); return }
        // The patch above rebased the members still waiting.
        guard let member = requests.pending?[index] else { return }
        if ack.status == .refused {
          if let refusal = requests.settle(ack, at: index, now: CACurrentMediaTime()) { refuse(refusal) }
          continue
        }
        if let landing = ack.selection { requests.applied(index, landing: landing) }
        if let landing = ack.selection, member.request.generation == requests.generation {
          setSelection(landing)
          if markedOverlay == nil { input.scrollRangeToVisible(input.selectedRange) }
          if case .text(let text) = member.request.action, text.contains("@") { signTyped = true }
        }
        #if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
        millisecondsAtNextFrame(sequence: member.sequence, from: member.request.received)
        #endif
      }
      requests.finish()
      if answering { answering = false; reportSelection() }
      input.findSession?.refreshReplaced()
      if signTyped { beginMention() }
      refreshMention()
      submitChoice()
    }
    if !drainingDeferred { sendNext() }
    answerReturn()
  }

  private func apply(_ patch: InputPatch, by author: Author) -> Bool {
    let remote = author == .others
    guard !resyncing, patch.base == projection.revision, patch.revision == patch.base + 1 else { return false }
    var next = projection.blocks
    var steps: [(InputOperation, [InputBlock], [InputBlock])] = []
    do {
      for op in patch.operations {
        let before = next
        try op.apply(to: &next)
        steps.append((op, before, next))
      }
      // Only a structural splice can repeat a ref.
      let structural = patch.operations.contains { $0.type == .replaceBlocks }
      guard !next.isEmpty, !structural || Set(next.map(\.ref)).count == next.count else { return false }
    } catch { return false }

    var retained = selection
    let viewport = input.contentOffset
    // Coordinates follow the patch operation by operation: one that only changes a block's text or style shifts the
    // offsets after it and keeps the ref index; only a structural splice walks the blocks again.
    var current = coordinates
    write { storage in
      for (op, before, next) in steps {
        if let selected = retained { retained = mapSelection(selected, through: op, before: before, next: next, mode: .selection) }
        requests.rebase(through: op, before: before, next: next, by: author)
        followMention(op, before: before, next: next, remote: remote)
        render(op, old: current, before: before, next: next, storage: storage)
        let changed = op.type == .replaceBlocks ? nil : op.block.flatMap(current.index(of:))
        current = changed.flatMap { current.updating(next, changed: [$0]) } ?? DocumentCoordinates(next)
      }
      projection = InputSnapshot(revision: patch.revision, blocks: next)
      cachedCoordinates = current
    }
    setSelection(retained)
    // Text of someone else's between the word and the caret: the word is not only the person's any more.
    if remote, mention?.key == false, let word = mention?.word, selection.map({ $0.to != word.to }) ?? true { endMention() }
    input.setContentOffset(viewport, animated: false)
    layoutMarkers()
    return true
  }

  private func render(_ op: InputOperation, old: DocumentCoordinates, before: [InputBlock], next: [InputBlock], storage: NSTextStorage) {
    switch op.type {
    case .replaceBlocks:
      guard let index = op.index, let count = op.count, let inserted = op.blocks, count > 0 || !inserted.isEmpty else { return }
      let hasSuffix = index + count < before.count
      var start = index < before.count ? old.entries[index].range.location : old.length
      let end = hasSuffix ? old.entries[index + count].range.location : old.length
      let contents = NSMutableAttributedString(string: "")
      if index == before.count && !inserted.isEmpty, let last = before.last {
        contents.append(NSAttributedString(string: "\n", attributes: renderer.attributes(last)))
      }
      if !hasSuffix && inserted.isEmpty && index > 0 { start -= 1 }
      contents.append(renderer.blocks(inserted[...], trailingSeparator: hasSuffix && !inserted.isEmpty))
      storage.replaceCharacters(in: NSRange(location: start, length: end - start), with: contents)
    case .replaceRuns, .attributes:
      guard let ref = op.block, let index = old.index(of: ref), let span = op.range, let runs = op.runs else { return }
      let entry = old.entries[index]
      let block = next[index]
      var target = NSRange(location: entry.range.location + span.from, length: span.to - span.from)
      if op.type == .replaceRuns {
        let text = renderer.runs(runs, in: block)
        storage.replaceCharacters(in: target, with: text)
        if block.kind == .codeBlock {
          let whole = NSRange(location: entry.range.location, length: block.length + (index + 1 < next.count ? 1 : 0))
          renderer.placeLines(in: NSRange(location: target.location, length: text.length), of: block, at: whole, of: storage)
        }
      } else {
        let changesStyle = op.style != nil || block.kind.atom
        let endsWithSeparator = index + 1 < next.count
        if changesStyle {
          target = NSRange(location: entry.range.location, length: entry.range.length + (endsWithSeparator ? 1 : 0))
        }
        let styled = changesStyle ? renderer.blocks(next[index...index], trailingSeparator: endsWithSeparator) : renderer.runs(runs, in: block)
        styled.enumerateAttributes(in: NSRange(location: 0, length: styled.length)) { attrs, range, _ in
          storage.setAttributes(attrs, range: NSRange(location: target.location + range.location, length: range.length))
        }
      }
    }
  }

  var selection: InputSelection? { coordinates.selection(input.selectedRange) }

  private func setSelection(_ selection: InputSelection?) {
    guard let selection, let range = coordinates.range(selection) else { return }
    mutating = true
    input.selectedRange = range
    if let index = coordinates.index(of: selection.from.block) {
      var typing = renderer.attributes(projection.blocks[index])
      // In code each line has its place.
      if projection.blocks[index].kind == .codeBlock, let storage, range.location < storage.length {
        typing[.paragraphStyle] = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil)
      }
      input.typingAttributes = typing
    }
    mutating = false
    reportSelection()
  }

  private func reportSelection() {
    refreshTraits()
    guard !answering else { return }
    guard let selection, selection != lastSelection || textFocused != reportedFocus else { return }
    lastSelection = selection
    reportedFocus = textFocused
    emit(NativeEvent(type: "selection", selectionIntent: NativeSelection(revision: projection.revision, selection: selection, focused: textFocused)))
  }

  func textViewDidBeginEditing(_ textView: UITextView) {
    textFocused = true
    reportSelection()
    refreshMention()
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    textFocused = false
    reportSelection()
    refreshMention()
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    guard !mutating, !handlingMarked, markedOverlay == nil else { return }
    if selection != lastSelection { requests.generation += 1 }
    reportSelection()
    refreshMention()
  }

  func textView(_ textView: UITextView, shouldChangeTextInRanges ranges: [NSValue], replacementText text: String) -> Bool {
    // Also while `mutating`: the view's own writes never ask, but moving the caret makes the keyboard finish the keys
    // waiting with it, inside that call. Let through, such a key would be on display and never reach JavaScript.
    if handlingMarked || markedOverlay != nil { return true }
    guard ranges.count == 1, let range = ranges.first?.rangeValue else { refuse(.unsupported); return false }
    if choosesFromList(text) { return false }
    if comment && text == "\n" { pressReturn(); return false }
    // The keyboard's Delete asks to remove what is selected: Backspace, so that a second one behind it goes to the caret.
    if text.isEmpty && range.length > 0 && range == input.selectedRange { submit(.backward); return false }
    // Without a selection it asks to remove what stands before the caret. At the page's start that is nothing, and UIKit
    // goes on to `deleteBackward`. At any other line's start it is the end of the line above, and Backspace there joins the
    // lines or lifts this one out.
    if text.isEmpty && range.length == 0 { return true }
    if text.isEmpty, input.selectedRange == NSRange(location: NSMaxRange(range), length: 0), let target = coordinates.selection(range),
       target.from.block != target.to.block, target.to.offset == 0 {
      submit(.backward)
      return false
    }
    // An input method asks here before it marks the letters it composes. Allowed, they come to `setMarkedText`, or to
    // `insertText` if it does not compose them; both of them are ours. Refused, they would go in as they are.
    // Not while the view writes, when nothing can be composed: the letter goes in as it is, and is not lost.
    if input.composesText && !mutating && range == input.selectedRange && !text.isEmpty && text != "\n" { return true }
    submit(.text(text), range: range)
    return false
  }

  /// `captured`: the range is meant as it is, also if it is the selection, and does not follow the caret.
  func submit(_ action: InputAction, range: NSRange? = nil, captured: Bool = false, returning: Bool = false) {
    if readOnly { refuse(.readOnly); return }
    if comment && action == .text("\n") && !captured && !returning { pressReturn(); return }
    if markedOverlay != nil { finishComposition() }
    // While the view writes, UIKit can name a range that the text no longer has. The key is not lost: it takes what is selected.
    let range = mutating && range.flatMap({ coordinates.selection($0) }) == nil ? nil : range
    guard let target = range.flatMap({ coordinates.selection($0) }) ?? (range == nil ? selection : nil) else {
      refuse(.invalidRange)
      return
    }
    let follow = !captured && action != .task && (range == nil || range == input.selectedRange) && (mutating || requests.busy)
    requests.add(InputRequest(action: action, target: target, generation: requests.generation, received: CACurrentMediaTime(), followsCaret: follow,
                              replacement: range != nil && (captured || range != input.selectedRange)))
    sendNext()
  }

  /// The link prompt opens over the selection, which it returns: its answer is for that text, wherever changes move it.
  func beginLinkPrompt() -> InputSelection? {
    if markedOverlay != nil { finishComposition() }
    guard !readOnly, input.selectedRange.length > 0 || comment, let selection else { refuse(.unsupported); return nil }
    requests.beginPrompt(over: selection)
    return selection
  }

  func cancelLinkPrompt() { requests.endPrompt() }

  /// A nil address removes the link.
  func answerLinkPrompt(_ href: String?) {
    if readOnly { requests.endPrompt(); refuse(.readOnly); return }
    if markedOverlay != nil { finishComposition() }
    requests.answerPrompt(href, now: CACurrentMediaTime())
    sendNext()
  }

  /// Whether everything asked for is on display, so that a range of the display is what the next edit applies to.
  var idle: Bool { !requests.busy && markedOverlay == nil && !resyncing && !drainingDeferred }

  /// Sends every queued request that fits in one batch: text edits inside one block, then at most one other edit. Not
  /// while the view writes: what does so calls it again once the caret is in its place.
  private func sendNext() {
    guard !mutating, !resyncing, markedOverlay == nil, !drainingDeferred else { return }
    let (edits, refusals) = requests.next(in: projection.blocks, coordinates: coordinates, selection: selection, now: CACurrentMediaTime())
    for refusal in refusals { refuse(refusal) }
    if !edits.isEmpty { emit(NativeEvent(type: "edits", revision: projection.revision, edits: edits)) }
  }

  func command(_ command: String) {
    switch command {
    case "bold", "italic", "underline", "strike", "code", "highlight":
      submit(.mark(InputMark.Kind(rawValue: command)!))
    case "link": promptLink()
    case "openLink": openLinkAtSelection()
    case "showAsChip": showLink(as: "chip")
    case "showAsLink": showLink(as: "link")
    case "mention": typeMentionSign()
    case "bullet" where comment, "ordered" where comment, "quote" where comment, "codeBlock" where comment: submit(.format(command))
    case "submit": pressReturn(anywhere: true)
    case "cancel": emit(NativeEvent(type: "cancel"))
    case "paragraph", "heading1", "heading2", "heading3", "bullet", "ordered", "task", "codeBlock":
      submit(.blockType(command))
    case "quote", "divider": submit(.insertBlock(command))
    case "callout": submit(.callout)
    case "toggle": submit(.details)
    case "moveUp": submit(.moveUp)
    case "moveDown": submit(.moveDown)
    case "toggleTask": toggleTaskAtSelection()
    case "softBreak": submit(.softBreak)
    case "indent": submit(.indent)
    case "outdent": submit(.outdent)
    case "undo": submit(.undo)
    case "redo": submit(.redo)
    case "forward": submit(.forward)
    default: break
    }
  }

  private func toggleTaskAtSelection() {
    guard let point = selection?.from, projection.blocks.first(where: { $0.ref == point.block })?.kind == .task,
          let range = coordinates.range(InputSelection(InputPoint(block: point.block, offset: 0))) else { refuse(.unsupported); return }
    submit(.task, range: range)
  }

  var composing: Bool { markedOverlay != nil }

  /// The font the caret at a displayed offset is as tall as: its block's. Nil beside a divider or card.
  func caretFont(at offset: Int) -> UIFont? {
    // Marked text lies outside the projection's offsets.
    let index = markedOverlay.map { coordinates.index(of: $0.target.from.block) } ?? coordinates.entryIndex(at: offset)
    guard let index, !projection.blocks[index].kind.atom else { return nil }
    return renderer.font(of: projection.blocks[index])
  }

  fileprivate var indents: Bool {
    guard let selection, let index = coordinates.index(of: selection.from.block) else { return false }
    return selection.acrossBlocks || projection.blocks[index].kind.indents
  }

  fileprivate func updateMarked(text: String?, change: () -> Void) {
    if handlingMarked || mutating { change(); return }
    let phase: NativeComposition.Phase = markedOverlay == nil ? .begin : .update
    if markedOverlay == nil {
      guard let target = selection, let storage else { refuse(.unsupported); return }
      if target.acrossBlocks {
        if let refusal = BlockRefusals(coordinates: coordinates, blocks: projection.blocks).refusal(across: target) { refuse(refusal); return }
      } else if let reason = coordinates.refuses(target) { refuse(reason); return }
      if text?.isEmpty != false { return }
      if target.acrossBlocks {
        submit(.backward)
        // Refused at once: the selection stays, and nothing is composed over it.
        guard requests.busy else { return }
      }
      let range = input.selectedRange
      markedOverlay = MarkedOverlay(target: target, deletes: target.acrossBlocks, original: storage.attributedSubstring(from: range), range: range, revision: projection.revision)
    }
    handlingMarked = true
    change()
    handlingMarked = false
    if let range = input.activeMarkedRange {
      markedOverlay?.range = range
      if let overlay = markedOverlay {
        emit(NativeEvent(type: "composition", event: NativeComposition(phase: phase, revision: overlay.revision, target: overlay.target, markedLength: range.length)))
      }
      layoutMarkers()
    } else {
      finishComposition(replacement: text ?? "", alreadyUnmarked: true)
    }
  }

  func finishComposition(replacement: String? = nil, alreadyUnmarked: Bool = false) {
    guard let overlay = markedOverlay, let storage else { return }
    let ended = CACurrentMediaTime()
    let candidate = replacement ?? (storage.string as NSString).substring(with: overlay.range)
    if !alreadyUnmarked {
      handlingMarked = true
      input.clearUIKitMarkedText()
      handlingMarked = false
    }
    // UIKit can remove the overlay itself when the IME supplies an empty candidate.
    let oldLength = coordinates.length
    let replacedCount = max(0, storage.length - (oldLength - overlay.original.length))
    write { $0.replaceCharacters(in: NSRange(location: overlay.range.location, length: replacedCount), with: overlay.original) }
    markedOverlay = nil
    setSelection(overlay.target)
    emit(NativeEvent(type: "composition", event: NativeComposition(phase: .end, revision: overlay.revision, target: overlay.target, markedLength: 0)))

    var target: InputSelection? = overlay.target
    // Over several blocks the text waits behind the deletion like any key typed after it: it goes to the caret the
    // deletion leaves, and nowhere if that was refused.
    if overlay.deletes && !candidate.isEmpty {
      requests.add(InputRequest(action: .text(candidate), target: overlay.target, generation: requests.generation, received: ended, followsCaret: true), beforeKeysSince: ended)
    }
    drainingDeferred = true
    for delivery in deferred {
      var blocks = projection.blocks
      for patch in delivery.patches {
        for op in patch.operations {
          let before = blocks
          if (try? op.apply(to: &blocks)) == nil { target = nil; break }
          target = target.flatMap { mapSelection($0, through: op, before: before, next: blocks, mode: .composition) }
        }
      }
      if delivery.snapshot != nil { target = nil }
      receive(delivery)
    }
    deferred.removeAll()
    if needsRestyle { restyle() }
    drainingDeferred = false
    if !candidate.isEmpty && !overlay.deletes {
      if let target, !resyncing {
        // Before the keys the keyboard finished while the caret was put back.
        requests.add(InputRequest(action: .text(candidate), target: target, generation: requests.generation, received: ended, replacement: true), beforeKeysSince: ended)
      } else { refuse(.conflict) }
    }
    sendNext()
  }

  private func millisecondsAtNextFrame(sequence: Int, from start: CFTimeInterval) {
    paint.append((sequence, start, CACurrentMediaTime()))
    guard displayLink == nil else { return }
    let link = CADisplayLink(target: self, selector: #selector(frameDisplayed(_:)))
    displayLink = link
    link.add(to: .main, forMode: .common)
  }

  @objc private func frameDisplayed(_ link: CADisplayLink) {
    // The timestamp describes the last frame. Use a frame that followed the edit.
    for sample in paint where sample.ready <= link.timestamp {
      emit(NativeEvent(type: "timing", sequence: sample.sequence, milliseconds: (link.timestamp - sample.received) * 1_000))
    }
    paint.removeAll { $0.ready <= link.timestamp }
    if paint.isEmpty {
      link.invalidate()
      displayLink = nil
    }
  }

  /// Draws what sits beside the text: list markers, to-do checkboxes, the arrows of toggles, one bar per enclosing quote, the boxes and emoji of
  /// callouts, the boxes of code, and cards over their characters. Only for the blocks TextKit 2 has laid out in its viewport (the visible area
  /// and its overdraw): the views of blocks that leave it are recycled, and nothing here asks TextKit to lay out text
  /// outside it.
  /// The displayed offsets TextKit 2 has laid out as its viewport.
  var viewportOffsets: [Int] {
    guard let layout = input.textLayoutManager, let content = layout.textContentManager,
          let viewport = layout.textViewportLayoutController.viewportRange else { return [] }
    return [content.offset(from: content.documentRange.location, to: viewport.location),
            content.offset(from: content.documentRange.location, to: viewport.endLocation)]
  }

  func refreshDecorations() { layoutMarkers() }

  fileprivate func layoutMarkers() {
    guard !mutating, let layout = input.textLayoutManager, let content = layout.textContentManager else { return }
    layoutPlaceholder()
    var keep = Set<String>()
    defer { recycleDecorations(keeping: keep) }
    // UIKit lays the viewport out in a subview's layout pass, after this one: lay it out now so a jump does not leave the
    // gutter one pass behind. It lays out only the viewport, and nothing when the viewport is current.
    layout.textViewportLayoutController.layoutViewport()
    guard let viewport = layout.textViewportLayoutController.viewportRange else { return }
    let coordinates = coordinates
    // The first and the last fragment of each block, which is one unless the block is code, and whether they hold its first
    // and its last line.
    var visible: [(index: Int, first: NSTextLayoutFragment, last: NSTextLayoutFragment, starts: Bool, ends: Bool)] = []
    layout.enumerateTextLayoutFragments(from: viewport.location, options: []) { fragment in
      guard fragment.rangeInElement.location.compare(viewport.endLocation) == .orderedAscending else { return false }
      var offset = content.offset(from: content.documentRange.location, to: fragment.rangeInElement.location)
      // Below the marked text the lines have moved by what it took the place of, which the projection does not know yet.
      if let start = markedOverlay?.range.location, offset > start { offset += coordinates.length - input.textStorage.length }
      guard let index = coordinates.entryIndex(at: offset) else { return true }
      let entry = coordinates.entries[index]
      let code = entry.block.kind == .codeBlock
      let end = code ? content.offset(from: fragment.rangeInElement.location, to: fragment.rangeInElement.endLocation) + offset : .max
      if code && visible.last?.index == index { (visible[visible.count - 1].last, visible[visible.count - 1].ends) = (fragment, end >= NSMaxRange(entry.range)) }
      else { visible.append((index, fragment, fragment, !code || offset == entry.range.location, end >= NSMaxRange(entry.range))) }
      return true
    }
    let renderer = renderer
    let stale = cardsStale
    cardsStale = false
    let left = input.textContainerInset.left
    let font = renderer.font(appearance?.body)
    for (position, item) in visible.enumerated() {
      let entry = coordinates.entries[item.index]
      let block = entry.block
      let lines = item.last.textLineFragments
      // An empty last line of the Document counts to the fragment before it, as a line without characters.
      guard let firstLine = item.first.textLineFragments.first, let lastLine = lines.last(where: { $0.characterRange.length > 0 }) ?? lines.first else { continue }
      // Layout fragments are placed in text container coordinates, which the inset moves within the text view.
      let top = input.textContainerInset.top + item.first.layoutFragmentFrame.minY
      // The next block's fragment, with the space above it, starts where this one ends.
      let end = input.textContainerInset.top + item.last.layoutFragmentFrame.maxY
      let lastBottom = input.textContainerInset.top + item.last.layoutFragmentFrame.minY + lastLine.typographicBounds.maxY
      // A fragment starts with the space above its block.
      let firstTop = top + firstLine.typographicBounds.minY
      let baseline = firstTop + firstLine.glyphOrigin.y
      // The glyphs sit at the bottom of a line taller than the font: centre what stands beside them on the glyphs, not on the line.
      let glyphMiddle = baseline - (font.ascender + font.descender) / 2
      // So a callout's box, and the bar of a quote around one, stand this much lower than the line for the text to be in
      // their middle, as on the web.
      func sink(_ line: NSTextLineFragment) -> CGFloat {
        guard !block.kind.atom else { return 0 }
        let own = renderer.font(of: block)
        return line.glyphOrigin.y - (own.ascender + own.descender) / 2 - line.typographicBounds.height / 2
      }
      let code = renderer.codeInsets(block)
      if block.kind == .codeBlock {
        let key = "\(block.ref)#code"
        keep.insert(key)
        decoration(key) { CodeBox() }.show(block, from: item.starts ? firstTop + sink(firstLine) - code.top : top,
                                           to: item.ends ? lastBottom + sink(lastLine) + code.bottom : end, left: left, starts: item.starts, renderer: renderer)
      }
      if let callouts = block.callouts {
        for (level, callout) in callouts.enumerated() {
          let key = "\(callout.ref)#callout"
          let padding = renderer.calloutPadding * CGFloat(callouts.count - level)
          // Down to the next block it is one box.
          let upper = callout.first == true && item.starts ? firstTop + sink(firstLine) - code.top - padding : top
          let lower = callout.last == true && item.ends ? lastBottom + sink(lastLine) + code.bottom + padding : end
          let box = decoration(key) { CalloutBox() }
          let insets = renderer.calloutInsets(block, level: level)
          let started = keep.contains(key)
          box.show(from: started ? min(box.frame.minY, upper) : upper, to: lower, left: left + insets.left,
                   width: renderer.width - insets.left - insets.right, level: level)
          keep.insert(key)
          box.backgroundColor = renderer.palette(callout.background, background: true) ?? renderer.fill
          box.layer.cornerRadius = appearance?.calloutRadius ?? 12
          guard callout.first == true, item.starts, let emoji = callout.emoji else { continue }
          let emojiKey = "\(callout.ref)#emoji"
          keep.insert(emojiKey)
          let label = decoration(emojiKey) { CalloutEmoji() }
          label.font = renderer.calloutEmoji
          label.text = emoji
          let height = ceil(label.font.lineHeight)
          label.frame = CGRect(x: left + insets.left + renderer.calloutPadding, y: block.kind.atom || block.kind == .codeBlock ? upper + padding : glyphMiddle - height / 2,
                               width: renderer.calloutEmojiWidth, height: height)
        }
      }
      if block.kind == .card {
        let key = "\(block.ref)#card"
        keep.insert(key)
        var card = markerViews[key] as? CardView
        if card == nil || stale || card?.block != block {
          card = CardView(block: block, renderer: renderer)
          markerViews[key]?.removeFromSuperview()
          markerViews[key] = card
          input.addSubview(card!)
        }
        let width = renderer.atomWidth(block)
        let height = CardView.height(block, renderer: renderer, width: width)
        card!.frame = CGRect(x: left + renderer.atomInsets(block).left, y: baseline - height, width: width, height: height)
        continue
      }
      let quotes = block.quote ?? 0
      for level in 0..<quotes {
        let key = "\(block.ref)#bar\(level)"
        keep.insert(key)
        let bar = decoration(key, spare: &spareBars) { UIView() }
        bar.backgroundColor = renderer.quoteBar
        bar.isAccessibilityElement = false
        // Bridge the space above the next line of the same quote, so the bar reads as one.
        let continues = item.index + 1 < coordinates.entries.count && (coordinates.entries[item.index + 1].block.quote ?? 0) > level
        let next = position + 1 < visible.count && visible[position + 1].index == item.index + 1 ? visible[position + 1].first : nil
        let below = next.map {
          input.textContainerInset.top + $0.layoutFragmentFrame.minY + ($0.textLineFragments.first?.typographicBounds.minY ?? 0)
        } ?? end
        // A quote inside a callout or a toggle stands in it; one around callouts reaches from edge to edge of theirs.
        let callouts = block.callouts ?? []
        let outer = callouts.filter { ($0.quote ?? 0) <= level }.reduce(0) { $0 + renderer.calloutIndent($1) }
          + renderer.toggleIndent(block) { ($0.quote ?? 0) <= level }
        let boxed = callouts.filter { ($0.quote ?? 0) > level }
        let opens = item.index == 0 || (coordinates.entries[item.index - 1].block.quote ?? 0) <= level
        // What the boxes of callouts and of code take above the first line and below the last one.
        let upper = opens && item.starts ? renderer.calloutPadding * CGFloat(boxed.filter { $0.first == true }.count) + code.top : 0
        let lower = renderer.calloutPadding * CGFloat(boxed.filter { $0.last == true }.count) + code.bottom
        // The bar of the line above reaches down to the first line; without that line in the viewport, this one begins above it.
        let start = position == 0 && !opens ? top : firstTop + (upper > 0 ? sink(firstLine) - upper : 0)
        let bottom = continues || !item.ends ? below : lastBottom + (lower > 0 ? sink(lastLine) + lower : 0)
        bar.frame = CGRect(x: left + outer + renderer.quoteIndent * CGFloat(level), y: start, width: 4, height: max(1, bottom - start))
      }
      guard block.kind.list || block.toggle != nil else { continue }
      let key = "\(block.ref)#marker"
      keep.insert(key)
      let textStart = left + renderer.leading(block)
      let column = textStart - renderer.markerWidth
      if block.toggle != nil {
        if markerViews[key] != nil && !(markerViews[key] is DisclosureButton) { markerViews.removeValue(forKey: key)?.removeFromSuperview() }
        let button = decoration(key, spare: &spareArrows) {
          let button = DisclosureButton(type: .custom)
          button.addAction(UIAction { [weak self, weak button] _ in
            guard let ref = button?.ref else { return }
            self?.disclose(ref)
          }, for: .touchUpInside)
          return button
        }
        let own = renderer.font(of: block)
        let middle = baseline - (own.ascender + own.descender) / 2
        layoutArrow(button, of: block, textStart: textStart, middle: middle, renderer: renderer)
        guard entry.range.length == 0, markedOverlay?.target.from.block != block.ref else { continue }
        keep.insert("\(block.ref)#placeholder")
        let placeholder = decoration("\(block.ref)#placeholder") { TitlePlaceholder() }
        placeholder.isAccessibilityElement = false
        placeholder.text = labels["togglePlaceholder"]
        placeholder.font = own
        placeholder.textColor = renderer.arrowColor
        placeholder.frame = CGRect(x: textStart, y: middle - own.lineHeight / 2, width: max(1, renderer.width - renderer.leading(block)), height: ceil(own.lineHeight))
      } else if block.kind == .task {
        if markerViews[key] != nil && !(markerViews[key] is CheckboxButton) { markerViews.removeValue(forKey: key)?.removeFromSuperview() }
        let button = decoration(key, spare: &spareBoxes) {
          let button = CheckboxButton(type: .system)
          button.addAction(UIAction { [weak self, weak button] _ in
            guard let ref = button?.ref else { return }
            self?.toggleTask(ref)
          }, for: .touchUpInside)
          return button
        }
        button.ref = block.ref
        let checked = block.checked == true
        let symbol = UIImage.SymbolConfiguration(pointSize: font.pointSize + 2, weight: .regular)
        button.setImage(UIImage(systemName: checked ? "checkmark.square.fill" : "square", withConfiguration: symbol), for: .normal)
        button.tintColor = checked ? renderer.checkbox : renderer.done
        button.contentHorizontalAlignment = .leading
        button.isEnabled = !readOnly
        button.accessibilityLabel = block.plainText(0, entry.range.length)
        button.accessibilityValue = checked ? labels["checked"] : labels["unchecked"]
        button.accessibilityHint = readOnly ? nil : labels["toggleTodoHint"]
        button.accessibilityTraits = readOnly ? [.button, .notEnabled] : .button
        // As tall as the symbol where large type makes it taller than a finger needs: a lower button squashes it.
        // The button's own size, because it draws a symbol larger than the image says it is.
        let height = max(44, ceil(button.intrinsicContentSize.height))
        button.frame = CGRect(x: column, y: glyphMiddle - height / 2, width: max(44, textStart - column), height: height)
      } else {
        if markerViews[key] != nil && !(markerViews[key] is MarkerLabel) { markerViews.removeValue(forKey: key)?.removeFromSuperview() }
        let label = decoration(key, spare: &spareLabels) {
          let label = MarkerLabel()
          label.textAlignment = .right
          label.adjustsFontSizeToFitWidth = true
          label.minimumScaleFactor = 0.6
          label.isAccessibilityElement = false
          return label
        }
        label.font = font.withMonospacedDigits()
        label.textColor = renderer.textColor(block)
        label.text = block.marker ?? "•"
        label.frame = CGRect(x: column, y: glyphMiddle - font.lineHeight / 2, width: max(1, textStart - column - 6), height: ceil(font.lineHeight))
      }
    }
  }

  /// The view drawn for a key, taken from the spare views of its kind when the key has none yet.
  private func decoration<View: UIView>(_ key: String, spare: inout [View], make: () -> View) -> View {
    if let existing = markerViews[key] as? View { return existing }
    let view = spare.popLast() ?? make()
    markerViews[key] = view
    input.addSubview(view)
    return view
  }

  /// A callout's view for a key: few enough to make again when the callout comes back into view.
  private func decoration<View: UIView>(_ key: String, make: () -> View) -> View {
    var none: [View] = []
    return decoration(key, spare: &none, make: make)
  }

  /// Takes the views of blocks that left the viewport off the text view, keeping markers, bars and checkboxes for reuse.
  private func recycleDecorations(keeping keep: Set<String>) {
    for key in markerViews.keys where !keep.contains(key) {
      guard let view = markerViews.removeValue(forKey: key) else { continue }
      view.removeFromSuperview()
      switch view {
      case let box as CheckboxButton: spareBoxes.append(box)
      case let arrow as DisclosureButton: spareArrows.append(arrow)
      case let label as MarkerLabel: spareLabels.append(label)
      case is CardView, is CalloutBox, is CalloutEmoji, is CodeBox, is TitlePlaceholder: break
      default: spareBars.append(view)
      }
    }
  }

  /// The number of decoration views alive, for the scripted check: bounded by the viewport, not the Document.
  var decorationCount: Int { markerViews.count }
  func checkDecoration(_ key: String) -> Bool { markerViews[key] != nil }

  func toggleTask(_ ref: String) {
    let target = InputSelection(InputPoint(block: ref, offset: 0))
    guard let range = coordinates.range(target) else { return }
    submit(.task, range: range)
  }

  /// The checkbox drawn for a to-do, or the arrow for a title.
  func checkbox(_ ref: String) -> UIButton? { markerViews["\(ref)#marker"] as? UIButton }
}

/// A to-do's checkbox, reused for whichever to-do comes into view.
final class CheckboxButton: UIButton {
  var ref = ""
}

/// A list item's bullet or number.
final class MarkerLabel: UILabel {}

/// The box behind a callout's blocks. It covers those in the viewport, and is rounded where the callout starts and ends.
final class CalloutBox: UIView {
  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isAccessibilityElement = false
    layer.cornerCurve = .continuous
  }

  required init?(coder: NSCoder) { fatalError("Callouts are not archived") }

  /// Behind the text and the views on it, and an inner callout in front of the one around it.
  func show(from top: CGFloat, to bottom: CGFloat, left: CGFloat, width: CGFloat, level: Int) {
    layer.zPosition = CGFloat(level) - 1_000
    frame = CGRect(x: left, y: top, width: max(1, width), height: max(1, bottom - top))
  }
}

/// A callout's emoji, which VoiceOver leaves out as the read view does.
final class CalloutEmoji: UILabel {
  override init(frame: CGRect) {
    super.init(frame: frame)
    isAccessibilityElement = false
    isUserInteractionEnabled = false
  }

  required init?(coder: NSCoder) { fatalError("Callouts are not archived") }
}

private extension UIFont {
  func withMonospacedDigits() -> UIFont {
    let descriptor = fontDescriptor.addingAttributes([
      .featureSettings: [[UIFontDescriptor.FeatureKey.type: kNumberSpacingType, UIFontDescriptor.FeatureKey.selector: kMonospacedNumbersSelector]],
    ])
    return UIFont(descriptor: descriptor, size: pointSize)
  }
}

/// Forwards the system's undo and redo (three-finger gestures, the shortcut bar, ⌘Z) to JavaScript, which owns the history.
final class ForwardingUndoManager: UndoManager {
  weak var owner: DocumentInputView?
  var canUndoNow = false
  var canRedoNow = false

  override init() {
    super.init()
    groupsByEvent = false
    disableUndoRegistration()
  }

  override var canUndo: Bool { canUndoNow && owner?.readOnly == false }
  override var canRedo: Bool { canRedoNow && owner?.readOnly == false }
  override func undo() { owner?.command("undo") }
  override func redo() { owner?.command("redo") }
}

final class DocumentTextView: UITextView {
  weak var owner: DocumentInputView?
  override var undoManager: UndoManager? { owner?.undoForwarder }

  override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
    if recognizer === panGestureRecognizer, owner?.leavesToPage(panGestureRecognizer.velocity(in: self)) == true { return false }
    return super.gestureRecognizerShouldBegin(recognizer)
  }

  var activeMarkedRange: NSRange? {
    guard let range = markedTextRange else { return nil }
    return NSRange(location: offset(from: beginningOfDocument, to: range.start), length: offset(from: range.start, to: range.end))
  }

  /// Whether the keyboard in use writes Japanese or Chinese, which it composes as marked text.
  var composesText: Bool {
    guard let language = textInputMode?.primaryLanguage?.lowercased() else { return false }
    return ["ja", "zh", "yue"].contains { language == $0 || language.hasPrefix($0 + "-") }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    owner?.layoutMarkers()
    owner?.refreshMention()
    owner?.reportHeight()
  }

  /// UIKit's caret fills the line, which is taller than its font. The glyphs sit at the line's bottom: so does the caret.
  override func caretRect(for position: UITextPosition) -> CGRect {
    let line = super.caretRect(for: position)
    guard let font = owner?.caretFont(at: offset(from: beginningOfDocument, to: position)), line.height > font.lineHeight else { return line }
    return CGRect(x: line.minX, y: line.maxY - font.lineHeight, width: line.width, height: font.lineHeight)
  }

  override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
    guard let owner else { super.setMarkedText(markedText, selectedRange: selectedRange); return }
    owner.updateMarked(text: markedText) { super.setMarkedText(markedText, selectedRange: selectedRange) }
  }

  override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
    guard let owner else { super.setAttributedMarkedText(markedText, selectedRange: selectedRange); return }
    owner.updateMarked(text: markedText?.string) { super.setAttributedMarkedText(markedText, selectedRange: selectedRange) }
  }

  override func unmarkText() {
    guard let owner, !owner.handlingMarked, activeMarkedRange != nil else { super.unmarkText(); return }
    owner.finishComposition()
  }

  func clearUIKitMarkedText() { super.unmarkText() }

  override func insertText(_ text: String) {
    guard let owner, !owner.handlingMarked else { super.insertText(text); return }
    if activeMarkedRange != nil { owner.finishComposition(replacement: text) }
    else if !owner.choosesFromList(text) { owner.submit(.text(text)) }
  }

  override func deleteBackward() {
    guard let owner, activeMarkedRange == nil, !owner.handlingMarked else { super.deleteBackward(); return }
    owner.submit(.backward)
  }

  /// Autocorrect, dictation, Find's Replace and plain replacements all arrive here, with a captured range.
  override func replace(_ range: UITextRange, withText text: String) {
    guard let owner, !owner.handlingMarked, activeMarkedRange == nil else { super.replace(range, withText: text); return }
    if let findSession, !findSession.mayReplace(self.text(in: range) ?? "") { return }
    let location = offset(from: beginningOfDocument, to: range.start)
    owner.submit(.text(text), range: NSRange(location: location, length: offset(from: range.start, to: range.end)),
                 captured: findSession != nil) // Replace All sends many at once, and the match on show is selected.
  }

  override var keyCommands: [UIKeyCommand]? {
    guard let owner, !owner.readOnly else { return super.keyCommands }
    var commands = (owner.comment ? Self.commentShortcuts : Self.shortcuts).map { key($0.input, $0.flags, $0.name, owner.labels[$0.name]) }
    if owner.listOpen { commands = DocumentInputView.listKeys.map { key($0.input, [], "list.\($0.name)", "") } + commands }
    else if owner.indents { commands += [key("\t", [], "indent", owner.labels["indent"]), key("\t", .shift, "outdent", owner.labels["outdent"])] }
    return (super.keyCommands ?? []) + commands
  }

  /// The web editor's shortcuts (TipTap's defaults and Nibloft's own ⌘K and ⌘⇧H).
  static let shortcuts: [(input: String, flags: UIKeyModifierFlags, name: String)] = [
    ("b", .command, "bold"), ("i", .command, "italic"), ("u", .command, "underline"), ("s", [.command, .shift], "strike"),
    ("e", .command, "code"), ("h", [.command, .shift], "highlight"), ("k", .command, "link"),
    ("0", [.command, .alternate], "paragraph"), ("1", [.command, .alternate], "heading1"), ("2", [.command, .alternate], "heading2"),
    ("3", [.command, .alternate], "heading3"), ("8", [.command, .shift], "bullet"), ("7", [.command, .shift], "ordered"),
    ("9", [.command, .shift], "task"), ("z", .command, "undo"), ("z", [.command, .shift], "redo"),
    ("\r", .shift, "softBreak"), (UIKeyCommand.inputDelete, [], "forward"),
    (UIKeyCommand.inputUpArrow, [.command, .shift], "moveUp"), (UIKeyCommand.inputDownArrow, [.command, .shift], "moveDown"),
  ]

  /// Those of the web's comments. Escape leaves the comment, unless a list is open.
  static let commentShortcuts: [(input: String, flags: UIKeyModifierFlags, name: String)] = [
    ("b", .command, "bold"), ("i", .command, "italic"), ("e", .command, "code"), ("k", .command, "link"),
    ("8", [.command, .shift], "bullet"), ("7", [.command, .shift], "ordered"), ("b", [.command, .shift], "quote"), ("c", [.command, .alternate], "codeBlock"),
    ("z", .command, "undo"), ("z", [.command, .shift], "redo"), ("\r", .command, "submit"), (UIKeyCommand.inputEscape, [], "cancel"),
    ("\r", .shift, "softBreak"), (UIKeyCommand.inputDelete, [], "forward"),
  ]

  private func key(_ input: String, _ flags: UIKeyModifierFlags, _ name: String, _ title: String) -> UIKeyCommand {
    let command = UIKeyCommand(title: title, action: #selector(dispatchKey(_:)), input: input, modifierFlags: flags, propertyList: name)
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  /// VoiceOver offers these for the line the insertion point is in, beside the actions that UIKit has for text.
  override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
    get {
      guard let owner, !owner.readOnly, !owner.comment else { return super.accessibilityCustomActions }
      return (super.accessibilityCustomActions ?? []) + DocumentInputView.moveCommands.map { name, symbol in
        UIAccessibilityCustomAction(name: owner.labels[name], image: UIImage(systemName: symbol)) { [weak owner] _ in
          owner?.command(name)
          return true
        }
      }
    }
    set { super.accessibilityCustomActions = newValue }
  }

  @objc func dispatchKey(_ command: UIKeyCommand) {
    guard let name = command.propertyList as? String else { return }
    if name.hasPrefix("list.") { owner?.listKey(String(name.dropFirst(5))) } else { owner?.command(name) }
  }

  /// Edit menu and shortcut bar items carry the command name as their property list.
  @objc func runCommand(_ command: UICommand) {
    if let name = command.propertyList as? String { owner?.command(name) }
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    let editable = owner?.readOnly == false
    switch action {
    case #selector(runCommand(_:)), #selector(dispatchKey(_:)): return editable
    case #selector(paste(_:)), #selector(pasteAndMatchStyle(_:)): return editable && (owner?.pasteboard.hasStrings == true || owner?.pastesFiles == true)
    case #selector(cut(_:)): return editable && selectedRange.length > 0
    case #selector(copy(_:)): return selectedRange.length > 0
    case #selector(toggleBoldface(_:)), #selector(toggleItalics(_:)), #selector(toggleUnderline(_:)): return false
    default: return super.canPerformAction(action, withSender: sender)
    }
  }

  override func paste(_ sender: Any?) { owner?.paste(withStructure: true) }
  override func pasteAndMatchStyle(_ sender: Any?) { owner?.paste(withStructure: false) }
  override func copy(_ sender: Any?) { owner?.copy(selectedRange) }

  override func cut(_ sender: Any?) {
    guard let owner, selectedRange.length > 0 else { return }
    // Nothing goes before its copy is on the pasteboard.
    guard owner.copy(selectedRange) else { owner.refuse(.invalidRange); return }
    owner.submit(.backward)
  }
}
