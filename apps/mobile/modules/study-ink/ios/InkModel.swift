import CoreGraphics
import Foundation

/// The items, commits and updates a native ink view exchanges with JavaScript (src/ink/store.ts), and the view's
/// bookkeeping of them. Plain Swift without PencilKit, checked on the Mac by test/ink/InkModelTests.swift.

struct InkItem: Codable, Equatable {
  struct Payload: Codable, Equatable {
    var data: String
    var transform: [Double]? = nil

    var matrix: CGAffineTransform {
      guard let m = transform else { return .identity }
      return CGAffineTransform(a: m[0], b: m[1], c: m[2], d: m[3], tx: m[4], ty: m[5])
    }

    func validate() throws {
      if let transform {
        guard transform.count == 6, transform.allSatisfy(\.isFinite),
              matrix.a * matrix.d - matrix.b * matrix.c != 0 else { throw InkFailure("Invalid surface transform") }
      }
    }
  }

  var id: String
  var anchor: FileInkAnchor? = nil
  var color: String? = nil
  var payload: Payload? = nil

  static func newID() -> String { UUID().uuidString.lowercased() }
}

struct InkEdit: Codable {
  /// An omitted ID appends. An existing ID is replaced in-place by zero or more items.
  var replace: String? = nil
  var items: [InkItem]
  /// Original File annotation from the canvas projection, or the view for undo and redo.
  var base: InkItem? = nil
  /// A whole File annotation is restored under a fresh ID only if its old ID is still absent.
  var restore: String? = nil
}

struct InkCommit: Codable {
  enum Kind: String, Codable { case stroke, erase, undo }
  var id = InkItem.newID()
  var endedAtMs: Double
  var kind: Kind
  var edits: [InkEdit]
  var scripted = false
  var recoveryBeganAtMs: Double? = nil

  /// A canvas can still be harvesting its old projection during a refresh. Check that original before
  /// changing the view. Undo and redo already checked the view's items in InkHistory.step.
  func withFileBases(_ before: [InkItem]) throws -> InkCommit {
    guard edits.contains(where: { $0.replace != nil && ($0.base != nil || before.first?.anchor != nil) }) else { return self }
    let shown = Dictionary(uniqueKeysWithValues: before.map { ($0.id, $0) })
    var commit = self
    for index in edits.indices {
      guard let id = edits[index].replace else { continue }
      guard var original = shown[id], edits[index].base == nil || edits[index].base == original else {
        throw InkFailure("Ink changed while erasing. Retry on the latest drawing.")
      }
      // Keep native bytes in the original for undo, never in the base crossing the bridge.
      original.anchor?.native = nil
      commit.edits[index].base = original
    }
    return commit
  }
}

struct InkUpdate: Codable {
  var id: String
  /// Increasing per JavaScript runtime: an update at or below the last applied one is skipped.
  var seq: Int? = nil
  var clear: Bool? = nil
  var edits: [InkEdit]
  /// The last commit of this view that JavaScript had received when it built this update.
  var seen: String? = nil
  /// Commits the engine journalled, or refused, since the last update.
  var settled: [String]? = nil
  var refused: [String]? = nil

  /// One update or a list of them, in order (src/ink/feed.ts `InkUpdateQueue`).
  static func decodeList(_ json: String) throws -> [InkUpdate] {
    let data = Data(json.utf8)
    if json.first(where: { !$0.isWhitespace }) == "[" { return try JSONDecoder().decode([InkUpdate].self, from: data) }
    return [try JSONDecoder().decode(InkUpdate.self, from: data)]
  }
}

