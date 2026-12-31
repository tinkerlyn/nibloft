import Foundation

enum InputAction: Equatable {
  case text(String), backward, forward, softBreak, mark(InputMark.Kind), indent, outdent, task, callout, details, moveUp, moveDown, undo, redo
  /// A paste of text, `copied` with its structure if an editor of ours copied it.
  case paste(String, copied: CopiedForms? = nil)
  /// A link to set (nil removes it); a text block type; a divider or quote after the block.
  case link(String?), blockType(String), insertBlock(String)
  /// What was chosen for an "@" and the word after it, as JSON; the link at a point as a chip, or the chip there as a link.
  case inline(String, expected: String), showLinkAs(String)
  /// In a comment: "bullet", "ordered", "quote" or "codeBlock" for the lines that are selected, or none of it any more.
  case format(String)

  /// Undo and redo are made nowhere in particular: no change is in their way.
  var history: Bool { self == .undo || self == .redo }
  /// The selected blocks change places with the one above or below them.
  var move: Bool { self == .moveUp || self == .moveDown }
  var link: Bool { if case .link = self { return true } else { return false } }

  /// What it makes of the lines of several blocks. Nil for what is asked for in one: a divider, code, a to-do's check.
  var format: String? {
    switch self {
    case .blockType(let type): return type == "codeBlock" ? nil : type
    case .insertBlock(let type): return type == "quote" ? type : nil
    case .callout: return "callout"
    case .indent: return "indent"
    case .outdent: return "outdent"
    default: return nil
    }
  }
}

/// The forms of copied content beside its text: this app's own, as JSON, and the web editor's HTML.
struct CopiedForms: Equatable {
  var fragment: String?
  var html: String?
}

struct InputRequest {
  var action: InputAction
  var target: InputSelection
  var generation: Int
  var received: Double
  var followsCaret = false
  var replacement = false
  var retry = false
  /// Whose change was the first in the way of it.
  var conflict: Author?
}

/// The requests JavaScript has not answered yet: those that wait, and the batch in flight. It decides what each of them
/// still targets once other changes have arrived, and what is refused. No UIKit, so that these rules have unit tests
/// (`test/document/input`).
struct InputQueue {
  struct Member {
    var request: InputRequest
    var sequence: Int
    /// Earlier members of the batch whose inserted text this member's range covers.
    var dependencies: Set<Int>
  }

  private(set) var waiting: [InputRequest] = []
  /// The batch in flight. Its members' requests keep targets in displayed coordinates, rebased by every patch.
  private(set) var pending: [Member]?
  /// Counts the person's selection changes.
  var generation = 0
  /// The text is a comment: an address without words for it is put in as a link of its own.
  var comment = false
  private var sequence = 0
  /// The refusals of the batch being answered: whether there was one, the members it takes along, those to queue again.
  private var refused = false
  private var dropped = Set<Int>()
  private var again: [InputRequest] = []
  /// The selection over several blocks that an edit was last refused for because someone else changed it, and when.
  private var changed: (generation: Int, at: Double)?
  /// For how long after that refusal, in seconds, further edits over the same selection are refused with it: the keys of
  /// a burst, pressed before the person can have seen the change.
  static let pause = 1.0

  var busy: Bool { pending != nil || !waiting.isEmpty }

  /// Adds a request behind the others. One that comes during a delivery was made for the selection `beginDelivery` took.
  mutating func add(_ request: InputRequest) {
    var request = request
    // An autocorrection names a word of its own; no autocorrection reaches over several blocks.
    if let shown, !request.action.history, request.action != .task, !request.replacement || request.target.acrossBlocks {
      let caretGone = shown.conflict != nil && shown.target.from == shown.target.to
      request.target = caretGone ? InputSelection(request.target.from) : shown.target
      request.conflict = caretGone ? nil : shown.conflict
      request.followsCaret = true
      request.replacement = false
    }
    waiting.append(request)
  }

  /// Adds a request that was made before the keys received since `moment`.
  mutating func add(_ request: InputRequest, beforeKeysSince moment: Double) {
    waiting.insert(request, at: waiting.firstIndex { $0.received >= moment } ?? waiting.count)
  }

  /// What was selected when the delivery being applied arrived, moved through it as a request is. UIKit can hand over a
  /// key while the view applies a delivery. The person pressed it over that selection, and not over what the view has
  /// selected halfway.
  private var shown: InputRequest?

