import ExpoModulesCore
import UIKit

private enum InputAction: Equatable {
  case text(String), backward, forward, softBreak, mark(InputMark.Kind), indent, outdent, task, undo, redo
}

private struct InputRequest {
  var action: InputAction
  var target: InputSelection
  var generation: Int
  var received: CFTimeInterval
  var followsCaret = false
  var replacement = false
  var retry = false
  var conflict = false
}

private struct PendingEdit {
  var request: InputRequest
  var sequence: Int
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
  private(set) var projection = InputSnapshot(revision: -1, blocks: [])
  var coordinates: DocumentCoordinates { DocumentCoordinates(projection.blocks) }
  private var renderer: InputRenderer {
    InputRenderer(appearance: appearance, traits: traitCollection, width: max(1, bounds.width - input.textContainerInset.left - input.textContainerInset.right))
  }
  private var markerViews: [String: UIView] = [:]
  private var lastWidth: CGFloat = 0
  private var needsRestyle = false
  private(set) var mutating = false
  fileprivate var handlingMarked = false
  private var markedOverlay: MarkedOverlay?
  private var deferred: [InputDelivery] = []
  private var drainingDeferred = false
  private var resyncing = false
  private var queue: [InputRequest] = []
  private var pending: PendingEdit?
  private var sequence = 0
  private var generation = 0
  private var lastSelection: InputSelection?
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
    input.accessibilityLabel = "Document body"
    addSubview(input)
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

  private func emit(_ event: NativeEvent) {
    guard let data = try? JSONEncoder().encode(event) else { return }
    onInputEvent(["json": String(decoding: data, as: UTF8.self)])
  }

