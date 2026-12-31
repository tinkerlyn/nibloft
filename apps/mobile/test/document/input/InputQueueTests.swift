// Compiled with the document input's UIKit-free sources by queue.native.test.ts (macOS only): what a waiting edit still
// targets after other changes arrived, above all one over several blocks.
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
  if !condition { failures += 1; print("FAIL line \(line): \(message)") }
}

func block(_ ref: String, _ text: String, _ kind: BlockKind = .paragraph) -> InputBlock {
  InputBlock(ref: ref, kind: kind, runs: kind.atom ? [] : text.isEmpty ? [] : [InputRun(text: text)])
}
func card(_ ref: String, _ label: String) -> InputBlock { InputBlock(ref: ref, kind: .card, label: label, runs: []) }
func at(_ ref: String, _ offset: Int) -> InputPoint { InputPoint(block: ref, offset: offset) }
func from(_ start: InputPoint, to end: InputPoint) -> InputSelection { InputSelection(from: start, to: end) }

let five = [block("a", "above"), block("b", "first line"), block("c", "second line"), block("d", "third line"), block("e", "below")]
/// From "first |line" to "third| line".
let three = from(at("b", 6), to: at("d", 5))

/// One operation of a patch.
func splice(_ ref: String, _ from: Int, _ to: Int, _ text: String) -> InputOperation {
  InputOperation(type: .replaceRuns, block: ref, range: InputSpan(from: from, to: to), runs: text.isEmpty ? [] : [InputRun(text: text)])
}
func restyle(_ target: InputBlock, _ kind: BlockKind) -> InputOperation {
  InputOperation(type: .attributes, block: target.ref, range: InputSpan(from: 0, to: target.length), runs: target.runs, style: InputBlockStyle(kind: kind))
}
func blocks(_ index: Int, _ count: Int, _ blocks: [InputBlock]) -> InputOperation {
  InputOperation(type: .replaceBlocks, index: index, count: count, blocks: blocks)
}

extension InputScreen {
  func patch(_ operations: [InputOperation]) -> InputPatch {
    InputPatch(base: snapshot.revision, revision: snapshot.revision + 1, operations: operations)
  }
  /// Someone else's change.
  mutating func remote(_ operations: InputOperation...) {
    do { try deliver(InputDelivery(type: .remote, patch: patch(operations))) } catch { check(false, "remote patch: \(error)") }
  }
  /// JavaScript's answer to the last batch: every member applied, the patch on the last.
  mutating func applied(_ operations: [InputOperation] = [], landing: InputPoint? = nil) {
    applied(operations, selecting: landing.map { InputSelection($0) })
  }
  mutating func applied(_ operations: [InputOperation], selecting selection: InputSelection?) {
    guard let members = sent.last?.edits else { return check(false, "nothing was sent") }
    var acks = members.map { InputAcknowledgment(sequence: $0.sequence, status: .applied) }
    if !operations.isEmpty { acks[acks.count - 1].patch = patch(operations) }
    acks[acks.count - 1].selection = selection
    do { try deliver(InputDelivery(type: .acks, acks: acks)) } catch { check(false, "acknowledgment: \(error)") }
  }
  mutating func refused(_ reasons: InputRefusal..., name: String? = nil) {
    guard let members = sent.last?.edits else { return check(false, "nothing was sent") }
    let acks = zip(members, reasons).map { InputAcknowledgment(sequence: $0.0.sequence, status: .refused, reason: $0.1, name: name) }
    do { try deliver(InputDelivery(type: .acks, acks: acks)) } catch { check(false, "refusal: \(error)") }
  }
  var texts: [String] { snapshot.blocks.map(\.text) }
  var last: InputEdit? { sent.last?.edits.last?.edit }
  /// The last batch in short: "insert e@b7", "delete b0-b2".
  var batch: [String] {
    (sent.last?.edits ?? []).map(\.edit).map { edit in
      let place = edit.at.map { " \(edit.text ?? "")@\($0.block)\($0.offset)" } ?? edit.range.map { " \($0.from.block)\($0.from.offset)-\($0.to.block)\($0.to.offset)" }
      return edit.type.rawValue + (place ?? "")
    }
  }
}

/// Every change that touches a block of the range conflicts when someone else makes it, wherever in the block it is.
let touching: [(String, InputOperation)] = [
  ("typing in the first block, before the range", splice("b", 0, 0, "new ")),
  ("typing where the range starts", splice("b", 6, 6, "new ")),
  ("typing in the first block, in the range", splice("b", 8, 8, "new")),
  ("typing in a middle block", splice("c", 3, 3, "new")),
  ("typing at the start of a middle block", splice("c", 0, 0, "new")),
  ("deleting in a middle block", splice("c", 0, 6, "")),
  ("typing in the last block, in the range", splice("d", 2, 2, "new")),
  ("typing where the range ends", splice("d", 5, 5, "new")),
  ("typing in the last block, after the range", splice("d", 10, 10, " new")),
  ("another type for a middle block", restyle(five[2], .heading1)),
  ("another type for the first block", restyle(five[1], .heading1)),
  ("a new block after the first", blocks(2, 0, [block("n", "new")])),
  ("a new block before the last", blocks(3, 0, [block("n", "new")])),
  ("a middle block removed", blocks(2, 1, [])),
  ("a middle block replaced", blocks(2, 1, [block("n", "new")])),
  ("a middle block written again as it was", blocks(2, 1, [five[2]])),
  ("the first block replaced", blocks(1, 1, [block("n", "first line")])),
  ("the last block removed", blocks(3, 1, [])),
  ("the block above and the first one replaced", blocks(0, 2, [block("n", "above"), block("m", "first line")])),
  ("the last block and the one below replaced", blocks(3, 2, [block("n", "new")])),
  ("the whole page replaced", blocks(0, 5, [block("n", "new")])),
]
/// Changes beside it only move it.
let beside: [(String, InputOperation, InputSelection)] = [
  ("typing above", splice("a", 5, 5, " new"), three),
  ("typing below", splice("e", 0, 0, "new "), three),
  ("a new block above", blocks(0, 0, [block("n", "new")]), three),
  ("a new block right before the first", blocks(1, 0, [block("n", "new")]), three),
  ("a new block right after the last", blocks(4, 0, [block("n", "new")]), three),
  ("the block above removed", blocks(0, 1, []), three),
  ("the block below removed", blocks(4, 1, []), three),
  ("another type for the block above", restyle(five[0], .heading1), three),
]

for (name, op) in touching {
  var next = five
  try! op.apply(to: &next)
  check(mapSelection(three, through: op, before: five, next: next, mode: .edit(by: .others)) == nil, "\(name) is a conflict")
  check(mapSelection(from(at("d", 0), to: at("d", 0)), through: op, before: five, next: next, mode: .selection) != nil, "\(name): a caret stays somewhere")
}
for (name, op, target) in beside {
  var next = five
  try! op.apply(to: &next)
  for author in [Author.person, .others] {
    check(mapSelection(three, through: op, before: five, next: next, mode: .edit(by: author)) == target, "\(name) is no conflict (\(author))")
  }
}

