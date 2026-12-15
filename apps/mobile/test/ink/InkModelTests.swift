// Compiled with modules/study-ink/ios/InkCodec.swift, FileInkModel.swift and InkModel.swift by native.test.ts (macOS
// only): a native view's items, updates, undo history and File clipping, without PencilKit.
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
  if !condition { failures += 1; print("FAIL line \(line): \(message)") }
}

func stroke(_ id: String, x: Double = 0) -> InkItem {
  InkItem(id: id, payload: .init(data: "TkkBQAABKAABAAAA", transform: x == 0 ? nil : [1, 0, 0, 1, x, 0]))
}
func ids(_ items: [InkItem]) -> [String] { items.map(\.id) }

/// A view's bookkeeping as InkViewModel does it: emit a commit, then record how to take it back.
struct View {
  var state = InkViewState()
  var history = InkHistory()

  mutating func emit(_ commit: InkCommit, role: InkHistory.Role = .edit, groups: [Int]? = nil) throws {
    let before = state.items
    let next = try applyInkEdits(commit.edits, to: before)
    state.committed(commit, items: next)
    history.record(commit, before: before, after: next, role: role, groups: groups)
  }

  mutating func receive(_ update: InkUpdate) throws {
    guard state.accept(update) else { return }
    history.refuse(update.refused ?? [])
    history.settle(update.settled ?? [])
    let next = try state.applying(update)
    state.set(items: next.items, unconfirmed: next.unconfirmed)
  }

  /// Undo or redo, as the view asks for it; returns the step's outcome and applies it like the view.
  @discardableResult
  mutating func step(back: Bool) throws -> String {
    try perform(history.request(back: back, items: state.items), back: back)
  }

  /// What the view does once commits settled: the undo or redo that was waiting, if it still applies.
  @discardableResult
  mutating func resume() throws -> String {
    guard let (back, step) = history.resume(items: state.items) else { return "nothing" }
    return try perform(step, back: back)
  }

  private mutating func perform(_ step: InkHistory.Step, back: Bool) throws -> String {
    switch step {
    case .nothing: return "nothing"
    case .waiting: return "waiting"
    case .dropped: return "dropped"
    case .apply(let edits, let skipped, let groups):
      let commit = InkCommit(endedAtMs: 0, kind: .undo, edits: edits)
      try emit(commit, role: back ? .undo : .redo, groups: groups)
      try receive(InkUpdate(id: "ack-\(commit.id)", edits: [], seen: commit.id, settled: [commit.id]))
      return skipped ? "partial" : "applied"
    }
  }
}

func pdf(_ id: String, _ x: Double) -> InkItem {
  InkItem(id: id, anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [FileInkStroke(tool: .pen, color: "#2563eb", width: 0.004, points: [[x, 0.3, 0.5, 0], [x + 0.2, 0.35, 0.6, 16]])]), color: "blue")
}

func ack(_ commit: InkCommit) -> InkUpdate { InkUpdate(id: "ack-\(commit.id)", edits: [], seen: commit.id, settled: [commit.id]) }

do {
  // Draw A, change it in place (a PDF annotation keeps its ID when partly erased), undo the change, then the drawing.
  var view = View()
  view.history.requiresSettlement = true
  let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("a")])])
  try view.emit(draw)
  check(try view.step(back: true) == "waiting", "an undo waits until the drawing is journalled")
  try view.receive(ack(draw))
  let change = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [stroke("a", x: 20)])])
  try view.emit(change)
  try view.receive(ack(change))
  check(try view.step(back: true) == "applied", "undoes the change")
  check(view.state.items == [stroke("a")], "the stroke is back as it was under its own ID")
  check(try view.step(back: true) == "applied", "undoes the drawing after undoing the change")
  check(view.state.items.isEmpty, "nothing is left")
  check(try view.step(back: false) == "applied" && ids(view.state.items) != [], "redoes the drawing")
} catch { check(false, "change and undo: \(error)") }

do {
  // A deletion the engine refuses: the page shows the originals again and names the refused commit.
  var view = View()
  view.history.requiresSettlement = true
  try view.receive(InkUpdate(id: "s1", seq: 1, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])]))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: []), InkEdit(replace: "b", items: [])])
  try view.emit(erase)
  check(view.state.items.isEmpty, "the erase shows at once")
  try view.receive(InkUpdate(id: "s2", seq: 2, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])], seen: erase.id, refused: [erase.id]))
  check(ids(view.state.items) == ["a", "b"], "the refused erase is taken back, not re-applied")
  check(try view.step(back: true) == "nothing", "a refused commit leaves nothing to undo")
  check(view.state.items.count == 2, "undo never duplicates the strokes (was four)")
} catch { check(false, "refused deletion: \(error)") }

