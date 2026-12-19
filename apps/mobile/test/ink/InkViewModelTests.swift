// Compiled with modules/study-ink/ios/InkCodec.swift, FileInkModel.swift, InkModel.swift and InkViewModel.swift by
// native.test.ts (macOS only): a native view's bookkeeping (StudyInkView delegates to InkViewModel) with a stand-in
// for its UIKit side.
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
  if !condition { failures += 1; print("FAIL line \(line): \(message)") }
}

func stroke(_ id: String, x: Double = 0) -> InkItem {
  InkItem(id: id, payload: .init(data: "TkkBQAABKAABAAAA", transform: x == 0 ? nil : [1, 0, 0, 1, x, 0]))
}
func pdf(_ id: String, _ x: Double) -> InkItem {
  InkItem(id: id, anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [FileInkStroke(tool: .pen, color: "#2563eb", width: 0.004, points: [[x, 0.3, 0.5, 0], [x + 0.2, 0.35, 0.6, 16]])]), color: "blue")
}
func json<T: Encodable>(_ value: T) -> String { String(decoding: try! JSONEncoder().encode(value), as: UTF8.self) }
func ids(_ items: [InkItem]) -> [String] { items.map(\.id) }

/// The view's UIKit side: whether a canvas is busy, and what was sent to JavaScript.
@MainActor final class Host: InkViewHost {
  var inkBusy = false
  var inkOffScreen = false
  var inkClockMs: Double { 0 }
  var inkUndoDropped: String { "undoDropped" }
  /// Commits sent, in order: `event` (the view's own event), `channel` (the module) or `resent` (sent again on detach).
  var sent = [(path: String, commit: InkCommit)]()
  var refreshes = 0
  var errors = [String]()

  func inkSend(_ json: String, detached: Bool) { record(json, detached ? "channel" : "event") }
  func inkResend(_ json: String) { record(json, "resent") }
  func inkRefresh() { refreshes += 1 }
  func inkUndoChanged() {}
  func inkReport(_ error: Error) { errors.append(error.localizedDescription) }

  private func record(_ json: String, _ path: String) {
    sent.append((path, try! JSONDecoder().decode(InkCommit.self, from: Data(json.utf8))))
  }
}

/// A view model with its host, and the main queue as a list run on demand.
@MainActor final class Fixture {
  let host = Host()
  let model = InkViewModel()
  var queue = [@MainActor () -> Void]()

  init(items: [InkItem] = []) {
    model.host = host
    model.requiresSettlement = true
    model.later = { [unowned self] work in self.queue.append(work) }
    if !items.isEmpty { receive(InkUpdate(id: "start", seq: next(), clear: true, edits: [InkEdit(items: items)])) }
  }

  private var seq = 0
  func next() -> Int { seq += 1; return seq }

  func receive(_ updates: InkUpdate...) { model.setUpdate(json(updates)) }
  func ack(_ commit: InkCommit) { receive(InkUpdate(id: "ack-\(commit.id)", seq: next(), edits: [], seen: commit.id, settled: [commit.id])) }
  /// Acknowledges the newest commit sent.
  func ackNewest() { if let last = host.sent.last?.commit { ack(last) } }

  func drain() {
    while !queue.isEmpty { queue.removeFirst()() }
  }
}