// What the person typed themselves before they selected: outside the range it moves it, inside it is a conflict, as in one block.
let own: [(String, InputOperation, InputSelection?)] = [
  ("before the range", splice("b", 0, 0, "my "), from(at("b", 9), to: at("d", 5))),
  ("where the range starts", splice("b", 6, 6, "my "), from(at("b", 9), to: at("d", 5))),
  ("right after the range's start", splice("b", 7, 7, "my "), nil),
  ("at the end of the first block", splice("b", 10, 10, "my "), nil),
  ("in a middle block", splice("c", 11, 11, "my "), nil),
  ("at the start of the last block", splice("d", 0, 0, "my "), nil),
  ("where the range ends", splice("d", 5, 5, "my "), three),
  ("after the range", splice("d", 10, 10, "my "), three),
  ("deleted up to the range", splice("b", 0, 6, ""), from(at("b", 0), to: at("d", 5))),
  ("deleted into the range", splice("b", 0, 7, ""), nil),
  ("deleted from the range's end on", splice("d", 5, 10, ""), three),
  ("deleted at the range's end", splice("d", 4, 10, ""), nil),
  ("a block in the range split", blocks(2, 1, [block("n", "second"), block("m", " line")]), nil),
  ("bold in a middle block", restyle(five[2], .paragraph), three),
]
for (name, op, expected) in own {
  var next = five
  try! op.apply(to: &next)
  check(mapSelection(three, through: op, before: five, next: next, mode: .edit(by: .person)) == expected, "own change \(name)")
}
// One block keeps its rule: only a change to what the range covers is a conflict.
check(mapSelection(from(at("b", 0), to: at("b", 5)), through: splice("b", 7, 7, "x"), before: five, next: five, mode: .edit(by: .others)) == from(at("b", 0), to: at("b", 5)),
      "a change elsewhere in one block is no conflict")

/// What a person does with a selection.
let overSelection: [(String, InputAction, InputEdit.Kind, String?)] = [
  ("delete", .backward, .delete, nil), ("forward delete", .forward, .delete, nil), ("type over", .text("x"), .replace, "x"),
  ("paste over", .paste("one\ntwo"), .paste, "one\ntwo"), ("line break over", .softBreak, .replace, "\u{2028}"), ("Return over", .text("\n"), .paste, "\n"),
  ("bold over", .mark(.bold), .toggleMark, nil), ("a link over", .link("https://example.com"), .setLink, nil),
]
for (name, action, kind, text) in overSelection {
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(action)
  check(screen.last?.type == kind && screen.last?.range == three && screen.last?.text == text, "\(name) is sent for the whole range")
  check(screen.refusals.isEmpty, "\(name) is not refused")

  // Sent, and someone else's change reached JavaScript first: refused as stale there.
  for (change, op) in touching {
    var screen = InputScreen(five)
    screen.select(three)
    screen.submit(action)
    screen.remote(op)
    let selection = screen.selection
    screen.refused(.stale)
    check(screen.refusals.map(\.reason) == [.changed], "\(name), then \(change): refused")
    check(screen.sent.count == 1, "\(name), then \(change): not sent again")
    check(screen.selection == selection, "\(name), then \(change): the selection stays")
  }
  for (change, op, _) in beside {
    var screen = InputScreen(five)
    screen.select(three)
    screen.submit(action)
    screen.remote(op)
    screen.refused(.stale)
    check(screen.refusals.isEmpty && screen.sent.count == 2 && screen.last?.type == kind && screen.last?.range == three, "\(name), then \(change): sent again")
    screen.refused(.stale)
    check(screen.refusals.map(\.reason) == [.stale] && screen.sent.count == 2, "\(name), then \(change): once")
  }

  // Waiting for an earlier edit when the change arrives, also as an edit that follows the caret.
  for (change, op) in touching {
    var screen = InputScreen(five)
    screen.select(InputSelection(at("a", 5)))
    screen.submit(.text("y"))
    screen.select(three)
    screen.submit(action)
    check(screen.sent.count == 1, "\(name) waits")
    screen.remote(op)
    screen.refused(.stale)
    // The letter goes again, unless its own block was replaced; the edit over the range does not go with it.
    let letter = screen.snapshot.blocks.contains { $0.ref == "a" }
    check(screen.sent.dropFirst().flatMap(\.edits).map(\.edit.type) == (letter ? [.insert] : []), "waiting \(name), then \(change): only the letter goes")
    check(screen.refusals.map(\.reason) == (letter ? [.changed] : [.conflict, .changed]), "waiting \(name), then \(change): refused")
  }
  // Without a change by others it goes with the edit before it.
  var burst = InputScreen(five)
  burst.select(InputSelection(at("b", 0)))
  burst.submit(.text("y"))
  burst.select(three)
  burst.submit(action)
  burst.applied([splice("b", 0, 0, "y")], landing: at("b", 1))
  check(burst.last?.type == kind && burst.last?.range == from(at("b", 7), to: at("d", 5)), "\(name) after own typing before the range")
}

do { // Keys typed over a selection: the first takes its place, the others follow the caret.
  var screen = InputScreen(five)
  screen.select(three)
  for key in ["h", "e", "l"] { screen.submit(.text(key)) }
  check(screen.sent.count == 1 && screen.last?.type == .replace, "the first key replaces the range")
  screen.applied([splice("b", 6, 10, "h line"), blocks(2, 2, [])], landing: at("b", 7))
  check(screen.sent.last?.edits.map(\.edit.type) == [.insert, .insert], "the others are insertions")
  check(screen.sent.last?.edits.map(\.edit.at?.offset) == [7, 8], "at the caret")
  check(screen.refusals.isEmpty, "nothing refused")
}