do {
  // Without knowing about the refusal, the step still checks what the commit left behind.
  var view = View()
  try view.receive(InkUpdate(id: "s1", seq: 1, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])]))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: []), InkEdit(replace: "b", items: [])])
  try view.emit(erase)
  try view.receive(InkUpdate(id: "s2", seq: 2, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])], seen: erase.id))
  check(try view.step(back: true) == "dropped", "an inverse whose strokes are back already is dropped")
  check(view.state.items.count == 2, "still two strokes")
  // A stroke changed in place, then changed by someone else: the undo is dropped rather than overwriting it.
  let change = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [stroke("a", x: 5)])])
  try view.emit(change)
  try view.receive(InkUpdate(id: "s3", seq: 3, clear: true, edits: [InkEdit(items: [stroke("a", x: 9), stroke("b")])], seen: change.id))
  check(try view.step(back: true) == "dropped", "the change's undo is dropped once the stroke changed elsewhere")
} catch { check(false, "verification: \(error)") }

do {
  // 1,000 local strokes, each acknowledged without a drawing change: the view keeps no unconfirmed commits.
  var view = View()
  for n in 0..<1000 {
    let commit = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("s\(n)")])])
    try view.emit(commit)
    try view.receive(InkUpdate(id: "u\(n)", seq: n + 1, edits: [], seen: commit.id, settled: [commit.id]))
  }
  check(view.state.unconfirmed.isEmpty, "acknowledged commits are forgotten")
  check(view.state.items.count == 1000, "acknowledgements never change the items")
  check(!view.state.accept(InkUpdate(id: "old", seq: 3, edits: [])), "an update already applied is skipped")
} catch { check(false, "acknowledgements: \(error)") }

do {
  // A snapshot from before the view's latest commit: the commit is applied again on top.
  var view = View()
  let first = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("a")])])
  let second = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("b")])])
  try view.emit(first)
  try view.emit(second)
  try view.receive(InkUpdate(id: "s", seq: 1, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("r")])], seen: first.id))
  check(ids(view.state.items) == ["a", "r", "b"], "the later commit survives the snapshot")
} catch { check(false, "rebase: \(error)") }

do {
  // An erase while a snapshot is waiting: an unrelated remote stroke does not cancel it, a change to the erased
  // stroke does.
  var view = View()
  try view.receive(InkUpdate(id: "s1", seq: 1, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])]))
  let remote = InkUpdate(id: "s2", seq: 2, clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b"), stroke("r")])])
  check(!view.state.conflicts(["a"], pending: [remote]), "another device drawing elsewhere is no conflict")
  let changed = InkUpdate(id: "s3", seq: 3, clear: true, edits: [InkEdit(items: [stroke("a", x: 3), stroke("b")])])
  check(view.state.conflicts(["a"], pending: [changed]), "a remote change to the same stroke is")
  let erased = InkUpdate(id: "s4", seq: 4, clear: true, edits: [InkEdit(items: [stroke("b")])])
  check(view.state.conflicts(["a"], pending: [erased]), "so is a remote erase of it")
  // The erase goes ahead and is rebased onto the remote snapshot when that is applied.
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [stroke("a", x: 7)])])
  try view.emit(erase)
  try view.receive(remote)
  check(view.state.items == [stroke("a", x: 7), stroke("b"), stroke("r")], "the erase and the remote stroke both stay")
} catch { check(false, "conflicts: \(error)") }

if true {
  // A captured File stroke is clipped to the page box: only the new boundary point is interpolated.
  let sample = { (x: Double, time: Double) in FileInkClip.Sample(x: x, y: 0.5, pressure: 0.4 + time / 250, time: time) }
  let clipped = FileInkClip.runs([sample(0.5, 0), sample(1.5, 100)])
  check(clipped.count == 1 && clipped[0].count == 2, "one run inside the page")
  if let end = clipped.first?.last {
    check(abs(end.x - 1) < 1e-9 && abs((end.pressure ?? 0) - 0.6) < 1e-9 && end.time == 50, "only the new boundary is interpolated: \(end)")
  }
  check(FileInkClip.runs([sample(1.2, 0), sample(1.5, 10)]).isEmpty, "a stroke outside the page keeps no points")
}