  mutating func beginDelivery(over selection: InputSelection?) {
    shown = selection.map { InputRequest(action: .backward, target: $0, generation: generation, received: 0, followsCaret: true) }
  }

  mutating func endDelivery() { shown = nil }

  /// What the link prompt was opened over, moved through every change until the person answers it.
  private var prompted: InputRequest?

  mutating func beginPrompt(over selection: InputSelection) {
    prompted = InputRequest(action: .link(nil), target: selection, generation: generation, received: 0)
  }

  mutating func endPrompt() { prompted = nil }

  /// Adds the prompt's answer behind the other requests: a link for the text it was opened over, nil to remove it.
  mutating func answerPrompt(_ href: String?, now: Double) {
    guard var request = prompted else { return }
    prompted = nil
    request.action = .link(href)
    request.received = now
    waiting.append(request)
  }

  mutating func clear() {
    // Another text altogether, and nothing says what changed.
    shown?.conflict = .others
    prompted?.conflict = .others
    waiting.removeAll()
    pending = nil
    startAnswers()
  }

  private mutating func startAnswers() {
    refused = false
    dropped = []
    again = []
  }

  /// Moves every target through one operation of a patch.
  mutating func rebase(through op: InputOperation, before: [InputBlock], next: [InputBlock], by author: Author) {
    func rebased(_ request: InputRequest) -> InputRequest {
      if request.action.history { return request }
      var result = request
      if let target = mapSelection(request.target, through: op, before: before, next: next, mode: .edit(by: author)) {
        result.target = target
      } else if result.conflict == nil {
        result.conflict = author
      }
      return result
    }
    waiting = waiting.map(rebased)
    shown = shown.map(rebased)
    prompted = prompted.map(rebased)
    pending = pending?.map { Member(request: rebased($0.request), sequence: $0.sequence, dependencies: $0.dependencies) }
  }

  // Answers

  func awaits(_ acks: [InputAcknowledgment]) -> Bool { pending.map { $0.map(\.sequence) == acks.map(\.sequence) } ?? false }

  /// The member at `index` was applied and left the caret or the selection at `landing`. Edits over several blocks that
  /// were asked for over the same selection since go there: that edit took the place of their range, moved its blocks or
  /// made its lines other blocks, or an undo changed what is in it.
  mutating func applied(_ index: Int, landing: InputSelection) {
    guard let member = pending?[index].request, !landing.acrossBlocks || !member.action.history else { return }
    let tookPlace = !member.action.history && member.target.acrossBlocks
    func landed(_ request: InputRequest) -> InputRequest {
      guard request.followsCaret, request.generation == member.generation, request.target.acrossBlocks, !request.action.history,
            request.conflict == .person || (tookPlace && request.conflict == nil) else { return request }
      var result = request
      result.target = landing
      result.conflict = nil
      return result
    }
    waiting = waiting.map(landed)
    shown = shown.map(landed)
  }

  /// Takes the refusal of the member at `index`: the reason to report, or nil when the request is queued again.
  mutating func settle(_ ack: InputAcknowledgment, at index: Int, now: Double) -> RefusedInput? {
    guard let member = pending?[index] else { return nil }
    let request = member.request
    if refused {
      // Refused as stale only because an earlier member was. Queue it again against the displayed state, unless
      // its range was computed from text a dropped member inserted.
      if ack.reason == .stale && member.dependencies.isDisjoint(with: dropped) { again.append(request); return nil }
      dropped.insert(index)
      return ack.reason == .stale ? RefusedInput(reason: .conflict) : RefusedInput(reason: ack.reason ?? .unsupported, name: ack.name)
    }
    refused = true
    if ack.reason == .stale && !request.retry && request.conflict == nil {
      var retry = request
      retry.retry = true
      // Only the first member's target is its resolved target in displayed coordinates.
      if index == 0 { retry.followsCaret = false }
      again.append(retry)
      return nil
    }
    dropped.insert(index)
    return request.conflict != nil ? conflict(request, now: now) : RefusedInput(reason: ack.reason ?? .unsupported, name: ack.name)
  }

  /// The refusal of a request that something changed under. For a link it is told, as the person has just written its
  /// address; over several blocks it is told too, and holds back what follows.
  private mutating func conflict(_ request: InputRequest, now: Double) -> RefusedInput {
    let across = request.target.acrossBlocks
    if across { changed = (request.generation, now) }
    return RefusedInput(reason: across || request.action.link ? .changed : .conflict)
  }