for (first, typed) in [(InputAction.text("h"), "h"), (.backward, "")] {
  // A change elsewhere on the page has the keys behind that edit asked for again: none of them is lost.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(first)
  for key in ["e", "l", "l", "o"] { screen.submit(.text(key)) }
  let caret = 6 + typed.utf16.count
  screen.applied([splice("b", 6, 10, "\(typed) line"), blocks(2, 2, [])], landing: at("b", caret))
  screen.remote(splice("a", 0, 0, "Z"))
  screen.refused(.stale, .stale, .stale, .stale)
  check(screen.refusals.isEmpty, "no key after \(first) is refused: \(screen.refusals)")
  check(screen.sent.count == 3 && screen.batch == ["insert e@b\(caret)", "insert l@b\(caret + 1)", "insert l@b\(caret + 2)", "insert o@b\(caret + 3)"],
        "all go again after \(first), one behind the other: \(screen.batch)")
}
do { // The person selects something else before the first key shows: the others still go behind it, and delete nothing.
  var screen = InputScreen(five)
  screen.select(three)
  for key in ["h", "e", "l"] { screen.submit(.text(key)) }
  screen.select(InputSelection(at("e", 5)))
  screen.applied([splice("b", 6, 10, "h line"), blocks(2, 2, [])], landing: at("b", 7))
  check(screen.batch == ["insert e@b7", "insert l@b8"] && screen.refusals.isEmpty, "behind the first key: \(screen.batch), \(screen.refusals)")
  check(screen.selection == InputSelection(at("e", 5)), "the caret stays where the person put it")
}
do { // What is pressed over another selection meanwhile is for that one.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.text("h"))
  screen.select(from(at("a", 2), to: at("b", 3)))
  screen.submit(.text("x"))
  screen.applied([splice("b", 6, 10, "h line"), blocks(2, 2, [])], landing: at("b", 7))
  check(screen.batch == ["replace a2-b3"], "the second selection is typed over: \(screen.batch)")
}
do { // Only the line break beside a card is selected: what the first key does is at the range's edge, not inside it.
  let page = [block("a", "above"), card("t", "Table"), block("b", "below")]
  var screen = InputScreen(page)
  screen.select(from(at("t", 1), to: at("b", 0)))
  for key in ["h", "e"] { screen.submit(.text(key)) }
  screen.handedOver = [(.text("y"), from(at("t", 1), to: at("b", 1)))]
  screen.applied([splice("b", 0, 0, "h")], landing: at("b", 1))
  check(screen.batch == ["insert e@b1", "insert y@b2"], "after a card, the next keys go behind the first: \(screen.batch)")
  screen = InputScreen(page)
  screen.select(from(at("a", 5), to: at("t", 0)))
  screen.submit(.text("h"))
  screen.submit(.backward)
  screen.applied([splice("a", 5, 5, "h")], landing: at("a", 6))
  check(screen.batch == ["delete a5-a6"], "before a card, Backspace takes that key back: \(screen.batch)")
}

do { // An undo that moved the caret elsewhere: what was pressed over the range is still for the range.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.undo)
  screen.submit(.backward)
  screen.applied([splice("e", 0, 5, "low")], landing: at("e", 3))
  check(screen.last?.type == .delete && screen.last?.range == three, "the range is deleted, not a letter elsewhere")
}

do { // The same burst when someone else types in the range first: no key of it may delete what they wrote.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.text("h"))
  screen.submit(.text("e"))
  screen.remote(splice("c", 0, 0, "their words, "))
  screen.refused(.stale)
  check(screen.sent.count == 1 && screen.refusals.map(\.reason) == [.changed, .changed], "both keys are refused")
  // Keys of the same burst, pressed after the change shows but before the person can have seen it.
  for key in ["l", "l", "o", " ", "t", "h", "e", "r", "e"] {
    screen.now += 0.2
    screen.submit(.text(key))
  }
  check(screen.sent.count == 1, "the rest of the burst is refused too")
  check(screen.texts[2] == "their words, second line", "their words stay")
  screen.now += 1.1
  screen.submit(.backward)
  check(screen.sent.count == 2 && screen.last?.type == .delete, "a new edit after a pause is made")
}
do { // A new selection is a new decision.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.backward)
  screen.remote(splice("c", 0, 0, "their words, "))
  screen.refused(.stale)
  screen.select(from(at("b", 0), to: at("d", 5)))
  screen.submit(.backward)
  check(screen.sent.count == 2, "a new selection is not held back")
}

do { // An undo that brings a deleted range back selects it. A key pressed before that shows must not delete it again.
  var screen = InputScreen([block("a", "above"), block("b", "first line")])
  screen.select(InputSelection(at("b", 6)))
  screen.submit(.undo)
  screen.submit(.text("x"))
  let ack = InputAcknowledgment(sequence: screen.sent.last!.edits[0].sequence, status: .applied,
                                patch: screen.patch([splice("b", 6, 10, "one"), blocks(2, 0, [block("c", "two"), block("d", "third line")])]), selection: three)
  try! screen.deliver(InputDelivery(type: .acks, acks: [ack]))
  check(screen.sent.count == 1 && screen.refusals.map(\.reason) == [.changed], "the key is refused")
  check(screen.selection == three, "the restored selection stays")
}

for early in [false, true] { // A redo of an edit over several blocks brings a caret, and the next key goes there: also one
  // pressed before the redo shows, while the range the undo brought back is still selected.
  let page = [block("a", "above"), block("b", "first ")]
  var screen = InputScreen(page)
  screen.select(InputSelection(at("b", 6)))
  screen.submit(.undo)
  let back = InputAcknowledgment(sequence: screen.sent.last!.edits[0].sequence, status: .applied,
                                 patch: screen.patch([splice("b", 6, 6, "line"), blocks(2, 0, [five[2], five[3]])]), selection: three)
  try! screen.deliver(InputDelivery(type: .acks, acks: [back]))
  check(screen.selection == three, "the undo selects the range")
  screen.submit(.redo)
  if early { screen.submit(.text("x")) }
  screen.applied([splice("b", 6, 10, " line"), blocks(2, 2, [])], landing: at("b", 6))
  check(screen.selection == InputSelection(at("b", 6)), "the redo leaves a caret")
  if !early { screen.submit(.text("x")) }
  check(screen.batch == ["insert x@b6"] && screen.refusals.isEmpty, "the key is typed at the caret (early: \(early)): \(screen.batch), \(screen.refusals)")
}

do { // A second undo pressed before the first shows is made whatever the first selected, and whatever others change.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.undo)
  screen.submit(.undo)
  screen.remote(splice("c", 0, 0, "new "))
  screen.applied([splice("b", 6, 10, "one")], landing: at("b", 9))
  check(screen.sent.count == 2 && screen.last?.type == .undo && screen.refusals.isEmpty, "the second undo goes")
}