/// Applies a commit again on top of a snapshot that may already contain it: an edit whose target is gone is skipped,
/// and an item already present is not added twice. The same rule as `rebaseInkEdits` in src/ink/feed.ts.
/// Linear in the items and edits: each item sits in a slot (its position), found by ID, as in src/ink/feed.ts.
func rebaseInkEdits(_ edits: [InkEdit], onto items: [InkItem]) -> [InkItem] {
  guard !edits.isEmpty else { return items }
  var slots = items.map { [$0] }
  var slotOf = [String: Int](minimumCapacity: items.count)
  for (index, item) in items.enumerated() where slotOf[item.id] == nil { slotOf[item.id] = index }
  for edit in edits {
    let fresh = edit.items.filter { slotOf[$0.id] == nil || $0.id == edit.replace }
    if let id = edit.replace {
      guard let index = slotOf[id], let at = slots[index].firstIndex(where: { $0.id == id }) else { continue }
      slots[index].replaceSubrange(at...at, with: fresh)
      slotOf[id] = nil
      for item in fresh where slotOf[item.id] == nil { slotOf[item.id] = index }
    } else if !fresh.isEmpty {
      slots.append(fresh)
      for item in fresh where slotOf[item.id] == nil { slotOf[item.id] = slots.count - 1 }
    }
  }
  return slots.flatMap { $0 }
}

func applyInkEdits(_ edits: [InkEdit], to items: [InkItem]) throws -> [InkItem] {
  var updated = items
  for edit in edits {
    if let id = edit.replace, let index = updated.firstIndex(where: { $0.id == id }) {
      updated.replaceSubrange(index...index, with: edit.items)
    } else {
      updated += edit.items
    }
  }
  guard Set(updated.map(\.id)).count == updated.count else { throw InkFailure("Duplicate ink item ID") }
  return updated
}

/// What a native view shows, and its own commits JavaScript has not yet confirmed seeing.
///
/// A snapshot from JavaScript (`clear`) can be built before it received the view's latest commits; those are applied
/// again on top (`rebaseInkEdits`). An update's `seen` names the last commit it accounts for, so earlier ones are
/// forgotten; every settled commit is acknowledged that way, so the list stays short while drawing.
struct InkViewState {
  private(set) var items = [InkItem]()
  private(set) var unconfirmed = [InkCommit]()
  private var lastSeq = 0
  private var lastUpdate: String?

  /// Whether the update is new (not one this view already took).
  mutating func accept(_ update: InkUpdate) -> Bool {
    if let seq = update.seq {
      guard seq > lastSeq else { return false }
      lastSeq = seq
    } else if update.id == lastUpdate {
      return false
    }
    lastUpdate = update.id
    return true
  }

  /// The items and unconfirmed commits after an update.
  static func applying(_ update: InkUpdate, to items: [InkItem], unconfirmed: [InkCommit]) throws -> (items: [InkItem], unconfirmed: [InkCommit]) {
    var remaining = unconfirmed
    if let seen = update.seen, let index = remaining.firstIndex(where: { $0.id == seen }) { remaining.removeSubrange(...index) }
    if update.clear != true && update.edits.isEmpty { return (items, remaining) }
    var next = try applyInkEdits(update.edits, to: update.clear == true ? [] : items)
    if update.clear == true {
      for commit in remaining { next = rebaseInkEdits(commit.edits, onto: next) }
    }
    return (next, remaining)
  }

  func applying(_ update: InkUpdate) throws -> (items: [InkItem], unconfirmed: [InkCommit]) {
    try Self.applying(update, to: items, unconfirmed: unconfirmed)
  }

  mutating func set(items: [InkItem], unconfirmed: [InkCommit]) {
    self.items = items
    self.unconfirmed = unconfirmed
  }

  /// The view made a commit: it shows `items` now.
  mutating func committed(_ commit: InkCommit, items: [InkItem]) {
    unconfirmed.append(commit)
    self.items = items
  }