  /// The batch is answered: what is queued again goes first.
  mutating func finish() {
    pending = nil
    waiting.insert(contentsOf: again, at: 0)
    startAnswers()
  }

  // Batches

  /// The next batch: every waiting request that fits in one, text edits inside one block, then at most one other edit.
  /// Nothing while a batch is in flight. `refusals` are the requests dropped on the way.
  mutating func next(in blocks: [InputBlock], coordinates: DocumentCoordinates, selection: InputSelection?,
                     now: Double) -> (edits: [NativeBatchMember], refusals: [RefusedInput]) {
    guard pending == nil else { return ([], []) }
    var scratch: OptimisticScratch?
    var caret = selection
    var members: [Member] = []
    var edits: [NativeBatchMember] = []
    var refusals: [RefusedInput] = []
    while !waiting.isEmpty {
      var request = waiting[0]
      let captured = request.target
      // A key that follows the caret is made where the caret is now. One pressed over several blocks keeps the range the
      // person saw, until an earlier key took their place (`applied`). One pressed at a caret or in one block does not
      // spread over a range that an undo has selected since.
      let follows = !request.action.history && request.followsCaret && request.generation == generation && caret != nil && !request.target.acrossBlocks
      let following = follows && caret?.acrossBlocks == false
      if following { request.conflict = nil }
      else if follows {
        waiting.removeFirst()
        refusals.append(RefusedInput(reason: .changed))
        continue
      }
      let held = changed.map { $0.generation == request.generation && request.received < $0.at + Self.pause } ?? false
      if held && !request.action.history && request.target.acrossBlocks { request.conflict = .others }
      let target: InputSelection?
      if following { target = caret }
      else if let scratch, !request.action.history { target = scratch.map(request.target) }
      else { target = request.target }
      guard let target, request.conflict == nil else { waiting.removeFirst(); refusals.append(conflict(request, now: max(now, request.received))); continue }
      request.target = target
      let edit: InputEdit?
      do {
        edit = try makeEdit(request, in: scratch?.blocks ?? blocks, coordinates: coordinates)
      } catch {
        waiting.removeFirst()
        refusals.append(error as? RefusedInput ?? RefusedInput(reason: error as? InputRefusal ?? .unsupported))
        continue
      }
      guard let edit else { waiting.removeFirst(); continue }
      let splice = edit.textSplice
      if let scratch, splice != nil, edit.textBlock != scratch.ref { break }
      waiting.removeFirst()
      sequence += 1
      var member = Member(request: request, sequence: sequence, dependencies: [])
      // Only the first member's resolved target is in displayed coordinates. Later members keep the target captured
      // against the display, so that they can be queued again against it.
      if !members.isEmpty { member.request.target = captured }
      edits.append(NativeBatchMember(sequence: sequence, edit: edit))
      if let splice, let ref = edit.textBlock {
        if scratch == nil { scratch = OptimisticScratch(blocks, ref: ref) }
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
    if !members.isEmpty { pending = members }
    return (edits, refusals)
  }

  /// The edit for a request whose target is resolved against `blocks`: the display, or a batch's scratch copy.
  private func makeEdit(_ request: InputRequest, in blocks: [InputBlock], coordinates: DocumentCoordinates) throws -> InputEdit? {
    let target = request.target
    let point = target.from
    if request.action == .undo { return InputEdit(type: .undo) }
    if request.action == .redo { return InputEdit(type: .redo) }
    let coordinates = BlockRefusals(coordinates: coordinates, blocks: blocks)
    guard let index = coordinates.index(of: point.block) else { throw InputRefusal.invalidRange }
    let block = blocks[index]
    // Whole blocks move, dividers and cards too. Whether they can is for JavaScript to say, which knows what is in them.
    if case .format(let format) = request.action { return InputEdit(type: .formatBlocks, range: target, format: format) }
    if request.action.move { return InputEdit(type: .moveBlock, range: target, direction: request.action == .moveUp ? "up" : "down") }
    if let edit = try blockEdit(request, block: block, index: index, in: blocks) { return edit }
    if target.acrossBlocks {
      // The on-screen keyboard's Tab is typed text.
      let tab = request.action == .text("\t") && !request.replacement
      if let format = tab ? "indent" : request.action.format {
        let last = coordinates.index(of: target.to.block) ?? index
        // Only lines of a list have a depth.
        if format.hasSuffix("dent") && !blocks[index...max(index, last)].contains(where: \.listIndented) { throw InputRefusal.unsupported }
        return InputEdit(type: .formatBlocks, range: target, format: format)
      }
      switch request.action {
      case .backward, .forward, .text, .paste, .softBreak:
        if let refusal = coordinates.refusal(across: target) { throw refusal }
      // JavaScript knows which cards these are passed over, and names one in the way.
      case .mark, .link: break
      default: throw InputRefusal.unsupported
      }
    } else if let reason = coordinates.refuses(target) { throw reason }
    if block.kind == .codeBlock, !target.acrossBlocks, let edit = codeEdit(request) { return edit }
    switch request.action {
    case .backward, .forward:
      if point != target.to { return InputEdit(type: .delete, range: target) }
      let backward = request.action == .backward
      let string = block.text as NSString
      if point.offset == (backward ? 0 : string.length) {
        let other = index + (backward ? -1 : 1)
        // Backspace at the start of a list item or a line in a quote, callout or toggle lifts it out, which leaves the
        // neighbours alone, and at the start of a toggle's title it takes the toggle away around its lines.
        let lifts = backward && (block.listIndented || (block.quote ?? 0) > 0 || block.callouts?.isEmpty == false || block.toggles?.isEmpty == false)
        guard blocks.indices.contains(other) else { return lifts ? InputEdit(type: .joinBackward, at: point) : nil }
        let adjacent = blocks[other]
        // Backspace after a divider, or forward delete before one, deletes the divider.
        if adjacent.kind == .divider && !(backward && block.toggle != nil) { return InputEdit(type: .deleteBlock, block: adjacent.ref) }
        if !lifts && (adjacent.kind.atom || adjacent.protected?.isEmpty == false || block.protected?.isEmpty == false) { throw InputRefusal.protected }
        return InputEdit(type: backward ? .joinBackward : .joinForward, at: point)
      }
      let span = string.rangeOfComposedCharacterSequence(at: point.offset - (backward ? 1 : 0))
      let deletion = InputSelection(from: InputPoint(block: point.block, offset: span.location), to: InputPoint(block: point.block, offset: NSMaxRange(span)))
      if let reason = coordinates.refuses(deletion) { throw reason }
      return InputEdit(type: .delete, range: deletion)
    case .text(let text):
      if text == "\n" && !request.replacement {
        // The range goes and its place is split: a paste of two empty lines.
        if target.acrossBlocks { return InputEdit(type: .paste, range: target, text: "\n") }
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
    case .paste(let text, let copied):
      if text.utf16.count > Self.formLimit { throw InputRefusal.tooLarge }
      let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      // How much of a copy goes in is JavaScript's to say: it can be less than its text.
      if let copied { return InputEdit(type: .paste, range: target, text: lines, fragment: copied.fragment, html: copied.html) }
      if lines.contains("\u{fffc}") { throw InputRefusal.invalidText }
      // In code the lines are text of one block.
      let blocks = block.kind == .codeBlock ? 1 : lines.split(separator: "\n", omittingEmptySubsequences: false).count
      if lines.utf16.count > Self.insertLimit || blocks > Self.pasteLineLimit {
        throw InputRefusal.tooLarge
      }
      return InputEdit(type: .paste, range: target, text: lines)
    case .softBreak:
      return point == target.to ? InputEdit(type: .insert, at: point, text: "\u{2028}") : InputEdit(type: .replace, range: target, text: "\u{2028}")
    case .mark(let type):
      return InputEdit(type: .toggleMark, range: target, mark: InputMark(type: type, color: type == .highlight ? "yellow" : nil))
    case .link(let href):
      if point == target.to && !comment { throw InputRefusal.unsupported }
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
    case .details:
      return InputEdit(type: .toggleDetails, at: point)
    case .moveUp, .moveDown, .undo, .redo, .format:
      return nil
    }
  }

  /// The most UTF-16 units one edit may insert and the most lines one paste may hold, as JavaScript refuses.
  static let insertLimit = 24_000
  static let pasteLineLimit = 200
  /// The most of any form of a copy that crosses to JavaScript, its text included.
  static let formLimit = 1 << 20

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
}