do { // Text composed over the range (an input method): the range goes as composing begins, the text to its place after.
  let deleted = [splice("b", 6, 10, " line"), blocks(2, 2, [])]
  func answer(_ screen: InputScreen, _ status: InputAcknowledgment.Status, _ reason: InputRefusal? = nil) -> InputAcknowledgment {
    InputAcknowledgment(sequence: screen.sent.last!.edits[0].sequence, status: status, reason: reason)
  }
  var screen = InputScreen(five)
  screen.select(three)
  try! screen.compose("日本") { screen in
    check(screen.last?.type == .delete && screen.last?.range == three, "the deletion goes first")
    var ack = answer(screen, .applied)
    ack.patch = screen.patch(deleted)
    ack.selection = InputSelection(at("b", 6))
    // Someone else types in what is left while the person still composes: the text moves with its place.
    let later = InputPatch(base: screen.snapshot.revision + 1, revision: screen.snapshot.revision + 2, operations: [splice("b", 0, 0, "new ")])
    return [InputDelivery(type: .acks, acks: [ack]), InputDelivery(type: .remote, patch: later)]
  }
  check(screen.sent.count == 2 && screen.last?.type == .insert && screen.last?.at == at("b", 10) && screen.last?.text == "日本", "the text goes to the caret")

  // Someone else's words reach JavaScript before the deletion does: both are refused.
  screen = InputScreen(five)
  screen.select(three)
  try! screen.compose("日本") { screen in
    [InputDelivery(type: .remote, patch: screen.patch([splice("c", 0, 0, "their words, ")])), InputDelivery(type: .acks, acks: [answer(screen, .refused, .stale)])]
  }
  check(screen.sent.count == 1 && screen.refusals.map(\.reason) == [.changed, .changed], "neither is made over their words")
  check(screen.texts[2] == "their words, second line" && screen.selection == three, "the range stays, selected")

  // A change elsewhere comes first: the deletion goes again, then the text.
  screen = InputScreen(five)
  screen.select(three)
  try! screen.compose("日本") { screen in
    [InputDelivery(type: .remote, patch: screen.patch([splice("a", 0, 0, "new ")])), InputDelivery(type: .acks, acks: [answer(screen, .refused, .stale)])]
  }
  check(screen.sent.count == 2 && screen.last?.type == .delete, "the deletion is sent again")
  screen.applied(deleted, landing: at("b", 6))
  check(screen.sent.count == 3 && screen.last?.type == .insert && screen.last?.at == at("b", 6), "the text follows it")
}

do { // What is in the way: a card, or protected text, by its name. Dividers go with the rest.
  func page(_ middle: InputBlock) -> InputScreen {
    var screen = InputScreen([block("b", "first line"), middle, block("d", "third line")])
    screen.select(from(at("b", 6), to: at("d", 5)))
    return screen
  }
  var screen = page(card("c", "Table"))
  screen.submit(.backward)
  check(screen.sent.isEmpty && screen.refusals == [RefusedInput(reason: .protected, name: "Table")], "a card refuses the edit")
  screen = page(block("c", "", .divider))
  screen.submit(.backward)
  check(screen.last?.type == .delete && screen.refusals.isEmpty, "a divider does not")
  var opaque = block("c", "An unknown thing in a line that is quite long, longer than a name")
  opaque.protected = [InputSpan(from: 3, to: 4)]
  screen = page(opaque)
  screen.submit(.text("x"))
  check(screen.refusals == [RefusedInput(reason: .protected, name: "An unknown thing in a line that is quite…")], "protected text does: \(screen.refusals)")

  // A card at the end that is only touched at its edge is not in the range.
  screen = InputScreen([card("c", "Table"), block("d", "third line"), block("e", "below"), card("f", "Code")])
  screen.select(from(at("c", 1), to: at("f", 0)))
  screen.submit(.backward)
  check(screen.last?.type == .delete && screen.refusals.isEmpty, "a card touched at its edge does not refuse")
  screen.applied()
  screen.select(from(at("c", 0), to: at("e", 2)))
  screen.submit(.backward)
  check(screen.refusals.map(\.name) == ["Table"], "one selected at the start does")
  screen.select(from(at("d", 2), to: at("f", 1)))
  screen.submit(.backward)
  check(screen.refusals.map(\.name) == ["Table", "Code"], "one selected at the end does")
  // JavaScript names what it refuses.
  screen.select(from(at("d", 2), to: at("e", 2)))
  screen.submit(.backward)
  screen.refused(.protected, name: "Callout")
  check(screen.refusals.last == RefusedInput(reason: .protected, name: "Callout"), "a refusal keeps the name it came with")
}

do { // Cards and protected text are JavaScript's to judge for a mark: it passes over those without text to mark.
  var screen = InputScreen([block("a", "one"), card("t", "Table"), block("b", "two")])
  screen.select(from(at("a", 1), to: at("b", 1)))
  screen.submit(.mark(.highlight))
  check(screen.last?.range == from(at("a", 1), to: at("b", 1)) && screen.last?.mark == InputMark(type: .highlight, color: "yellow"), "a mark over a card is sent")
  screen.refused(.protected, name: "Table")
  check(screen.refusals == [RefusedInput(reason: .protected, name: "Table")], "and its refusal names the card")
}

do { // Bold, then italics before the answer: the first only changes how the text looks, so the second is still for it.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.mark(.bold))
  screen.submit(.mark(.italic))
  let bold = five[1...3].map { InputOperation(type: .attributes, block: $0.ref, range: InputSpan(from: 0, to: $0.length), runs: $0.runs) }
  screen.applied(bold)
  check(screen.sent.count == 2 && screen.last?.mark?.type == .italic && screen.last?.range == three && screen.refusals.isEmpty, "both marks are set")
}

// The link prompt: its answer is for the text it was opened over, whatever happens to the page and the selection meanwhile.
let word = from(at("c", 0), to: at("c", 6))
let moves = beside.map { (three, $0.0, $0.1, $0.2) } + [(word, "typing before it", splice("c", 0, 0, "new "), from(at("c", 4), to: at("c", 10)))]
for (target, change, op, moved) in moves {
  var screen = InputScreen(five)
  screen.select(target)
  screen.requests.beginPrompt(over: target)
  screen.remote(op)
  screen.select(InputSelection(at("c", 0)))
  screen.answer("https://example.com")
  check(screen.last?.type == .setLink && screen.last?.range == moved && screen.last?.href == "https://example.com", "a link after \(change)")
  check(screen.refusals.isEmpty, "a link after \(change) is not refused")
}
for target in [three, word] {
  for op in [splice("c", 3, 3, "new"), blocks(2, 1, [block("n", "new")])] {
    var screen = InputScreen(five)
    screen.select(target)
    screen.requests.beginPrompt(over: target)
    screen.remote(op)
    screen.answer("https://example.com")
    check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.changed], "a change in the text the prompt was opened over refuses the link, and says so")
  }
  var screen = InputScreen(five)
  screen.select(target)
  screen.requests.beginPrompt(over: target)
  screen.requests.endPrompt()
  screen.answer("https://example.com")
  check(screen.sent.isEmpty && screen.refusals.isEmpty, "a cancelled prompt does nothing")
}

