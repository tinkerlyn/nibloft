import ExpoModulesCore
import UIKit

enum InputAction: Equatable {
  case text(String), backward, forward, softBreak, mark(InputMark.Kind), indent, outdent, task, callout, undo, redo
  /// A paste of plain text; a link to set (nil removes it); a text block type; a divider or quote after the block.
  case paste(String), link(String?), blockType(String), insertBlock(String)
  /// What was chosen for an "@" and the word after it, as JSON; the link at a point as a chip, or the chip there as a link.
  case inline(String, expected: String), showLinkAs(String)
}

struct InputRequest {
  var action: InputAction
  var target: InputSelection
  var generation: Int
  var received: CFTimeInterval
  var followsCaret = false
  var replacement = false
  var retry = false
  var conflict = false
}

private struct PendingMember {
  var request: InputRequest
  var sequence: Int
  /// Earlier members of the batch whose inserted text this member's range covers.
  var dependencies: Set<Int>
}

private struct MarkedOverlay {
  var target: InputSelection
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
  private var initialScrollOffset: CGFloat?
  let undoForwarder = ForwardingUndoManager()
  var barItems: [String: UIBarButtonItem] = [:]
  /// The open link prompt and the range selected when it opened.
  var linkPrompt: (alert: UIAlertController, range: NSRange)?
  private var markerViews: [String: UIView] = [:]
  private var spareBars: [UIView] = []
  private var spareLabels: [MarkerLabel] = []
  private var spareBoxes: [CheckboxButton] = []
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
  private var queue: [InputRequest] = []
  /// The batch in flight. Its members' requests keep targets in displayed coordinates, rebased by every patch.
  private var pending: [PendingMember]?
  private var sequence = 0
  private var generation = 0
  private var lastSelection: InputSelection?
  private var textFocused = false
  private var reportedFocus = false
  /// The "@" being typed, for the list JavaScript shows, and whether the list takes the arrow keys, Return and Escape.
  var mention: TypedMention?
  var mentionCount = 0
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
    input.frame = bounds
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

  /// TextKit leaves out the space above the Document's first block, and with it the upper edge of a callout's box there.
  private func insetTop() {
    let top = 12 + renderer.calloutPadding * CGFloat(projection.blocks.first?.callouts?.count ?? 0)
    if input.textContainerInset.top != top { input.textContainerInset.top = top }
  }

  /// How far the on-screen keyboard covers the bottom of the view.
  private(set) var keyboardOverlap: CGFloat = 0

  /// The on-screen keyboard covers the bottom of the text view: its content is inset by the overlap, so the caret and the
  /// last lines scroll above the keyboard. A hardware keyboard's shortcut bar overlaps little or nothing.
  @objc private func keyboardWillChange(_ note: Notification) {
    guard let window, let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
    let hiding = note.name == UIResponder.keyboardWillHideNotification
    let frame = convert(end, from: window.screen.coordinateSpace)
    let overlap = hiding ? 0 : max(0, min(bounds.height, bounds.maxY - frame.minY))
    guard abs(overlap - keyboardOverlap) > 0.5 else { return }
    keyboardOverlap = overlap
    input.contentInset.bottom = overlap
    input.verticalScrollIndicatorInsets.bottom = overlap
    if !hiding && input.isFirstResponder { input.scrollRangeToVisible(input.selectedRange) }
    refreshMention()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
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
    configureShortcutBar()
    restyle()
  }

  func setReadOnly(_ value: Bool) {
    readOnly = value
    input.isEditable = !value
    if value, markedOverlay != nil { finishComposition() }
    if value { endMention() }
    layoutMarkers()
  }

  func setInitialScrollOffset(_ offset: Double) {
    if initialScrollOffset == nil { initialScrollOffset = CGFloat(offset) }
  }

  func emit(_ event: NativeEvent) {
    guard let data = try? JSONEncoder().encode(event) else { return }
    onInputEvent(["json": String(decoding: data, as: UTF8.self)])
  }