@MainActor func checks() {
  // Review of PR #384, finding 6: draw A and undo before it is journalled (the undo waits). A touch begins; A's
  // acknowledgement arrives while the canvas is busy; the touch is cancelled without a commit. When the canvas goes quiet
  // the waiting undo runs, for A only.
  do {
    let f = Fixture()
    let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("a")])])
    try f.model.edit(draw)
    f.model.undo()
    check(f.model.history.deferred?.commit == draw.id, "the undo waits for A's commit")
    f.host.inkBusy = true
    f.ack(draw)
    f.drain()
    check(ids(f.model.items) == ["a"], "nothing is undone while the canvas is busy")
    f.host.inkBusy = false
    f.model.idle()
    f.drain()
    check(f.model.items.isEmpty, "the undo ran once the canvas went quiet: \(ids(f.model.items))")
    check(f.model.history.deferred == nil, "nothing waits any more")
    check(f.host.sent.map(\.commit.kind) == [.stroke, .undo], "the stroke and its undo were sent: \(f.host.sent.map(\.commit.kind))")
  } catch { check(false, "deferred undo after a cancelled touch: \(error)") }

  // A stroke drawn during that touch moves the history on: the waiting undo is cancelled, never applied to the new stroke.
  do {
    let f = Fixture()
    let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("a")])])
    try f.model.edit(draw)
    f.model.undo()
    f.host.inkBusy = true
    f.ack(draw)
    try f.model.edit(InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("b")])]))
    f.host.inkBusy = false
    f.model.idle()
    f.drain()
    check(ids(f.model.items) == ["a", "b"], "both strokes stay: \(ids(f.model.items))")
  } catch { check(false, "deferred undo cancelled by a stroke: \(error)") }

  // Review of PR #384, finding 5, through the view: erase A and B on a PDF, undo, redo; the server refuses the redo's
  // delete of B. Undo brings A back once and leaves B alone (main: A×1 B×2; before the fix: A×0 B×1).
  do {
    let a = pdf("a", 0.1), b = pdf("b", 0.5)
    let f = Fixture(items: [a, b])
    try f.model.edit(InkCommit(endedAtMs: 0, kind: .erase, edits: [a, b].map { InkEdit(replace: $0.id, items: []) }))
    f.ackNewest()
    f.model.undo()
    f.ackNewest()
    let restoredB = f.model.items.first { $0.anchor == b.anchor }!
    f.model.redo()
    f.ackNewest()
    f.receive(InkUpdate(id: "refused", seq: f.next(), clear: true, edits: [InkEdit(items: [restoredB])]))
    f.model.undo()
    check(f.model.items.filter { $0.anchor == a.anchor }.count == 1, "A is back once")
    check(f.model.items.filter { $0.anchor == b.anchor }.count == 1, "B is not copied")
    check(f.host.errors == ["undoDropped"], "the person is told B could not be undone: \(f.host.errors)")
  } catch { check(false, "refused redo then undo: \(error)") }

  // Review of PR #384, finding 3: React can unmount the view before JavaScript handles a commit's event, and drops it.
  // Leaving the screen sends every commit JavaScript has not confirmed again through the channel, before the commits
  // the canvases flush, in order.
  do {
    let f = Fixture(items: [stroke("a")])
    let draw = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: [stroke("b")])])
    try f.model.edit(draw)
    let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [])])
    f.model.detach { try? f.model.edit(erase) }
    check(f.host.sent.map(\.path) == ["event", "resent", "channel"], "the stroke is sent again, then the flushed erase: \(f.host.sent.map(\.path))")
    check(f.host.sent.map(\.commit.id) == [draw.id, draw.id, erase.id], "same commits, same order")
    // Once JavaScript confirmed them, leaving again sends nothing twice.
    f.receive(InkUpdate(id: "seen", seq: f.next(), edits: [], seen: erase.id, settled: [draw.id, erase.id]))
    f.model.detach {}
    check(f.host.sent.count == 3, "confirmed commits are not sent again")
  } catch { check(false, "detach: \(error)") }

  // An old canvas projection must not borrow a newer base from the view, even on detach.
  do {
    let a = pdf("a", 0.1), b = pdf("b", 0.2)
    let f = Fixture(items: [a, b])
    let edits = [InkEdit(replace: "a", items: [], base: a), InkEdit(replace: "b", items: [], base: pdf("b", 0.3))]
    do {
      try f.model.edit(InkCommit(endedAtMs: 0, kind: .erase, edits: edits))
      check(false, "stale canvas erase should throw")
    } catch { check(error.localizedDescription.contains("Ink changed"), "the stale erase is visible") }
    f.model.detach {}
    check(f.host.sent.isEmpty && f.model.items == [a, b] && !f.model.canUndo, "no part of the stale erase took effect")
  }

  // An erase the page refuses is taken back by the refusal's snapshot: the view shows the strokes again and has
  // nothing to undo.
  do {
    let f = Fixture(items: [stroke("a"), stroke("b")])
    let refreshes = f.host.refreshes
    let erase = InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [stroke("a2", x: 20)])])
    try f.model.edit(erase)
    check(ids(f.model.items) == ["a2", "b"], "the erase shows at once")
    f.receive(InkUpdate(id: "refused", seq: f.next(), clear: true, edits: [InkEdit(items: [stroke("a"), stroke("b")])], seen: erase.id, refused: [erase.id]))
    check(ids(f.model.items) == ["a", "b"], "the strokes are back: \(ids(f.model.items))")
    check(f.host.refreshes == refreshes + 1, "the canvases are redrawn")
    check(!f.model.canUndo, "nothing to undo")
  } catch { check(false, "refused erase: \(error)") }

  // Archive issue 389: another pane's erase of the same PDF annotation arrives while this canvas is busy. This view's
  // erase still goes to the page with the annotation it changed as its base: the journal keeps both erases, or refuses.
  // A packed stroke changed meanwhile is still refused here, as before.
  do {
    let two = FileInkAnchor(pages: [.init(page: 1)], strokes: [pdf("x", 0.1).anchor!.strokes[0], pdf("x", 0.5).anchor!.strokes[0]])
    let x = InkItem(id: "x", anchor: two, color: "blue")
    var others = x, mine = x
    others.anchor!.strokes.removeFirst()
    mine.anchor!.strokes.removeLast()
    let f = Fixture(items: [x])
    f.host.inkBusy = true
    f.receive(InkUpdate(id: "other", seq: f.next(), clear: true, edits: [InkEdit(items: [others])]))
    check(f.model.items == [x], "the update waits for the touch")
    try f.model.edit(InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "x", items: [mine])]))
    check(f.host.sent.last?.commit.edits.first?.base == x, "the erase is sent with the annotation it changed")
    f.host.inkBusy = false
    f.model.idle()
    check(f.model.items == [mine], "the view shows its own erase until the page answers")
  } catch { check(false, "File erase while an update waits: \(error)") }
  do {
    let f = Fixture(items: [stroke("a")])
    f.host.inkBusy = true
    f.receive(InkUpdate(id: "other", seq: f.next(), clear: true, edits: [InkEdit(items: [stroke("a", x: 20)])]))
    do {
      try f.model.edit(InkCommit(endedAtMs: 0, kind: .erase, edits: [InkEdit(replace: "a", items: [])]))
      check(false, "a stale packed erase should throw")
    } catch { check(error.localizedDescription.contains("Ink changed") && f.host.sent.isEmpty, "the stale packed erase is refused") }
  }
}

MainActor.assumeIsolated { checks() }

if failures == 0 { print("all checks passed") } else { exit(1) }