do { // What a copy holds: exactly what the selection covers, a line break at its edge included.
  var page = [block("a", "above"), block("b", "one"), block("c", ""), block("d", "two"), card("t", "Table"), block("x", "", .divider), block("e", "below")]
  page[0].runs.append(InputRun(text: "\u{fffc}", atom: InputAtom(kind: .known, label: "@Ada")))
  let coordinates = DocumentCoordinates(page)
  func copied(_ start: InputPoint, _ end: InputPoint) -> String? { coordinates.plainText(coordinates.range(from(start, to: end))!) }
  for (start, end, text) in [
    (at("a", 1), at("a", 4), "bov"), (at("a", 3), at("a", 6), "ve@Ada"), (at("b", 0), at("d", 0), "one\n\n"), (at("b", 0), at("c", 0), "one\n"),
    (at("b", 3), at("c", 0), "\n"), (at("b", 3), at("d", 3), "\n\ntwo"), (at("c", 0), at("d", 2), "\ntw"), (at("a", 2), at("b", 1), "ove@Ada\no"),
    (at("d", 0), at("t", 0), "two\n"), (at("t", 0), at("t", 1), "Table"), (at("t", 1), at("e", 0), "\n\n"), (at("d", 1), at("e", 2), "wo\nTable\n\nbe"),
  ] { check(copied(start, end) == text, "copied \(start) to \(end): \(String(describing: copied(start, end)))") }
  check(copied(at("b", 1), at("b", 1)) == nil, "a caret copies nothing")
}
do { // The line breaks inside code are real ones on the pasteboard, wherever the selection starts and ends.
  let coordinates = DocumentCoordinates([block("a", "above"), block("c", "one\u{2028}\u{2028}\ttwo\u{2028}", .codeBlock), block("b", "below")])
  for (start, end, text) in [
    (at("c", 0), at("c", 10), "one\n\n\ttwo\n"), (at("c", 2), at("c", 4), "e\n"), (at("c", 3), at("c", 5), "\n\n"),
    (at("a", 3), at("c", 6), "ve\none\n\n\t"), (at("c", 5), at("b", 2), "\ttwo\n\nbe"), (at("a", 0), at("b", 5), "above\none\n\n\ttwo\n\nbelow"),
  ] {
    let copied = coordinates.plainText(coordinates.range(from(start, to: end))!)
    check(copied == text, "copied \(start) to \(end): \(String(describing: copied))")
  }
}

// A block type, a quote, a callout and a depth over several blocks go to JavaScript as one edit over the range.
let bullets = five.map { block($0.ref, $0.text, .bullet) }
let formats: [(InputAction, String)] = [
  (.blockType("paragraph"), "paragraph"), (.blockType("heading2"), "heading2"), (.blockType("task"), "task"), (.insertBlock("quote"), "quote"),
  (.callout, "callout"), (.indent, "indent"), (.outdent, "outdent"), (.text("\t"), "indent"),
]
for (action, format) in formats {
  var screen = InputScreen(bullets)
  screen.select(three)
  screen.submit(action)
  check(screen.last?.type == .formatBlocks && screen.last?.range == three && screen.last?.format == format, "\(action) over blocks")
  check(screen.refusals.isEmpty, "\(action) over blocks is not refused")
}
do {
  for action in [InputAction.blockType("codeBlock"), .insertBlock("divider"), .task] {
    var screen = InputScreen(five)
    screen.select(three)
    screen.submit(action)
    check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.unsupported], "\(action) over blocks is refused")
  }
  for action in [InputAction.indent, .outdent, .text("\t")] {
    var screen = InputScreen(five)
    screen.select(three)
    screen.submit(action)
    check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.unsupported], "\(action) over lines outside a list is refused, and types no tab over them")
    screen = InputScreen(five.dropLast(2) + bullets.suffix(2))
    screen.select(three)
    screen.submit(action)
    check(screen.last?.type == .formatBlocks, "\(action) goes when a later line is in a list")
  }
  // Which cards these are passed over is JavaScript's to judge, as with a mark.
  var screen = InputScreen([block("a", "one"), card("t", "Table"), block("b", "two")])
  screen.select(from(at("a", 1), to: at("b", 1)))
  screen.submit(.blockType("heading1"))
  screen.refused(.protected, name: "Table")
  check(screen.sent.count == 1 && screen.refusals == [RefusedInput(reason: .protected, name: "Table")], "a refusal names the card")
}

/// The three lines as items: other blocks, with the same text.
let listed = [block("x", "first line", .bullet), block("y", "second line", .bullet), block("z", "third line", .bullet)]
let items = from(at("x", 6), to: at("z", 5))
do { // Lines made a list are other blocks. What was pressed over them before the answer is for the same lines.
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.blockType("bullet"))
  screen.submit(.mark(.bold))
  screen.submit(.indent)
  screen.applied([blocks(1, 3, listed)], selecting: items)
  check(screen.selection == items && screen.last?.type == .toggleMark && screen.last?.range == items, "bold goes to the items")
  screen.applied([], selecting: items)
  check(screen.last?.type == .formatBlocks && screen.last?.format == "indent" && screen.last?.range == items, "and so does Tab after it")
  check(screen.refusals.isEmpty, "nothing is refused: \(screen.refusals)")

  // A tap elsewhere before the answer: the list is made, and the caret stays where the person put it.
  screen = InputScreen(five)
  screen.select(three)
  screen.submit(.blockType("bullet"))
  screen.select(InputSelection(at("e", 2)))
  screen.submit(.text("k"))
  screen.applied([blocks(1, 3, listed)], selecting: items)
  check(screen.selection == InputSelection(at("e", 2)) && screen.last?.type == .insert && screen.last?.at == at("e", 2), "typing goes to the tapped place")
}

// The rule of an edit over several blocks: someone else's change to a line of the range refuses it, one beside it moves it.
for (name, op) in [("in the first line", splice("b", 0, 0, "x")), ("in between", splice("c", 3, 3, "x")), ("in the last line", splice("d", 10, 10, "x")),
                   ("a new line", blocks(2, 0, [block("n", "new")])), ("a line gone", blocks(2, 1, []))] {
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.blockType("bullet"))
  screen.remote(op)
  screen.refused(.stale)
  check(screen.sent.count == 1 && screen.refusals.map(\.reason) == [.changed], "a list waits while someone changes \(name): refused, and says so")
}
for (change, op, moved) in beside {
  var screen = InputScreen(five)
  screen.select(three)
  screen.submit(.blockType("bullet"))
  screen.remote(op)
  screen.refused(.stale)
  check(screen.sent.count == 2 && screen.last?.format == "bullet" && screen.last?.range == moved && screen.refusals.isEmpty, "a list after \(change)")
}