  /// Whether the updates still waiting would change any of these items from what the view shows: then a gesture that
  /// replaces them works on stale ink. Changes elsewhere (another device drawing on the same sheet) do not count; the
  /// gesture is rebased onto them when they are applied.
  func conflicts(_ ids: Set<String>, pending: [InkUpdate]) -> Bool {
    guard !ids.isEmpty, !pending.isEmpty else { return false }
    var state = (items: items, unconfirmed: unconfirmed)
    do {
      for update in pending { state = try Self.applying(update, to: state.items, unconfirmed: state.unconfirmed) }
    } catch { return true }
    let before = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let after = Dictionary(state.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return ids.contains { before[$0] != after[$0] }
  }
}

/// Undo and redo of a view's own commits.
///
/// Each step remembers the commit it takes back and what that commit left behind. A step is applied only once the
/// engine has journalled its commit (when the page acknowledges commits), never for a commit the engine refused (the
/// view already showed the original again), and only while the items it targets look exactly as the commit left them.
/// Otherwise undoing a refused deletion would add copies of strokes that were never removed.
///
/// A gesture's edits are independent of each other (one per stroke or annotation it erased, moved or drew), so its
/// undo is checked per edit: when one of several erased annotations shows again (its delete was refused), the others
/// still come back and that one is not copied. An undo or redo commit keeps the parts of the step it applied: the edits
/// of one part (the fragments of one stroke) are taken back together, and independent parts (one per annotation) each
/// on their own, across any number of undos and redos.
///
/// An undo asked for while its commit is still being journalled waits for that commit, and only for it: it is
/// cancelled when the history moves on meanwhile (a new stroke), so it never takes back another entry.
///
/// A new edit clears the redo steps, as on `main`.
struct InkHistory {
  /// The inverse of one edit of a commit, and the items it relies on.
  struct Part {
    var edits: [InkEdit]
    /// Items as the commit left them; they must still be shown unchanged.
    var present: [InkItem]
    /// Items the commit removed; they must still be gone.
    var absent: [String]
    /// Removed items this part brings back under a fresh ID (old ID to new ID).
    var restores = [String: String]()

    func holds(_ shown: [String: InkItem]) -> Bool {
      present.allSatisfy { shown[$0.id] == $0 } && absent.allSatisfy { shown[$0] == nil }
    }

    func renamed(_ names: [String: String]) -> Part {
      func name(_ id: String) -> String { names[id] ?? id }
      func rename(_ item: InkItem) -> InkItem { var item = item; item.id = name(item.id); return item }
      var part = self
      part.edits = edits.map { InkEdit(replace: $0.replace.map(name), items: $0.items.map(rename), restore: $0.restore.map(name)) }
      part.present = present.map(rename)
      part.absent = absent.map(name)
      return part
    }
  }

  struct Entry {
    let commit: String
    var parts: [Part]
    let file: Bool
    var settled = false

    var edits: [InkEdit] { parts.flatMap(\.edits) }

    /// The entry with item IDs renamed: an item another step brought back under a fresh ID.
    func renamed(_ names: [String: String]) -> Entry {
      var entry = self
      entry.parts = parts.map { $0.renamed(names) }
      return entry
    }
  }

  enum Role { case edit, undo, redo }
  enum Step {
    case nothing
    /// The commit to take back is still being journalled.
    case waiting
    case dropped
    /// `skipped`: some of the commit's edits could not be taken back (their ink changed meanwhile). `groups`: how many
    /// of the edits, in order, each part brings; pass them to `record` with the commit made of these edits.
    case apply([InkEdit], skipped: Bool, groups: [Int])
  }

  private(set) var undoStack = [Entry]()
  private(set) var redoStack = [Entry]()
  /// The page acknowledges every commit (`InkUpdate.settled` and `refused`): wait for that before undoing it.
  var requiresSettlement = false
  /// An undo (`back`) or redo asked for while its commit was being journalled, and the commit it takes back.
  private(set) var deferred: (back: Bool, commit: String)?

  // Keep each File source in its stack slot until the journal accepts the step. Skip these
  // slots for subsequent taps. A refusal simply makes the original slot available again.
  private struct FileStep {
    let source: String
    let commit: String
    let restores: [String: String]
  }
  private var fileSteps = [FileStep]()
  // A new File edit hides redo immediately, but only a successful edit discards it.
  private var clearingRedo = Set<String>()