do {
  // Seventh review: an undo asked for while its stroke is being journalled is bound to that stroke. A second stroke
  // drawn meanwhile cancels it; it never takes back the second stroke instead.
  var view = View()
  view.history.requiresSettlement = true
  let first = InkCommit(endedAtMs: 1, kind: .stroke, edits: [InkEdit(items: [stroke("first")])])
  let second = InkCommit(endedAtMs: 2, kind: .stroke, edits: [InkEdit(items: [stroke("second")])])
  try view.emit(first)
  check(try view.step(back: true) == "waiting", "the undo waits for the first stroke")
  try view.emit(second)
  try view.receive(ack(first))
  try view.receive(ack(second))
  check(try view.resume() == "nothing", "the history moved on: the waiting undo is cancelled")
  check(ids(view.state.items) == ["first", "second"], "both strokes stay: \(ids(view.state.items))")
  check(view.history.deferred == nil, "nothing waits any more")
  check(try view.step(back: true) == "applied" && ids(view.state.items) == ["first"], "a new undo takes back the second stroke")
} catch { check(false, "deferred undo diverged: \(error)") }

do {
  // The same undo without anything drawn meanwhile runs once its stroke is journalled.
  var view = View()
  view.history.requiresSettlement = true
  let first = InkCommit(endedAtMs: 1, kind: .stroke, edits: [InkEdit(items: [stroke("first")])])
  try view.emit(first)
  check(try view.step(back: true) == "waiting", "the undo waits")
  check(try view.resume() == "waiting", "still waiting before the acknowledgement")
  try view.receive(ack(first))
  check(try view.resume() == "applied", "applied once journalled")
  check(view.state.items.isEmpty, "the first stroke is taken back")
  check(try view.resume() == "nothing", "and only once")
} catch { check(false, "deferred undo: \(error)") }

do {
  // A waiting undo whose commit the engine refused is cancelled, and a redo waiting for an undo is bound the same way.
  var view = View()
  view.history.requiresSettlement = true
  let first = InkCommit(endedAtMs: 1, kind: .stroke, edits: [InkEdit(items: [stroke("first")])])
  try view.emit(first)
  check(try view.step(back: true) == "waiting", "the undo waits")
  try view.receive(InkUpdate(id: "r", clear: true, edits: [InkEdit(items: [])], seen: first.id, refused: [first.id]))
  check(view.history.deferred == nil, "a refused commit cancels the waiting undo")
  check(try view.resume() == "nothing", "nothing runs")
} catch { check(false, "deferred undo refused: \(error)") }

do {
  // Seventh review, finding 6: a PDF erase of A and B whose delete of B the server refused. The page shows B again.
  // Undo brings A back and leaves B alone; it neither drops the whole undo nor adds a second B (main did).
  var view = View()
  view.history.requiresSettlement = true
  let a = pdf("a", 0.1), b = pdf("b", 0.5)
  try view.receive(InkUpdate(id: "1", clear: true, edits: [InkEdit(items: [a, b])]))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [a, b].map { InkEdit(replace: $0.id, items: []) })
  try view.emit(erase)
  try view.receive(ack(erase))
  try view.receive(InkUpdate(id: "2", clear: true, edits: [InkEdit(items: [b])]))
  check(try view.step(back: true) == "partial", "the undo applies to A only")
  check(view.state.items.count == 2, "A and B, once each: \(view.state.items.count)")
  check(view.state.items.filter { $0.anchor == a.anchor }.count == 1, "A is back")
  check(view.state.items.filter { $0.anchor == b.anchor }.count == 1, "B is not copied")
  // Redo erases only what the undo brought back.
  check(try view.step(back: false) == "applied", "redo applies")
  check(ids(view.state.items) == ["b"], "only B remains: \(ids(view.state.items))")
} catch { check(false, "partial erase undo: \(error)") }

do {
  // Redo of a partial undo of a surface erase stays whole: pieces of one stroke never come back on their own.
  var view = View()
  view.history.requiresSettlement = true
  try view.receive(InkUpdate(id: "1", clear: true, edits: [InkEdit(items: [stroke("x"), stroke("y")])]))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "x", items: [stroke("x1"), stroke("x2")]), InkEdit(replace: "y", items: [])])
  try view.emit(erase)
  try view.receive(ack(erase))
  check(try view.step(back: true) == "applied", "undo the erase")
  check(view.state.items.count == 2 && !view.state.items.contains { ["x1", "x2"].contains($0.id) }, "both strokes are back whole")
  // One part per stroke, as in the erase: x's pieces together, y on its own.
  check(view.history.redoStack.last?.parts.map(\.edits.count).sorted() == [1, 2], "the undo's redo keeps one part per stroke")
} catch { check(false, "redo whole: \(error)") }