do { // Move up and Move down name what is selected, whatever is in it: JavaScript knows what can move.
  for (action, direction) in [(InputAction.moveUp, "up"), (.moveDown, "down")] {
    for (page, target) in [(five, InputSelection(at("c", 6))), (five, from(at("c", 0), to: at("c", 6))), (five, three),
                           ([block("a", "above"), card("c", "Table"), block("d", "", .divider)], from(at("c", 0), to: at("d", 1)))] {
      var screen = InputScreen(page)
      screen.select(target)
      screen.submit(action)
      check(screen.last?.type == .moveBlock && screen.last?.range == target && screen.last?.direction == direction, "\(action) of \(target)")
      check(screen.refusals.isEmpty, "\(action) of \(target) is not refused")
    }
  }
}
do { // A key pressed while a move waits goes to the line that moved, which can have another ref by then.
  let up = [blocks(1, 2, [block("m", "second line"), five[1]])]
  var screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.submit(.moveUp)
  for key in ["x", "y"] { screen.submit(.text(key)) }
  screen.submit(.moveUp)
  check(screen.sent.count == 1, "the keys wait")
  screen.applied(up, landing: at("m", 6))
  check(screen.sent.last?.edits.map(\.edit.type) == [.insert, .insert, .moveBlock], "then they go, and the next move after them")
  check(screen.sent.last?.edits.prefix(2).map(\.edit.at) == [at("m", 6), at("m", 7)], "into the moved line")
  check(screen.last?.range == InputSelection(at("m", 8)) && screen.refusals.isEmpty, "which moves on")

  // Someone else types above first: the move goes again, then the key.
  screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.submit(.moveUp)
  screen.submit(.text("x"))
  screen.remote(splice("a", 0, 0, "new "))
  screen.refused(.stale)
  check(screen.sent.count == 2 && screen.last?.type == .moveBlock && screen.refusals.isEmpty, "the move goes again")
  screen.applied(up, landing: at("m", 6))
  check(screen.last?.type == .insert && screen.last?.at == at("m", 6), "and the key after it")

  // Refused: the line stands where it stood, and so does the caret.
  screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.submit(.moveUp)
  screen.submit(.text("x"))
  screen.refused(.protected)
  check(screen.refusals.map(\.reason) == [.protected] && screen.last?.at == at("c", 6), "a refused move leaves the key where the caret is")
}
do { // Several selected blocks stay selected, and the keys pressed over them are for them.
  let moved = from(at("m", 6), to: at("o", 5))
  // Written anew below the block they passed, or passed by a copy of it.
  let ways = [([blocks(1, 4, [five[4], block("m", "first line"), block("n", "second line"), block("o", "third line")])], moved),
              ([blocks(1, 0, [block("p", "below")]), blocks(5, 1, [])], three)]
  for (operations, landing) in ways {
    for (name, action, kind, _) in overSelection {
      var screen = InputScreen(five)
      screen.select(three)
      screen.submit(.moveDown)
      screen.submit(action)
      screen.applied(operations, selecting: landing)
      check(screen.last?.type == kind && screen.last?.range == landing && screen.refusals.isEmpty, "\(name) after a move: \(screen.refusals)")
      // Handed over while the answer to the move is applied.
      screen = InputScreen(five)
      screen.select(three)
      screen.submit(.moveDown)
      screen.handedOver = [(action, three)]
      screen.applied(operations, selecting: landing)
      check(screen.last?.type == kind && screen.last?.range == landing && screen.refusals.isEmpty, "\(name) during the answer to a move: \(screen.refusals)")
    }
    // Pressed twice, then typed over: one after the other.
    var screen = InputScreen(five)
    screen.select(three)
    for action in [InputAction.moveDown, .moveUp, .text("x"), .text("y")] { screen.submit(action) }
    screen.applied(operations, selecting: landing)
    check(screen.last?.type == .moveBlock && screen.last?.range == landing && screen.last?.direction == "up", "the second move is of the same blocks")
    screen.applied()
    check(screen.last?.type == .replace && screen.last?.range == landing && screen.last?.text == "x", "the letter takes their place")
    check(screen.refusals.isEmpty, "nothing is refused: \(screen.refusals)")
  }

  // Someone else types in them after the move: what was pressed over them is refused, as without a move.
  var screen = InputScreen(five)
  screen.select(three)
  for action in [InputAction.moveDown, .moveUp, .backward] { screen.submit(action) }
  screen.applied(ways[0].0, selecting: moved)
  screen.remote(splice("n", 0, 0, "their words, "))
  screen.refused(.stale)
  check(screen.sent.count == 2 && screen.refusals.map(\.reason) == [.changed, .changed], "neither the second move nor the deletion")
}

do { // Callouts, in one line of theirs and over several.
  func called(_ ref: String, _ text: String) -> InputBlock {
    var line = block(ref, text)
    line.callouts = [InputCallout(ref: "box")]
    return line
  }
  func edits(_ page: [InputBlock], _ selected: InputSelection, _ action: InputAction) -> [InputEdit.Kind] {
    var screen = InputScreen(page)
    screen.select(selected)
    screen.submit(action)
    check(screen.refusals.isEmpty, "\(action) in a callout is refused: \(screen.refusals)")
    return screen.sent.flatMap(\.edits).map(\.edit.type)
  }
  let first = [called("a", "one"), called("b", "two"), block("c", "three")]
  check(edits(first, InputSelection(at("a", 1)), .callout) == [.toggleCallout], "Highlighted block puts a line in a callout or takes it out")
  check(edits(first, InputSelection(at("a", 0)), .backward) == [.joinBackward], "Backspace takes the page's first line out of its callout")
  check(edits([block("a", "one"), block("b", "two")], InputSelection(at("a", 0)), .backward) == [], "and does nothing outside one")
  check(edits([card("t", "Table")] + first, InputSelection(at("a", 0)), .backward) == [.joinBackward], "a card above is not in the way")
  check(edits(first, from(at("a", 1), to: at("c", 2)), .backward) == [.delete], "a range over a callout's lines and out of it is deleted")
}