  var canUndo: Bool { top(back: true) != nil }
  var canRedo: Bool { top(back: false) != nil }

  private func nextIndex(back: Bool) -> Int? {
    guard back || clearingRedo.isEmpty else { return nil }
    return (back ? undoStack : redoStack).lastIndex { entry in
      !fileSteps.contains { $0.source == entry.commit }
    }
  }

  /// The commit the next undo (`back`) or redo would take back.
  func top(back: Bool) -> String? {
    guard let index = nextIndex(back: back) else { return nil }
    return (back ? undoStack : redoStack)[index].commit
  }

  /// Records how to take back `commit`, which turned `before` into `after`. An undo or redo commit passes the `groups`
  /// of its step (`Step.apply`); without them its edits are taken back as a whole.
  mutating func record(_ commit: InkCommit, before: [InkItem], after: [InkItem], role: Role, groups: [Int]? = nil) {
    let shown = Dictionary(after.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let originals = Dictionary(before.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var parts: [Part] = commit.edits.reversed().map { edit in
      var touched = [String](), seen = Set<String>()
      for id in edit.items.map(\.id) where seen.insert(id).inserted { touched.append(id) }
      let removed = (edit.replace.map { [$0] } ?? []) + touched
      let (edits, restores) = Self.inverse(edit, originals: originals)
      return Part(edits: edits, present: touched.compactMap { shown[$0] }, absent: removed.filter { shown[$0] == nil }, restores: restores)
    }
    if role != .edit, parts.count > 1 {
      // The edits of one part of the step restore one stroke or annotation together: take them back together. Parts
      // stay independent, as in the gesture they came from. `parts` are in reverse order, so are their groups.
      var sizes = groups ?? [parts.count]
      if sizes.reduce(0, +) != parts.count || sizes.contains(where: { $0 < 1 }) { sizes = [parts.count] }
      var merged = [Part](), start = 0
      for size in sizes.reversed() {
        let chunk = parts[start..<(start + size)]
        start += size
        merged.append(chunk.dropFirst().reduce(chunk.first!) { whole, part in
          Part(edits: whole.edits + part.edits, present: whole.present + part.present, absent: whole.absent + part.absent,
               restores: whole.restores.merging(part.restores) { first, _ in first })
        })
      }
      parts = merged
    }
    let file = (before.first ?? after.first)?.anchor != nil
    let entry = Entry(commit: commit.id, parts: parts, file: file)
    if role != .edit, requiresSettlement, file, let source = top(back: role == .undo) {
      var restores = [String: String]()
      for edit in commit.edits {
        if let old = edit.restore { restores[old] = edit.items.first?.id }
      }
      fileSteps.append(FileStep(source: source, commit: commit.id, restores: restores))
    }
    switch role {
    case .edit:
      undoStack.append(entry)
      if requiresSettlement && file && !redoStack.isEmpty {
        clearingRedo.insert(commit.id)
      } else {
        redoStack.removeAll()
      }
      // The history moved on: an undo or redo still waiting would now take back something else.
      deferred = nil
    case .undo: redoStack.append(entry)
    case .redo: undoStack.append(entry)
    }
  }

  mutating func settle(_ ids: [String]) {
    let settled = Set(ids)
    let accepted = fileSteps.filter { settled.contains($0.commit) }
    if !accepted.isEmpty {
      let consumed = Set(accepted.map(\.source))
      undoStack.removeAll { consumed.contains($0.commit) }
      redoStack.removeAll { consumed.contains($0.commit) }
      fileSteps.removeAll { settled.contains($0.commit) }
      for step in accepted { rename(step.restores) }
    }
    if !clearingRedo.isDisjoint(with: settled) {
      redoStack.removeAll()
      clearingRedo.removeAll()
    }
    for index in undoStack.indices where settled.contains(undoStack[index].commit) { undoStack[index].settled = true }
    for index in redoStack.indices where settled.contains(redoStack[index].commit) { redoStack[index].settled = true }
  }

  /// Remove speculative inverses. A refused undo or redo did not consume its source entry.
  mutating func refuse(_ ids: [String]) {
    let refused = Set(ids)
    undoStack.removeAll { refused.contains($0.commit) }
    redoStack.removeAll { refused.contains($0.commit) }
    clearingRedo.subtract(refused)
    fileSteps.removeAll { refused.contains($0.commit) }
    if let deferred, refused.contains(deferred.commit) { self.deferred = nil }
  }

  /// An undo (`back`) or redo asked for now. If its commit is still being journalled the request waits for exactly
  /// that commit (`resume`).
  mutating func request(back: Bool, items: [InkItem]) -> Step {
    let step = step(back: back, items: items)
    if case .waiting = step, let commit = top(back: back) { deferred = (back, commit) } else { deferred = nil }
    return step
  }

  /// After commits settled: the waiting request, if the entry it was asked for is still the next one (and now
  /// settled). Cancelled when another entry took its place. Nil when nothing waits.
  mutating func resume(items: [InkItem]) -> (back: Bool, step: Step)? {
    guard let request = deferred else { return nil }
    guard top(back: request.back) == request.commit else { deferred = nil; return nil }
    return (request.back, self.request(back: request.back, items: items))
  }

  /// The next undo (`back`) or redo step for the items shown now: the parts whose items are as the commit left them.
  /// An item the step brings back under a fresh ID is renamed in the other steps, so they still find it.
  mutating func step(back: Bool, items: [InkItem]) -> Step {
    guard let index = nextIndex(back: back) else { return .nothing }
    var entry = (back ? undoStack : redoStack)[index]
    if requiresSettlement && !entry.settled { return .waiting }
    // A previous undo may already show a fresh ID. Follow it for this request only until
    // settlement makes the rename permanent. A failed restore leaves older history intact.
    for step in fileSteps where !step.restores.isEmpty { entry = entry.renamed(step.restores) }
    let shown = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let valid = entry.parts.filter { $0.holds(shown) }
    if valid.isEmpty || !requiresSettlement || !entry.file {
      if back { undoStack.remove(at: index) } else { redoStack.remove(at: index) }
      guard !valid.isEmpty else { return .dropped }
      rename(valid.reduce(into: [String: String]()) { names, part in names.merge(part.restores) { first, _ in first } })
    }
    return .apply(valid.flatMap(\.edits), skipped: valid.count < entry.parts.count, groups: valid.map(\.edits.count))
  }

  private mutating func rename(_ restores: [String: String]) {
    guard !restores.isEmpty else { return }
    undoStack = undoStack.map { $0.renamed(restores) }
    redoStack = redoStack.map { $0.renamed(restores) }
  }

  /// Edits that take one edit back, and the removed item they bring back under a fresh ID. An item changed in place (a
  /// File annotation moved or partly erased) is restored under its ID; a removed item comes back under a new ID, since
  /// a deleted item ID is never reused.
  static func inverse(_ edit: InkEdit, originals: [String: InkItem]) -> (edits: [InkEdit], restores: [String: String]) {
    guard let replaced = edit.replace, var original = originals[replaced] else {
      return (edit.items.map { InkEdit(replace: $0.id, items: []) }, [:])
    }
    var restores = [String: String]()
    if !edit.items.contains(where: { $0.id == replaced }) {
      original.id = InkItem.newID()
      restores[replaced] = original.id
    }
    if let kept = edit.items.first(where: { $0.id == replaced }) ?? edit.items.first {
      return ([InkEdit(replace: kept.id, items: [original])] + edit.items.filter { $0.id != kept.id }.map { InkEdit(replace: $0.id, items: []) }, restores)
    }
    return ([InkEdit(items: [original], restore: original.anchor == nil ? nil : replaced)], restores)
  }

  /// Edits that take `edits` back, newest first.
  static func inverse(_ edits: [InkEdit], before: [InkItem]) -> [InkEdit] {
    let originals = Dictionary(before.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return edits.reversed().flatMap { inverse($0, originals: originals).edits }
  }
}