  private func refuse(_ reason: InputRefusal) {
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
      guard let patch = delivery.patch, apply(patch) else { requestSnapshot(); return }
    case .ack:
      guard let ack = delivery.ack, let pending, ack.sequence == pending.sequence else { return }
      if let patch = ack.patch, !apply(patch) { requestSnapshot(); return }
      let request = self.pending?.request ?? pending.request
      self.pending = nil
      if ack.status == .applied {
        if let landing = ack.selection, request.generation == generation {
          setSelection(landing)
          if markedOverlay == nil { input.scrollRangeToVisible(input.selectedRange) }
        }
        millisecondsAtNextFrame(sequence: pending.sequence, from: request.received)
      } else if ack.reason == .stale && !request.retry && !request.conflict {
        var retry = request
        retry.retry = true
        retry.followsCaret = false
        queue.insert(retry, at: 0)
      } else {
        refuse(request.conflict ? .conflict : ack.reason ?? .unsupported)
      }
    }
    if !drainingDeferred { sendNext() }
  }

  private func apply(_ patch: InputPatch) -> Bool {
    guard !resyncing, patch.base == projection.revision, patch.revision == patch.base + 1 else { return false }
    var next = projection.blocks
    var steps: [(InputOperation, [InputBlock], [InputBlock])] = []
    do {
      for op in patch.operations {
        let before = next
        try op.apply(to: &next)
        steps.append((op, before, next))
      }
      guard !next.isEmpty, Set(next.map(\.ref)).count == next.count else { return false }
    } catch { return false }

    var retained = selection
    let viewport = input.contentOffset
    write { storage in
      for (op, before, next) in steps {
        if let selected = retained { retained = mapped(selected, through: op, before: before, next: next, mode: .selection) }
        for index in queue.indices {
          let request = queue[index]
          queue[index] = rebased(request, op, before: before, next: next)
        }
        if let request = pending?.request {
          pending?.request = rebased(request, op, before: before, next: next)
        }
        render(op, before: before, next: next, storage: storage)
      }
      projection = InputSnapshot(revision: patch.revision, blocks: next)
    }
    setSelection(retained)
    input.setContentOffset(viewport, animated: false)
    layoutMarkers()
    return true
  }

  private func render(_ op: InputOperation, before: [InputBlock], next: [InputBlock], storage: NSTextStorage) {
    let old = DocumentCoordinates(before)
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
      guard let index = before.firstIndex(where: { $0.ref == op.block }), let span = op.range, let runs = op.runs else { return }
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

  private enum Mapping { case selection, edit, composition }

  private func mapped(_ target: InputSelection, through op: InputOperation, before: [InputBlock], next: [InputBlock], mode: Mapping) -> InputSelection? {
    let collapsed = target.from == target.to
    if op.type == .replaceRuns, let span = op.range, let ref = op.block, let runs = op.runs {
      let inserted = runs.reduce(0) { $0 + $1.text.utf16.count }
      let overlaps = target.from.block == ref && target.to.block == ref && span.overlaps(InputSpan(from: target.from.offset, to: target.to.offset))
      if overlaps && mode == .edit { return nil }
      var result = target
      if target.from.block == ref { result.from.offset = span.map(target.from.offset, inserted: inserted, after: true) }
      if collapsed || (overlaps && mode == .composition) { return InputSelection(result.from) }
      if target.to.block == ref { result.to.offset = span.map(target.to.offset, inserted: inserted, after: false) }
      return result.from.block == result.to.block && result.from.offset > result.to.offset ? InputSelection(result.from) : result
    }
    guard op.type == .replaceBlocks else { return target }
    func map(_ point: InputPoint) -> InputPoint? {
      if let surviving = next.first(where: { $0.ref == point.block }) {
        let original = before.first(where: { $0.ref == point.block })
        if mode != .selection && (original?.text.sameUTF16(as: surviving.text) != true || original?.kind != surviving.kind || original?.protected != surviving.protected) { return nil }
        var offset = min(point.offset, surviving.text.utf16.count)
        if !surviving.text.scalarBoundary(offset) { offset -= 1 }
        return InputPoint(block: point.block, offset: offset)
      }
      guard mode == .selection, !next.isEmpty else { return nil }
      let replacement = next[min(op.index ?? 0, next.count - 1)]
      return InputPoint(block: replacement.ref, offset: 0)
    }
    guard let from = map(target.from), let to = map(target.to) else { return nil }
    let result = InputSelection(from: from, to: to)
    return DocumentCoordinates(next).range(result) != nil ? result : InputSelection(from)
  }

  private func rebased(_ request: InputRequest, _ op: InputOperation, before: [InputBlock], next: [InputBlock]) -> InputRequest {
    var result = request
    if let target = mapped(request.target, through: op, before: before, next: next, mode: .edit) {
      result.target = target
    } else {
      result.conflict = true
    }
    return result
  }

  fileprivate var selection: InputSelection? { coordinates.selection(input.selectedRange) }

  private func setSelection(_ selection: InputSelection?) {
    guard let selection, let range = coordinates.range(selection) else { return }
    mutating = true
    input.selectedRange = range
    if let block = projection.blocks.first(where: { $0.ref == selection.from.block }) {
      input.typingAttributes = renderer.attributes(block)
    }
    mutating = false
    reportSelection()
  }

  private func reportSelection() {
    guard let selection, selection != lastSelection else { return }
    lastSelection = selection
    emit(NativeEvent(type: "selection", selectionIntent: NativeSelection(revision: projection.revision, selection: selection)))
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    guard !mutating, !handlingMarked, markedOverlay == nil else { return }
    if selection != lastSelection { generation += 1 }
    reportSelection()
  }

  func textView(_ textView: UITextView, shouldChangeTextInRanges ranges: [NSValue], replacementText text: String) -> Bool {
    if mutating || handlingMarked || markedOverlay != nil { return true }
    guard ranges.count == 1, let range = ranges.first?.rangeValue else { refuse(.unsupported); return false }
    submit(.text(text), range: range)
    return false
  }

  fileprivate func submit(_ action: InputAction, range: NSRange? = nil) {
    if markedOverlay != nil { finishComposition() }
    guard let target = range.flatMap({ coordinates.selection($0) }) ?? (range == nil ? selection : nil) else {
      refuse(.invalidRange)
      return
    }
    let follow = action != .task && (range == nil || range == input.selectedRange) && (pending != nil || !queue.isEmpty)
    queue.append(InputRequest(action: action, target: target, generation: generation, received: CACurrentMediaTime(), followsCaret: follow,
                              replacement: range != nil && range != input.selectedRange))
    sendNext()
  }

  private func sendNext() {
    guard pending == nil, !resyncing, markedOverlay == nil, !drainingDeferred else { return }
    while !queue.isEmpty {
      var request = queue.removeFirst()
      if request.followsCaret && request.generation == generation, let selection {
        request.target = selection
        request.conflict = false
      }
      if request.conflict { refuse(.conflict); continue }
      do {
        guard let edit = try makeEdit(request) else { continue }
        sequence += 1
        pending = PendingEdit(request: request, sequence: sequence)
        emit(NativeEvent(type: "edit", intent: NativeIntent(revision: projection.revision, sequence: sequence, edit: edit)))
        return
      } catch let reason as InputRefusal {
        refuse(reason)
      } catch {
        refuse(.unsupported)
      }
    }
  }

  private func makeEdit(_ request: InputRequest) throws -> InputEdit? {
    let target = request.target
    let point = target.from
    if request.action == .undo { return InputEdit(type: .undo) }
    if request.action == .redo { return InputEdit(type: .redo) }
    guard let index = projection.blocks.firstIndex(where: { $0.ref == point.block }) else { throw InputRefusal.invalidRange }
    let block = projection.blocks[index]
    if let reason = coordinates.refuses(target) { throw reason }
    if target.from.block != target.to.block { throw InputRefusal.unsupported }
    switch request.action {
    case .backward, .forward:
      if point != target.to { return InputEdit(type: .delete, range: target) }
      let backward = request.action == .backward
      let string = block.text as NSString
      if point.offset == (backward ? 0 : string.length) {
        let other = index + (backward ? -1 : 1)
        guard projection.blocks.indices.contains(other) else { return nil }
        let adjacent = projection.blocks[other]
        if adjacent.kind.atom || adjacent.protected?.isEmpty == false || block.protected?.isEmpty == false { throw InputRefusal.protected }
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
      if normalized.isEmpty { return point == target.to ? nil : InputEdit(type: .delete, range: target) }
      return point == target.to ? InputEdit(type: .insert, at: point, text: normalized) : InputEdit(type: .replace, range: target, text: normalized)
    case .softBreak:
      return InputEdit(type: .replace, range: target, text: "\u{2028}")
    case .mark(let type):
      return InputEdit(type: .toggleMark, range: target, mark: InputMark(type: type))
    case .indent, .outdent:
      guard block.kind.list else { return nil }
      return InputEdit(type: request.action == .indent ? .indent : .outdent, at: point)
    case .task:
      return InputEdit(type: .toggleTask, at: point)
    case .undo, .redo:
      return nil
    }
  }

  func command(_ command: String) {
    switch command {
    case "bold": submit(.mark(.bold))
    case "italic": submit(.mark(.italic))
    case "underline": submit(.mark(.underline))
    case "softBreak": submit(.softBreak)
    case "indent": submit(.indent)
    case "outdent": submit(.outdent)
    case "undo": submit(.undo)
    case "redo": submit(.redo)
    case "forward": submit(.forward)
    default: break
    }
  }

  fileprivate var inList: Bool {
    projection.blocks.first(where: { $0.ref == selection?.from.block })?.kind.list == true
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
      if let patch = delivery.patch ?? delivery.ack?.patch {
        var blocks = projection.blocks
        for op in patch.operations {
          let before = blocks
          if (try? op.apply(to: &blocks)) == nil { target = nil; break }
          target = target.flatMap { mapped($0, through: op, before: before, next: blocks, mode: .composition) }
        }
      }
      if delivery.snapshot != nil { target = nil }
      receive(delivery)
    }
    deferred.removeAll()
    drainingDeferred = false
    if needsRestyle { restyle() }
    if !candidate.isEmpty {
      if let target, !resyncing {
        queue.append(InputRequest(action: .text(candidate), target: target, generation: generation, received: CACurrentMediaTime(), replacement: true))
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

  fileprivate func layoutMarkers() {
    guard markedOverlay == nil, !mutating else { return }
    var keep = Set<String>()
    for entry in coordinates.entries where entry.block.kind.list || entry.block.kind == .quote {
      guard let position = input.position(from: input.beginningOfDocument, offset: entry.range.location) else { continue }
      let caret = input.convert(input.caretRect(for: position), from: input.textInputView)
      let block = entry.block
      keep.insert(block.ref)
      let end = input.textContainerInset.left + renderer.leading(block)
      let touchWidth: CGFloat = 44
      let box = CGRect(x: max(0, end - touchWidth), y: caret.midY - 18, width: touchWidth, height: 44)
      if block.kind == .task {
        let button = (markerViews[block.ref] as? UIButton) ?? UIButton(type: .system)
        if button.superview == nil {
          button.addAction(UIAction { [weak self] _ in self?.toggleTask(block.ref) }, for: .touchUpInside)
          replaceMarker(button, at: block.ref)
        }
        button.setImage(UIImage(systemName: block.checked == true ? "checkmark.square.fill" : "square"), for: .normal)
        button.tintColor = block.checked == true ? renderer.tint : renderer.secondary
        button.accessibilityLabel = block.checked == true ? "Completed task. Mark incomplete" : "Incomplete task. Mark complete"
        button.frame = box
      } else {
        let label = (markerViews[block.ref] as? UILabel) ?? UILabel()
        if label.superview == nil { replaceMarker(label, at: block.ref) }
        label.font = renderer.font(appearance?.body)
        label.textColor = renderer.secondary
        label.textAlignment = .right
        label.text = block.kind == .ordered ? "\(block.number ?? 1)." : block.kind == .quote ? "│" : "•"
        label.frame = CGRect(x: box.minX, y: box.minY, width: max(1, end - box.minX - 8), height: box.height)
        label.isAccessibilityElement = false
      }
    }
    for ref in markerViews.keys.filter({ !keep.contains($0) }) { markerViews.removeValue(forKey: ref)?.removeFromSuperview() }
  }

  private func replaceMarker(_ view: UIView, at ref: String) {
    markerViews[ref]?.removeFromSuperview()
    markerViews[ref] = view
    input.addSubview(view)
  }

  private func toggleTask(_ ref: String) {
    let target = InputSelection(InputPoint(block: ref, offset: 0))
    guard let range = coordinates.range(target) else { return }
    submit(.task, range: range)
  }
}

final class DocumentTextView: UITextView {
  weak var owner: DocumentInputView?
  override var undoManager: UndoManager? { nil }

  var activeMarkedRange: NSRange? {
    guard let range = markedTextRange else { return nil }
    return NSRange(location: offset(from: beginningOfDocument, to: range.start), length: offset(from: range.start, to: range.end))
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    owner?.layoutMarkers()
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
    guard let owner, !owner.handlingMarked, !owner.mutating else { super.insertText(text); return }
    if activeMarkedRange != nil { owner.finishComposition(replacement: text) }
    else { owner.submit(.text(text)) }
  }

  override func deleteBackward() {
    guard let owner, activeMarkedRange == nil, !owner.handlingMarked else { super.deleteBackward(); return }
    owner.submit(.backward)
  }

  override func replace(_ range: UITextRange, withText text: String) {
    guard let owner, !owner.handlingMarked, !owner.mutating, activeMarkedRange == nil else { super.replace(range, withText: text); return }
    let location = offset(from: beginningOfDocument, to: range.start)
    owner.submit(.text(text), range: NSRange(location: location, length: offset(from: range.start, to: range.end)))
  }

  override var keyCommands: [UIKeyCommand]? {
    var commands = [
      key("b", .command, "bold"), key("i", .command, "italic"), key("u", .command, "underline"),
      key("z", .command, "undo"), key("z", [.command, .shift], "redo"),
      key("\r", .shift, "softBreak"), key(UIKeyCommand.inputDelete, [], "forward"),
    ]
    if owner?.inList == true { commands += [key("\t", [], "indent"), key("\t", .shift, "outdent")] }
    return (super.keyCommands ?? []) + commands
  }

  private func key(_ input: String, _ flags: UIKeyModifierFlags, _ name: String) -> UIKeyCommand {
    let command = UIKeyCommand(title: name, action: #selector(dispatchKey(_:)), input: input, modifierFlags: flags, propertyList: name)
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  @objc func dispatchKey(_ command: UIKeyCommand) {
    if let name = command.propertyList as? String { owner?.command(name) }
  }
}