do { // Toggles: the title, the lines in an open one, and a closed one in the way.
  func title(_ ref: String, _ text: String, _ toggle: InputDisclosure, holding held: String? = nil) -> InputBlock {
    var line = block(ref, text)
    (line.toggles, line.toggle, line.preview) = ([InputToggle()], toggle, held)
    return line
  }
  func inside(_ ref: String, _ text: String) -> InputBlock {
    var line = block(ref, text)
    line.toggles = [InputToggle()]
    return line
  }
  func edits(_ page: [InputBlock], _ selected: InputSelection, _ action: InputAction) -> [InputEdit.Kind] {
    var screen = InputScreen(page)
    screen.select(selected)
    screen.submit(action)
    check(screen.refusals.isEmpty, "\(action) at a toggle is refused: \(screen.refusals)")
    return screen.sent.flatMap(\.edits).map(\.edit.type)
  }
  let open = [title("t", "Packing", .open), inside("i", "boots"), block("b", "below")]
  check(edits(open, InputSelection(at("b", 1)), .details) == [.toggleDetails], "Toggle makes one of a line")
  check(edits(open, InputSelection(at("t", 0)), .backward) == [.joinBackward], "Backspace at the start of a title that starts the page")
  check(edits(open, InputSelection(at("i", 0)), .backward) == [.joinBackward], "Backspace at the start of the first line it holds")
  let ruled = [block("r", "", .divider)] + open
  check(edits(ruled, InputSelection(at("t", 0)), .backward) == [.joinBackward], "Backspace in a title below a divider takes the toggle, not the divider")
  check(edits([title("t", "Packing", .open), block("r", "", .divider), inside("i", "boots")], InputSelection(at("i", 0)), .backward) == [.deleteBlock],
        "in what it holds the divider goes, as anywhere")
  check(!open[0].takesItems && open[1].takesItems && !block("c", "code", .codeBlock).takesItems, "a title takes no mention or chip")

  // A closed one is refused by name before anything is sent, for every edit but a mark: JavaScript names the one in its way.
  let closed = [block("a", "above"), title("t", "Packing", .closed, holding: "boots\nmap"), block("b", "below")]
  let over = from(at("a", 2), to: at("b", 3))
  for (action, range) in [(InputAction.backward, over), (.forward, over), (.text("x"), over), (.text("\n"), over), (.paste("x\ny"), over), (.softBreak, over),
                          (.backward, from(at("t", 7), to: at("b", 0)))] {
    var screen = InputScreen(closed)
    screen.select(range)
    screen.submit(action)
    check(screen.sent.isEmpty && screen.refusals == [RefusedInput(reason: .closed, name: "Packing")], "\(action) over a closed toggle: \(screen.refusals)")
  }
  check(edits(closed, over, .mark(.bold)) == [.toggleMark], "a mark is for JavaScript")
  check(edits(closed, from(at("a", 2), to: at("t", 4)), .backward) == [.delete], "a range that ends in the title does not reach what it holds")
  check(edits(open, from(at("t", 2), to: at("b", 3)), .backward) == [.delete], "nor is an open one in the way")
  // Closed on the other side of a change that waits: the toggle closes while Backspace is on its way, and nothing goes unseen.
  var screen = InputScreen([block("a", "above")] + open)
  screen.select(from(at("a", 2), to: at("b", 3)))
  screen.submit(.text("x"))
  screen.submit(.backward)
  screen.refused(.closed, name: "Packing")
  check(screen.refusals.first == RefusedInput(reason: .closed, name: "Packing"), "JavaScript's refusal keeps the name: \(screen.refusals)")

  // A copy carries what a closed toggle holds once it goes past the title.
  let coordinates = DocumentCoordinates(closed)
  func copied(_ start: InputPoint, _ end: InputPoint) -> String? { coordinates.plainText(coordinates.range(from(start, to: end))!) }
  for (start, end, text) in [
    (at("a", 2), at("b", 3), "ove\nPacking\nboots\nmap\nbel"), (at("t", 4), at("b", 0), "ing\nboots\nmap\n"),
    (at("a", 0), at("t", 4), "above\nPack"), (at("t", 0), at("t", 7), "Packing"),
  ] { check(copied(start, end) == text, "copied \(start) to \(end): \(String(describing: copied(start, end)))") }
}

do { // Edits in one block, as before.
  var screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  for key in ["a", "b"] { screen.submit(.text(key)) }
  screen.submit(.backward)
  screen.applied([splice("c", 6, 6, "a")], landing: at("c", 7))
  check(screen.sent.last?.edits.map(\.edit.type) == [.insert, .delete], "a burst goes as one batch")
  screen.applied([], landing: at("c", 7))
  screen.select(from(at("c", 0), to: at("c", 6)))
  screen.submit(.backward)
  screen.remote(splice("c", 3, 3, "x"))
  screen.refused(.stale)
  check(screen.refusals.map(\.reason) == [.conflict], "a change inside a range of one block is a conflict")
}

// UIKit can hand over a key that waited in the keyboard's queue while the view applies a delivery and sets its selection.
// It was pressed over what the person saw before, not over what the view has selected by then: the old range in the new
// text, or what a patch made of it.
let stale = [from(at("b", 6), to: at("d", 0)), from(at("b", 2), to: at("e", 3)), InputSelection(at("b", 6)), three]
for (name, action, _, _) in overSelection {
  for selected in stale {
    // The answer to the person's own edit over the range: the key goes where that left the caret.
    var screen = InputScreen(five)
    for atLanding in [true, false] {
      screen = InputScreen(five)
      screen.select(three)
      screen.submit(.backward)
      (screen.handedOver, screen.atLanding) = ([(.text("x"), selected)], atLanding)
      screen.applied([splice("b", 6, 10, " line"), blocks(2, 1, [])], landing: at("b", 6))
      check(screen.sent.count == 2 && screen.last?.type == .insert && screen.last?.at == at("b", 6), "a key during the answer goes to the caret, not over \(selected)")
      check(screen.refusals.isEmpty, "and is not refused")
    }

    // Someone else's change in the range: the key was pressed over text without it.
    for (change, op) in touching {
      var screen = InputScreen(five)
      screen.select(three)
      screen.handedOver = [(action, selected)]
      screen.remote(op)
      check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.changed], "\(name) during \(change): refused")
    }
    // Beside it: made for the range as it is now.
    for (change, op, target) in beside {
      var screen = InputScreen(five)
      screen.select(three)
      screen.handedOver = [(action, selected)]
      screen.remote(op)
      check(screen.last?.range == target && screen.refusals.isEmpty, "\(name) during \(change): made")
    }
    // The answer to typing elsewhere, sent before the person selected.
    screen = InputScreen(five)
    screen.select(InputSelection(at("a", 5)))
    screen.submit(.text("y"))
    screen.select(three)
    screen.handedOver = [(action, selected)]
    screen.applied([splice("a", 5, 5, "y")], landing: at("a", 6))
    check(screen.sent.count == 2 && screen.last?.range == three && screen.refusals.isEmpty, "\(name) during the answer to typing elsewhere: made")
  }
}
do { // A snapshot: nothing says what changed.
  var screen = InputScreen(five)
  screen.select(three)
  screen.handedOver = [(.backward, three)]
  try! screen.deliver(InputDelivery(type: .snapshot, snapshot: InputSnapshot(revision: 9, blocks: five)))
  check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.changed], "a key over blocks during a snapshot is refused")
}
do { // A caret stays a caret, whatever the view has selected meanwhile.
  var screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.handedOver = [(.text("x"), three)]
  screen.remote(splice("c", 0, 0, "new "))
  check(screen.last?.type == .insert && screen.last?.at == at("c", 10), "a key at a caret moves with it")
  // Its block is replaced: it goes to where the caret is then.
  screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.handedOver = [(.text("x"), InputSelection(at("n", 0)))]
  screen.remote(blocks(2, 1, [block("n", "new")]))
  check(screen.last?.type == .insert && screen.last?.at?.block == "n" && screen.refusals.isEmpty, "and to the new one")
  // Nothing goes with it, whatever range the view had halfway.
  screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  screen.handedOver = [(.text("x"), from(at("b", 2), to: at("e", 3)))]
  screen.remote(blocks(2, 1, [block("n", "new")]))
  check(screen.last?.type == .insert && screen.last?.at?.block == "n" && screen.refusals.isEmpty, "and deletes nothing")
}
do { // A key with a range over several blocks that UIKit took at another moment.
  var screen = InputScreen(five)
  screen.select(InputSelection(at("c", 6)))
  (screen.handedOver, screen.captured) = ([(.text("x"), InputSelection(at("c", 10)))], three)
  screen.remote(splice("c", 0, 0, "new "))
  check(screen.last?.type == .insert && screen.last?.at == at("c", 10), "it goes to the caret and deletes nothing")
  screen = InputScreen(five)
  screen.select(three)
  screen.submit(.backward)
  (screen.handedOver, screen.captured) = ([(.text("x"), InputSelection(at("b", 6)))], from(at("a", 2), to: at("e", 1)))
  screen.applied([splice("b", 6, 10, " line"), blocks(2, 1, [])], landing: at("b", 6))
  check(screen.last?.type == .insert && screen.last?.at == at("b", 6), "nor after the answer to a deletion")
}