  func refuse(_ reason: InputRefusal) {
    emit(NativeEvent(type: "refused", reason: reason))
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
    pending = nil
    queue.removeAll()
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
    switch delivery.type {
    case .snapshot:
      if let snapshot = delivery.snapshot { reset(snapshot) }
    case .remote:
      guard let patch = delivery.patch, apply(patch, remote: true) else { requestSnapshot(); return }
      refreshMention()
    case .state:
      undoForwarder.canUndoNow = delivery.canUndo ?? false
      undoForwarder.canRedoNow = delivery.canRedo ?? false
      // Only on a change: the shortcut bar lays itself out again when an item changes.
      if barItems["undo"]?.isEnabled != undoForwarder.canUndoNow { barItems["undo"]?.isEnabled = undoForwarder.canUndoNow }
      if barItems["redo"]?.isEnabled != undoForwarder.canRedoNow { barItems["redo"]?.isEnabled = undoForwarder.canRedoNow }
    case .acks:
      guard let acks = delivery.acks, let batch = pending, acks.map(\.sequence) == batch.map(\.sequence) else { return }
      var refused = false
      var dropped = Set<Int>()
      var again: [InputRequest] = []
      var signTyped = false
      for (index, ack) in acks.enumerated() {
        if let patch = ack.patch, !apply(patch) { requestSnapshot(); return }
        // The patch above rebased the members still waiting.
        guard let member = pending?[index] else { return }
        let request = member.request
        if ack.status == .applied {
          if let landing = ack.selection, request.generation == generation {
            setSelection(landing)
            if markedOverlay == nil { input.scrollRangeToVisible(input.selectedRange) }
            if case .text(let text) = request.action, text.contains("@") { signTyped = true }
          }
          #if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
          millisecondsAtNextFrame(sequence: member.sequence, from: request.received)
          #endif
        } else if refused {
          // Refused as stale only because an earlier member was. Queue it again against the displayed state, unless
          // its range was computed from text a dropped member inserted.
          if ack.reason != .stale { dropped.insert(index); refuse(ack.reason ?? .unsupported) }
          else if member.dependencies.isDisjoint(with: dropped) { again.append(request) }
          else { dropped.insert(index); refuse(.conflict) }
        } else {
          refused = true
          if ack.reason == .stale && !request.retry && !request.conflict {
            var retry = request
            retry.retry = true
            // Only the first member's target is its resolved target in displayed coordinates.
            if index == 0 { retry.followsCaret = false }
            again.append(retry)
          } else {
            dropped.insert(index)
            refuse(request.conflict ? .conflict : ack.reason ?? .unsupported)
          }
        }
      }
      pending = nil
      queue.insert(contentsOf: again, at: 0)
      if signTyped { beginMention() } else { refreshMention() }
      submitChoice()
    }
    if !drainingDeferred { sendNext() }
  }