do {
  // Review of PR #384, finding 5: erase A and B on a PDF, undo, redo, and the server refuses the redo's delete of B
  // (B shows again). Undo then brings A back once and leaves B alone: the redo kept one part per annotation.
  var view = View()
  view.history.requiresSettlement = true
  let a = pdf("a", 0.1), b = pdf("b", 0.5)
  try view.receive(InkUpdate(id: "1", clear: true, edits: [InkEdit(items: [a, b])]))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [a, b].map { InkEdit(replace: $0.id, items: []) })
  try view.emit(erase)
  try view.receive(ack(erase))
  check(try view.step(back: true) == "applied", "undo the erase")
  let restoredB = view.state.items.first { $0.anchor == b.anchor }!
  check(try view.step(back: false) == "applied", "redo the erase")
  try view.receive(InkUpdate(id: "2", clear: true, edits: [InkEdit(items: [restoredB])]))
  check(try view.step(back: true) == "partial", "the undo applies to A only")
  check(view.state.items.filter { $0.anchor == a.anchor }.count == 1, "A is back once")
  check(view.state.items.filter { $0.anchor == b.anchor }.count == 1, "B is not copied")
} catch { check(false, "refused redo then undo: \(error)") }

do {
  // Draw, partly erase (the stroke is replaced by a piece with a new ID), undo twice, redo twice. Redoing the drawing
  // brings the stroke back under a fresh ID; the erase's redo follows it there instead of being dropped.
  var view = View()
  view.history.requiresSettlement = true
  let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("a")])])
  try view.emit(draw)
  try view.receive(ack(draw))
  let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [stroke("a2", x: 20)])])
  try view.emit(erase)
  try view.receive(ack(erase))
  check(try view.step(back: true) == "applied", "undoes the erase")
  check(try view.step(back: true) == "applied", "undoes the drawing after the erase's undo restored it under a fresh ID")
  check(view.state.items.isEmpty, "nothing is left")
  check(try view.step(back: false) == "applied", "redoes the drawing")
  let restored = view.state.items.first?.id
  check(view.state.items.count == 1 && restored != "a", "the drawing comes back under a fresh ID")
  check(try view.step(back: false) == "applied", "redoes the erase on the restored stroke")
  check(view.state.items.count == 1 && view.state.items.first?.payload?.transform == [1, 0, 0, 1, 20, 0], "one piece, erased again")
  check(try view.step(back: true) == "applied", "undoes the redone erase")
  check(try view.step(back: true) == "applied", "undoes the redone drawing")
  check(view.state.items.isEmpty, "nothing is left again")
} catch { check(false, "redo after restore: \(error)") }

do {
  // Draw two strokes, partly erase both, then undo twice and redo twice, four times over.
  var view = View()
  view.history.requiresSettlement = true
  let ink = [stroke("a"), stroke("b")]
  let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: ink)])
  try view.emit(draw)
  try view.receive(ack(draw))
  let erase = InkCommit(endedAtMs: 1, kind: .erase, edits: ink.map { InkEdit(replace: $0.id, items: [stroke($0.id + "m", x: 77)]) })
  try view.emit(erase)
  try view.receive(ack(erase))
  for _ in 1...4 {
    for back in [true, true, false, false] { check(try view.step(back: back) == "applied", "every step applies") }
    check(view.state.items.count == 2 && view.state.items.allSatisfy { $0.payload?.transform?[4] == 77 }, "both pieces are back")
  }
} catch { check(false, "cycles: \(error)") }

do {
  // The owner's Whiteboard (build 5): draw, erase, then a snapshot that predates the erase lands. The erased stroke
  // stays gone, and the view does not change at all.
  var view = View()
  try view.receive(InkUpdate(id: "s1", seq: 1, clear: true, edits: [InkEdit(items: [])]))
  let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("letter")])])
  try view.emit(draw)
  let erase = InkCommit(endedAtMs: 1, kind: .erase, edits: [InkEdit(replace: "letter", items: [])])
  try view.emit(erase)
  // JavaScript had received both commits but the engine had journalled only the stroke.
  let stale = InkUpdate(id: "s2", seq: 2, clear: true, edits: [InkEdit(items: [stroke("letter")])], seen: draw.id)
  let next = try view.state.applying(stale)
  check(next.items.isEmpty, "the erase is applied again over the stale snapshot: \(ids(next.items))")
  check(next.items == view.state.items, "nothing to redraw")
  try view.receive(stale)
  check(view.state.items.isEmpty, "the letter stays erased")
} catch { check(false, "stale snapshot after erase: \(error)") }

if failures == 0 { print("all checks passed") } else { exit(1) }