// In a code block some keys do something else than in a line of text.
do {
  let code = "let a\u{2028}  let b"
  let caret = InputSelection(at("c", 6)), some = from(at("c", 2), to: at("c", 9))
  func edit(_ action: InputAction, over selected: InputSelection, _ kind: BlockKind = .codeBlock) -> InputEdit? {
    var screen = InputScreen([block("a", "above"), block("c", code, kind), block("e", "below")])
    screen.select(selected)
    screen.submit(action)
    check(screen.refusals.isEmpty, "\(action) is refused in \(kind)")
    return screen.last
  }
  for action in [InputAction.indent, .text("\t")] {
    check(edit(action, over: caret)?.type == .indentCode && edit(action, over: caret)?.range == caret, "Tab indents code at the caret")
    check(edit(action, over: some)?.type == .indentCode && edit(action, over: some)?.range == some, "Tab indents the selected lines of code")
  }
  check(edit(.outdent, over: some)?.type == .outdentCode && edit(.outdent, over: some)?.range == some, "Shift-Tab outdents them")
  check(edit(.text("\n"), over: caret)?.type == .split && edit(.text("\n"), over: caret)?.at == at("c", 6), "Return at a caret is Return: the model knows whether it ends the code")
  check(edit(.text("\n"), over: some)?.type == .replace && edit(.text("\n"), over: some)?.text == "\u{2028}", "Return over a selection in code is a line break in its place")
  check(edit(.softBreak, over: caret)?.type == .exitCode && edit(.softBreak, over: some)?.at == at("c", 9), "Shift-Return goes on below the code")
  let long = Array(repeating: "x", count: InputQueue.pasteLineLimit + 50).joined(separator: "\r\n")
  check(edit(.paste(long), over: caret)?.type == .paste, "a paste into code may have any number of lines")
  // In a line of text nothing of that has changed.
  check(edit(.text("\t"), over: caret, .paragraph)?.type == .insert && edit(.softBreak, over: caret, .paragraph)?.type == .insert, "Tab and Shift-Return in a line of text")
  check(edit(.indent, over: caret, .paragraph) == nil, "a line of text has no indent")

  // Tab over a selection from code into the line below is refused: it is no selection of lines of code.
  var screen = InputScreen([block("c", code, .codeBlock), block("e", "below")])
  screen.select(from(at("c", 2), to: at("e", 2)))
  screen.submit(.indent)
  check(screen.sent.isEmpty && screen.refusals.map(\.reason) == [.unsupported], "Tab from code into another block is refused")
  check(block("c", code, .codeBlock).plainText(0, 14) == "let a\n  let b" && block("p", "a\u{2028}b").plainText(0, 3) == "a\u{2028}b", "code is copied with its line breaks as they are stored")
}

do {
  // Beside the structure of a copy the text can be longer than text alone, up to the limit that the structure has.
  func paste(_ count: Int, _ forms: CopiedForms?) -> [InputRefusal] {
    var screen = InputScreen([block("a", "above")])
    screen.select(InputSelection(at("a", 1)))
    screen.submit(.paste(String(repeating: "x", count: count), copied: forms))
    check(screen.sent.isEmpty != screen.refusals.isEmpty, "a paste of \(count) is sent or refused")
    return screen.refusals.map(\.reason)
  }
  let copied = CopiedForms(fragment: "{", html: nil)
  check(paste(InputQueue.formLimit, copied).isEmpty && paste(InputQueue.formLimit + 1, copied) == [.tooLarge], "text beside a structure has a limit")
  check(paste(InputQueue.insertLimit, nil).isEmpty && paste(InputQueue.insertLimit + 1, nil) == [.tooLarge], "text alone has a lower one")
}

do { // A comment: its formatting is one edit over the lines selected, and a link needs no selection.
  func edits(_ selected: InputSelection, _ action: InputAction, comment: Bool = true) -> [InputEdit] {
    var screen = InputScreen(five)
    screen.requests.comment = comment
    screen.select(selected)
    screen.submit(action)
    check(screen.refusals.isEmpty == comment, "\(action) in a comment: \(screen.refusals)")
    return screen.sent.flatMap(\.edits).map(\.edit)
  }
  for selected in [three, InputSelection(at("c", 3))] {
    let edit = edits(selected, .format("ordered")).first
    check(edit?.type == .formatBlocks && edit?.range == selected && edit?.format == "ordered", "a list of the lines selected, or of the one with the caret")
  }
  let caret = InputSelection(at("c", 3))
  let link = edits(caret, .link("https://example.com")).first
  check(link?.type == .setLink && link?.range == caret && link?.href == "https://example.com", "a link is put in at the caret of a comment")
  check(edits(caret, .link("https://example.com"), comment: false).isEmpty, "and not in a page")
}

do { // Someone else changes nothing in a comment, but a key becomes a link while more is typed: a waiting format finds its lines.
  var screen = InputScreen(five)
  screen.requests.comment = true
  screen.select(InputSelection(at("b", 0)))
  screen.submit(.text("x"))
  screen.select(three)
  screen.submit(.format("quote"))
  screen.applied([splice("b", 0, 0, "x")])
  check(screen.last?.type == .formatBlocks && screen.last?.range == from(at("b", 7), to: at("d", 5)), "a format waits for what was typed before it")
}

if failures == 0 { print("all checks passed") } else { exit(1) }