  private func apply(_ patch: InputPatch, remote: Bool = false) -> Bool {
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
        followMention(op, before: before, next: next, remote: remote)
        for index in queue.indices {
          let request = queue[index]
          queue[index] = rebased(request, op, before: before, next: next)
        }
        if var members = pending {
          for index in members.indices {
            members[index].request = rebased(members[index].request, op, before: before, next: next)
          }
          pending = members
        }
        render(op, old: current, before: before, next: next, storage: storage)
        let changed = op.type == .replaceBlocks ? nil : op.block.flatMap(current.index(of:))
        current = changed.flatMap { current.updating(next, changed: [$0]) } ?? DocumentCoordinates(next)
      }
      projection = InputSnapshot(revision: patch.revision, blocks: next)
      cachedCoordinates = current
    }
    setSelection(retained)
    // Text of someone else's between the word and the caret: the word is not only the person's any more.
    if remote, let word = mention?.word, selection.map({ $0.to != word.to }) ?? true { endMention() }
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
        storage.replaceCharacters(in: target, with: renderer.runs(runs, in: block))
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

  private func rebased(_ request: InputRequest, _ op: InputOperation, before: [InputBlock], next: [InputBlock]) -> InputRequest {
    var result = request
    if let target = mapSelection(request.target, through: op, before: before, next: next, mode: .edit) {
      result.target = target
    } else {
      result.conflict = true
    }
    return result
  }

  var selection: InputSelection? { coordinates.selection(input.selectedRange) }

  private func setSelection(_ selection: InputSelection?) {
    guard let selection, let range = coordinates.range(selection) else { return }
    mutating = true
    input.selectedRange = range
    if let index = coordinates.index(of: selection.from.block) {
      input.typingAttributes = renderer.attributes(projection.blocks[index])
    }
    mutating = false
    reportSelection()
  }

  private func reportSelection() {
    guard let selection, selection != lastSelection || textFocused != reportedFocus else { return }
    lastSelection = selection
    reportedFocus = textFocused
    emit(NativeEvent(type: "selection", selectionIntent: NativeSelection(revision: projection.revision, selection: selection, focused: textFocused)))
  }

  func textViewDidBeginEditing(_ textView: UITextView) {
    textFocused = true
    reportSelection()
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    textFocused = false
    reportSelection()
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    guard !mutating, !handlingMarked, markedOverlay == nil else { return }
    if selection != lastSelection { generation += 1 }
    reportSelection()
    refreshMention()
  }

  func textView(_ textView: UITextView, shouldChangeTextInRanges ranges: [NSValue], replacementText text: String) -> Bool {
    // Also while `mutating`: the view's own writes never ask, but moving the caret makes the keyboard finish the keys
    // waiting with it, inside that call. Let through, such a key would be on display and never reach JavaScript.
    if handlingMarked || markedOverlay != nil { return true }
    guard ranges.count == 1, let range = ranges.first?.rangeValue else { refuse(.unsupported); return false }
    if choosesFromList(text) { return false }
    // The keyboard's Delete asks to remove what stands before the caret. At the page's start that is nothing, and UIKit goes
    // on to `deleteBackward`. At any other line's start it is the end of the line above, and Backspace there joins the
    // lines or lifts this one out.
    if text.isEmpty && range.length == 0 { return true }
    if text.isEmpty, input.selectedRange == NSRange(location: NSMaxRange(range), length: 0), let target = coordinates.selection(range),
       target.from.block != target.to.block, target.to.offset == 0 {
      submit(.backward)
      return false
    }
    submit(.text(text), range: range)
    return false
  }

  func submit(_ action: InputAction, range: NSRange? = nil) {
    if readOnly { refuse(.readOnly); return }
    if markedOverlay != nil { finishComposition() }
    guard let target = range.flatMap({ coordinates.selection($0) }) ?? (range == nil ? selection : nil) else {
      refuse(.invalidRange)
      return
    }
    let follow = action != .task && (range == nil || range == input.selectedRange) && (mutating || pending != nil || !queue.isEmpty)
    queue.append(InputRequest(action: action, target: target, generation: generation, received: CACurrentMediaTime(), followsCaret: follow,
                              replacement: range != nil && range != input.selectedRange))
    sendNext()
  }

  /// Whether everything asked for is on display, so that a range of the display is what the next edit applies to.
  var idle: Bool { pending == nil && queue.isEmpty && markedOverlay == nil && !resyncing && !drainingDeferred }

  /// Sends every queued request that fits in one batch: text edits inside one block, then at most one other edit. Not
  /// while the view writes: what does so calls it again once the caret is in its place.
  private func sendNext() {
    guard pending == nil, !mutating, !resyncing, markedOverlay == nil, !drainingDeferred, !queue.isEmpty else { return }
    let revision = projection.revision
    var scratch: OptimisticScratch?
    var caret = selection
    var members: [PendingMember] = []
    var edits: [NativeBatchMember] = []
    while !queue.isEmpty {
      var request = queue[0]
      let captured = request.target
      let following = request.followsCaret && request.generation == generation && caret != nil
      if following { request.conflict = false }
      let target: InputSelection?
      if following { target = caret }
      else if let scratch { target = scratch.map(request.target, mode: .edit) }
      else { target = request.target }
      guard let target, !request.conflict else { queue.removeFirst(); refuse(.conflict); continue }
      request.target = target
      let edit: InputEdit?
      do {
        edit = try makeEdit(request, in: scratch?.blocks ?? projection.blocks)
      } catch {
        queue.removeFirst()
        refuse(error as? InputRefusal ?? .unsupported)
        continue
      }
      guard let edit else { queue.removeFirst(); continue }
      let splice = edit.textSplice
      if let scratch, splice != nil, edit.textBlock != scratch.ref { break }
      queue.removeFirst()
      sequence += 1
      var member = PendingMember(request: request, sequence: sequence, dependencies: [])
      // Only the first member's resolved target is in displayed coordinates. Later members keep the target captured
      // against the display, so that they can be queued again against it.
      if !members.isEmpty { member.request.target = captured }
      edits.append(NativeBatchMember(sequence: sequence, edit: edit))
      if let splice, let ref = edit.textBlock {
        if scratch == nil { scratch = OptimisticScratch(projection.blocks, ref: ref) }
        guard var copy = scratch else { members.append(member); break }
        member.dependencies = copy.dependencies(splice.span)
        let previous = caret
        do { try copy.apply(splice.span, text: splice.text, member: members.count) } catch { members.append(member); break }
        scratch = copy
        if request.generation == generation {
          caret = InputSelection(InputPoint(block: ref, offset: splice.span.from + splice.text.utf16.count))
        } else if let previous, let step = copy.operations.last {
          caret = mapSelection(previous, through: step.op, before: step.before, next: step.next, mode: .selection)
        }
        members.append(member)
      } else {
        members.append(member)
        break
      }
    }
    guard !members.isEmpty else { return }
    pending = members
    emit(NativeEvent(type: "edits", revision: revision, edits: edits))
  }

  /// The edit for a request whose target is resolved against `blocks`: the display, or a batch's scratch copy.
  private func makeEdit(_ request: InputRequest, in blocks: [InputBlock]) throws -> InputEdit? {
    let target = request.target
    let point = target.from
    if request.action == .undo { return InputEdit(type: .undo) }
    if request.action == .redo { return InputEdit(type: .redo) }
    let coordinates = BlockRefusals(coordinates: self.coordinates, blocks: blocks)
    guard let index = coordinates.index(of: point.block) else { throw InputRefusal.invalidRange }
    let block = blocks[index]
    if let edit = try blockEdit(request, block: block, index: index, in: blocks) { return edit }
    if let reason = coordinates.refuses(target) { throw reason }
    if target.from.block != target.to.block { throw InputRefusal.unsupported }
    switch request.action {
    case .backward, .forward:
      if point != target.to { return InputEdit(type: .delete, range: target) }
      let backward = request.action == .backward
      let string = block.text as NSString
      if point.offset == (backward ? 0 : string.length) {
        let other = index + (backward ? -1 : 1)
        // Backspace at the start of a list item or a line in a quote or callout lifts it out, which leaves the neighbours alone.
        let lifts = backward && (block.listIndented || (block.quote ?? 0) > 0 || block.callouts?.isEmpty == false)
        guard blocks.indices.contains(other) else { return lifts ? InputEdit(type: .joinBackward, at: point) : nil }
        let adjacent = blocks[other]
        // Backspace after a divider, or forward delete before one, deletes the divider.
        if adjacent.kind == .divider { return InputEdit(type: .deleteBlock, block: adjacent.ref) }
        if !lifts && (adjacent.kind.atom || adjacent.protected?.isEmpty == false || block.protected?.isEmpty == false) { throw InputRefusal.protected }
        return InputEdit(type: backward ? .joinBackward : .joinForward, at: point)
      }
      let span = string.rangeOfComposedCharacterSequence(at: point.offset - (backward ? 1 : 0))
      let deletion = InputSelection(from: InputPoint(block: point.block, offset: span.location), to: InputPoint(block: point.block, offset: NSMaxRange(span)))
      if let reason = coordinates.refuses(deletion) { throw reason }
      return InputEdit(type: .delete, range: deletion)
    case .text(let text):
      if text == "\n" && !request.replacement {
        guard point == target.to else { throw InputRefusal.unsupported }
        if let reason = coordinates.refuses(target, structural: true) { throw reason }
        return InputEdit(type: .split, at: point)
      }
      let normalized = text.replacingOccurrences(of: "\r\n", with: "\u{2028}")
        .replacingOccurrences(of: "\n", with: "\u{2028}").replacingOccurrences(of: "\r", with: "\u{2028}")
      if normalized.contains("\u{fffc}") { throw InputRefusal.invalidText }
      if normalized.utf16.count > Self.insertLimit { throw InputRefusal.tooLarge }
      if normalized.isEmpty { return point == target.to ? nil : InputEdit(type: .delete, range: target) }
      return point == target.to ? InputEdit(type: .insert, at: point, text: normalized) : InputEdit(type: .replace, range: target, text: normalized)
    case .paste(let text):
      let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      if lines.contains("\u{fffc}") { throw InputRefusal.invalidText }
      if lines.utf16.count > Self.insertLimit || lines.split(separator: "\n", omittingEmptySubsequences: false).count > Self.pasteLineLimit {
        throw InputRefusal.tooLarge
      }
      return InputEdit(type: .paste, range: target, text: lines)
    case .softBreak:
      return point == target.to ? InputEdit(type: .insert, at: point, text: "\u{2028}") : InputEdit(type: .replace, range: target, text: "\u{2028}")
    case .mark(let type):
      return InputEdit(type: .toggleMark, range: target, mark: InputMark(type: type, color: type == .highlight ? "yellow" : nil))
    case .link(let href):
      if point == target.to { throw InputRefusal.unsupported }
      return InputEdit(type: .setLink, range: target, href: href)
    case .blockType(let type):
      return InputEdit(type: .setBlockType, at: point, blockType: type)
    case .insertBlock(let type):
      return InputEdit(type: .insertBlock, at: point, blockType: type)
    case .inline(let inline, let expected):
      return InputEdit(type: .insertInline, range: target, expected: expected, inline: inline)
    case .showLinkAs(let style):
      return InputEdit(type: .showLinkAs, at: point, style: style)
    case .indent, .outdent:
      guard block.kind.list else { return nil }
      return InputEdit(type: request.action == .indent ? .indent : .outdent, at: point)
    case .task:
      return InputEdit(type: .toggleTask, at: point)
    case .callout:
      return InputEdit(type: .toggleCallout, at: point)
    case .undo, .redo:
      return nil
    }
  }

  /// The most UTF-16 units one edit may insert and the most lines one paste may hold, as JavaScript refuses.
  static let insertLimit = 24_000
  static let pasteLineLimit = 200

  /// Edits that dividers and cards take: Enter adds a paragraph after either, deleting a divider deletes it whole,
  /// and a selection that covers only a divider deletes it. Nil when the request is not one of these.
  private func blockEdit(_ request: InputRequest, block: InputBlock, index: Int, in blocks: [InputBlock]) throws -> InputEdit? {
    let deleting: Bool
    switch request.action {
    case .backward, .forward: deleting = true
    case .text(let text): deleting = text.isEmpty
    default: deleting = false
    }
    var from = request.target.from
    var to = request.target.to
    if deleting && from != to {
      // Trim the ends that only touch a block's edge, then see whether a divider alone is left.
      if let first = blocks.firstIndex(where: { $0.ref == from.block }), from.offset == blocks[first].text.utf16.count,
         first + 1 < blocks.count, from.block != to.block {
        from = InputPoint(block: blocks[first + 1].ref, offset: 0)
      }
      if let last = blocks.firstIndex(where: { $0.ref == to.block }), to.offset == 0, last > 0, from.block != to.block {
        to = InputPoint(block: blocks[last - 1].ref, offset: blocks[last - 1].text.utf16.count)
      }
      if from.block == to.block, let divider = blocks.first(where: { $0.ref == from.block }), divider.kind == .divider {
        return InputEdit(type: .deleteBlock, block: divider.ref)
      }
      return nil
    }
    guard block.kind.atom, request.target.from == request.target.to else { return nil }
    switch request.action {
    case .text("\n") where !request.replacement:
      return InputEdit(type: .split, at: request.target.from)
    case .backward, .forward:
      if block.kind == .divider { return InputEdit(type: .deleteBlock, block: block.ref) }
      // Backspace right after a card's character, or forward delete before it, would delete the card.
      throw InputRefusal.protected
    case .insertBlock(let type):
      return InputEdit(type: .insertBlock, at: request.target.from, blockType: type)
    default:
      return nil
    }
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
    case "paragraph", "heading1", "heading2", "heading3", "bullet", "ordered", "task":
      submit(.blockType(command))
    case "quote", "divider": submit(.insertBlock(command))
    case "callout": submit(.callout)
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

  fileprivate var inList: Bool {
    selection.flatMap { coordinates.index(of: $0.from.block) }.map { projection.blocks[$0].kind.list } == true
  }

  fileprivate func updateMarked(text: String?, change: () -> Void) {
    if handlingMarked || mutating { change(); return }
    let phase: NativeComposition.Phase = markedOverlay == nil ? .begin : .update
    if markedOverlay == nil {
      guard let target = selection, let storage, target.from.block == target.to.block else { refuse(.unsupported); return }
      if let reason = coordinates.refuses(target) { refuse(reason); return }
      if text?.isEmpty != false { return }
      let range = input.selectedRange
      markedOverlay = MarkedOverlay(target: target, original: storage.attributedSubstring(from: range), range: range, revision: projection.revision)
    }
    handlingMarked = true
    change()
    handlingMarked = false
    if let range = input.activeMarkedRange {
      markedOverlay?.range = range
      if let overlay = markedOverlay {
        emit(NativeEvent(type: "composition", event: NativeComposition(phase: phase, revision: overlay.revision, target: overlay.target, markedLength: range.length)))
      }
    } else {
      finishComposition(replacement: text ?? "", alreadyUnmarked: true)
    }
  }

  fileprivate func finishComposition(replacement: String? = nil, alreadyUnmarked: Bool = false) {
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
    if !candidate.isEmpty {
      if let target, !resyncing {
        // Before the keys the keyboard finished while the caret was put back.
        queue.insert(InputRequest(action: .text(candidate), target: target, generation: generation, received: ended, replacement: true),
                     at: queue.firstIndex { $0.received >= ended } ?? queue.count)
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

  /// Draws what sits beside the text: list markers, to-do checkboxes, one bar per enclosing quote, the boxes and emoji of
  /// callouts, and cards over their characters. Only for the blocks TextKit 2 has laid out in its viewport (the visible area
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
    guard markedOverlay == nil, !mutating, let layout = input.textLayoutManager, let content = layout.textContentManager else { return }
    var keep = Set<String>()
    defer { recycleDecorations(keeping: keep) }
    // UIKit lays the viewport out in a subview's layout pass, after this one: lay it out now so a jump does not leave the
    // gutter one pass behind. It lays out only the viewport, and nothing when the viewport is current.
    layout.textViewportLayoutController.layoutViewport()
    guard let viewport = layout.textViewportLayoutController.viewportRange else { return }
    let coordinates = coordinates
    var visible: [(index: Int, fragment: NSTextLayoutFragment)] = []
    layout.enumerateTextLayoutFragments(from: viewport.location, options: []) { fragment in
      guard fragment.rangeInElement.location.compare(viewport.endLocation) == .orderedAscending else { return false }
      let offset = content.offset(from: content.documentRange.location, to: fragment.rangeInElement.location)
      if let index = coordinates.entryIndex(at: offset) { visible.append((index, fragment)) }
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
      let lines = item.fragment.textLineFragments
      // An empty last line of the Document counts to the fragment before it, as a line without characters.
      guard let firstLine = lines.first, let lastLine = lines.last(where: { $0.characterRange.length > 0 }) ?? lines.first else { continue }
      // Layout fragments are placed in text container coordinates, which the inset moves within the text view.
      let top = input.textContainerInset.top + item.fragment.layoutFragmentFrame.minY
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
      if let callouts = block.callouts {
        // The next block's fragment, with the space above it, starts where this one ends: down to there it is one box.
        let below = top + item.fragment.layoutFragmentFrame.height
        for (level, callout) in callouts.enumerated() {
          let key = "\(callout.ref)#callout"
          let padding = renderer.calloutPadding * CGFloat(callouts.count - level)
          let upper = callout.first == true ? firstTop + sink(firstLine) - padding : top
          let lower = callout.last == true ? top + lastLine.typographicBounds.maxY + sink(lastLine) + padding : below
          let box = decoration(key) { CalloutBox() }
          let insets = renderer.calloutInsets(block, level: level)
          let started = keep.contains(key)
          box.show(from: started ? min(box.frame.minY, upper) : upper, to: lower, left: left + insets.left,
                   width: renderer.width - insets.left - insets.right, level: level)
          keep.insert(key)
          box.backgroundColor = renderer.palette(callout.background, background: true) ?? renderer.fill
          box.layer.cornerRadius = appearance?.calloutRadius ?? 12
          guard callout.first == true, let emoji = callout.emoji else { continue }
          let emojiKey = "\(callout.ref)#emoji"
          keep.insert(emojiKey)
          let label = decoration(emojiKey) { CalloutEmoji() }
          label.font = renderer.calloutEmoji
          label.text = emoji
          let height = ceil(label.font.lineHeight)
          label.frame = CGRect(x: left + insets.left + renderer.calloutPadding, y: block.kind.atom ? upper + padding : glyphMiddle - height / 2,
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
        let next = position + 1 < visible.count && visible[position + 1].index == item.index + 1 ? visible[position + 1].fragment : nil
        let below = next.map {
          input.textContainerInset.top + $0.layoutFragmentFrame.minY + ($0.textLineFragments.first?.typographicBounds.minY ?? 0)
        } ?? top + item.fragment.layoutFragmentFrame.height
        // A quote inside a callout stands in its box; one around callouts reaches from edge to edge of theirs.
        let callouts = block.callouts ?? []
        let outer = callouts.filter { ($0.quote ?? 0) <= level }.reduce(0) { $0 + renderer.calloutIndent($1) }
        let boxed = callouts.filter { ($0.quote ?? 0) > level }
        let opens = item.index == 0 || (coordinates.entries[item.index - 1].block.quote ?? 0) <= level
        let opened = opens ? boxed.filter { $0.first == true }.count : 0
        let closed = boxed.filter { $0.last == true }.count
        let start = firstTop + (opened > 0 ? sink(firstLine) - renderer.calloutPadding * CGFloat(opened) : 0)
        let bottom = continues ? below
          : top + lastLine.typographicBounds.maxY + (closed > 0 ? sink(lastLine) + renderer.calloutPadding * CGFloat(closed) : 0)
        bar.frame = CGRect(x: left + outer + renderer.quoteIndent * CGFloat(level), y: start, width: 4, height: max(1, bottom - start))
      }
      guard block.kind.list else { continue }
      let key = "\(block.ref)#marker"
      keep.insert(key)
      let textStart = left + renderer.leading(block)
      let column = textStart - renderer.markerWidth
      if block.kind == .task {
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
        button.frame = CGRect(x: column, y: glyphMiddle - 22, width: max(44, textStart - column), height: 44)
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
      case let label as MarkerLabel: spareLabels.append(label)
      case is CardView, is CalloutBox, is CalloutEmoji: break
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

  /// The checkbox drawn for a to-do, for the scripted check.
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

  var activeMarkedRange: NSRange? {
    guard let range = markedTextRange else { return nil }
    return NSRange(location: offset(from: beginningOfDocument, to: range.start), length: offset(from: range.start, to: range.end))
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    owner?.layoutMarkers()
    owner?.refreshMention()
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
    let location = offset(from: beginningOfDocument, to: range.start)
    owner.submit(.text(text), range: NSRange(location: location, length: offset(from: range.start, to: range.end)))
  }

  override var keyCommands: [UIKeyCommand]? {
    guard let owner, !owner.readOnly else { return super.keyCommands }
    var commands = Self.shortcuts.map { key($0.input, $0.flags, $0.name, owner.labels[$0.name]) }
    if owner.listOpen { commands = DocumentInputView.listKeys.map { key($0.input, [], "list.\($0.name)", "") } + commands }
    else if owner.inList { commands += [key("\t", [], "indent", owner.labels["indent"]), key("\t", .shift, "outdent", owner.labels["outdent"])] }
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
  ]

  private func key(_ input: String, _ flags: UIKeyModifierFlags, _ name: String, _ title: String) -> UIKeyCommand {
    let command = UIKeyCommand(title: title, action: #selector(dispatchKey(_:)), input: input, modifierFlags: flags, propertyList: name)
    command.wantsPriorityOverSystemBehavior = true
    return command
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
    case #selector(paste(_:)), #selector(pasteAndMatchStyle(_:)): return editable && UIPasteboard.general.hasStrings
    case #selector(cut(_:)): return editable && selectedRange.length > 0
    case #selector(copy(_:)): return selectedRange.length > 0
    case #selector(toggleBoldface(_:)), #selector(toggleItalics(_:)), #selector(toggleUnderline(_:)): return false
    default: return super.canPerformAction(action, withSender: sender)
    }
  }

  override func paste(_ sender: Any?) {
    guard let owner, let text = UIPasteboard.general.string else { return }
    owner.submit(.paste(text))
  }

  override func pasteAndMatchStyle(_ sender: Any?) { paste(sender) }

  override func copy(_ sender: Any?) {
    guard let owner, let text = owner.plainText(selectedRange) else { return }
    UIPasteboard.general.string = text
  }

  override func cut(_ sender: Any?) {
    guard let owner, selectedRange.length > 0 else { return }
    copy(sender)
    owner.submit(.backward)
  }
}
