import Foundation

/// What a native ink view needs from its UIKit side (StudyInkView in InkViews.swift).
@MainActor protocol InkViewHost: AnyObject {
  /// One of the view's canvases is drawing: updates, undo and redo wait until it is quiet.
  var inkBusy: Bool { get }
  /// The view is off screen: its own events no longer reach JavaScript once React unmounted it.
  var inkOffScreen: Bool { get }
  /// The view's clock (`InkCanvas.clockMs`).
  var inkClockMs: Double { get }
  /// The message shown when an undo or redo could not take everything back.
  var inkUndoDropped: String { get }
  /// Sends a commit to JavaScript: through the module's channel when `detached` and the view has one, otherwise as
  /// the view's own event.
  func inkSend(_ json: String, detached: Bool)
  /// Sends a commit again through the module's channel, if the view has one (src/ink/channel.ts deduplicates).
  func inkResend(_ json: String)
  /// The view's items changed: show them.
  func inkRefresh()
  func inkUndoChanged()
  func inkReport(_ error: Error)
}

/// A native ink view's items, the updates from JavaScript it has not applied yet, its commits and its undo history:
/// StudyInkView's bookkeeping without UIKit, so test/ink/InkViewModelTests.swift can run it on the Mac.
@MainActor final class InkViewModel {
  weak var host: InkViewHost?
  /// What the view shows and its commits JavaScript has not confirmed seeing (InkModel.swift).
  private(set) var state = InkViewState()
  var items: [InkItem] { state.items }
  private(set) var pending = [InkUpdate]()
  private(set) var history = InkHistory()
  var readOnly = false
  /// The view is leaving the screen: its commits go through the module (`InkViewHost.inkSend`).
  private(set) var detaching = false
  /// Runs work after the current call returns (the main queue in the app).
  var later: (@escaping @MainActor () -> Void) -> Void = { work in DispatchQueue.main.async { MainActor.assumeIsolated { work() } } }

  var requiresSettlement: Bool {
    get { history.requiresSettlement }
    set { history.requiresSettlement = newValue }
  }

  private var busy: Bool { host?.inkBusy ?? false }

  func setUpdate(_ json: String) {
    do {
      var settled = [String](), refused = [String]()
      for update in try InkUpdate.decodeList(json) where state.accept(update) {
        settled += update.settled ?? []
        refused += update.refused ?? []
        pending.append(update)
      }
      if !refused.isEmpty { history.refuse(refused) }
      if !settled.isEmpty { history.settle(settled) }
      applyPending()
      if !settled.isEmpty || !refused.isEmpty {
        host?.inkUndoChanged()
        // An undo asked for while its commit was being journalled: only for that commit (InkHistory.resume).
        if history.deferred != nil { later { [weak self] in self?.resumeStep() } }
      }
    } catch { host?.inkReport(error) }
  }

  func applyPending() {
    guard !busy else { return }
    let updates = pending
    pending = []
    var changed = false
    for update in updates {
      do {
        let next = try state.applying(update)
        if next.items != state.items {
          for item in next.items {
            if let anchor = item.anchor { try anchor.validate() }
            else if let payload = item.payload {
              try payload.validate()
              _ = try InkCodec.decodeBase64(payload.data)
            } else { throw InkFailure("Missing study ink item") }
          }
          changed = true
        }
        state.set(items: next.items, unconfirmed: next.unconfirmed)
      } catch { host?.inkReport(error) }
    }
    if changed { host?.inkRefresh() }
  }

  /// A canvas became quiet: apply the updates that waited for it, then an undo or redo that waited for its commit
  /// while the canvas was busy (its acknowledgement may have arrived during a touch that made no commit).
  func idle() {
    applyPending()
    if history.deferred != nil { later { [weak self] in self?.resumeStep() } }
  }

  /// A canvas finished a gesture. Only a waiting update that changes these very items makes the gesture stale.
  /// Anything else (a stroke from another device) is applied afterwards with this commit rebased on top.
  /// File annotations are left to the page: each replacement carries the annotation it changed (`withFileBases`), and
  /// the journal keeps an erase made on a stale annotation together with the change it missed, or refuses it.
  func edit(_ commit: InkCommit) throws {
    let shown = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let replaced = commit.edits.compactMap(\.replace).filter { shown[$0]?.anchor == nil }
    if state.conflicts(Set(replaced), pending: pending) {
      throw InkFailure("Ink changed while erasing. Retry on the latest drawing.")
    }
    try emit(commit, role: .edit)
  }

  /// Applies a commit to the view's items, reports it to JavaScript and records how to take it back.
  func emit(_ commit: InkCommit, role: InkHistory.Role, groups: [Int]? = nil) throws {
    let before = items
    let commit = try commit.withFileBases(before)
    let next = try applyInkEdits(commit.edits, to: before)
    let json = String(decoding: try JSONEncoder().encode(commit), as: UTF8.self)
    state.committed(commit, items: next)
    host?.inkSend(json, detached: detaching || (host?.inkOffScreen ?? false))
    history.record(commit, before: before, after: next, role: role, groups: groups)
    host?.inkUndoChanged()
  }

  /// The view is leaving the screen. React may unmount it before JavaScript handles the events it already sent, and
  /// an unmounted view's events are dropped: every commit JavaScript has not confirmed seeing is sent again through
  /// the module (src/ink/channel.ts keeps each commit once). Then `flush` commits what the canvases still hold.
  func detach(flush: () -> Void) {
    for commit in state.unconfirmed {
      guard let data = try? JSONEncoder().encode(commit) else { continue }
      host?.inkResend(String(decoding: data, as: UTF8.self))
    }
    detaching = true
    flush()
    detaching = false
  }

  var canUndo: Bool { history.canUndo && !readOnly }
  var canRedo: Bool { history.canRedo && !readOnly }

  func undo() { step(back: true) }
  func redo() { step(back: false) }

  private func step(back: Bool) {
    guard !busy, !readOnly else { return }
    applyPending()
    perform(history.request(back: back, items: items), back: back)
  }

  func resumeStep() {
    guard !busy, !readOnly else { return }
    applyPending()
    guard let (back, step) = history.resume(items: items) else { host?.inkUndoChanged(); return }
    perform(step, back: back)
  }

  private func perform(_ step: InkHistory.Step, back: Bool) {
    switch step {
    case .nothing, .waiting:
      // Waiting: the commit is still being journalled (milliseconds); it is taken back as soon as it is.
      return
    case .dropped:
      host?.inkUndoChanged()
      host?.inkReport(InkFailure(host?.inkUndoDropped ?? "undoDropped"))
    case .apply(let edits, let skipped, let groups):
      do {
        try emit(InkCommit(endedAtMs: host?.inkClockMs ?? 0, kind: .undo, edits: edits), role: back ? .undo : .redo, groups: groups)
        host?.inkRefresh()
      } catch { host?.inkReport(error) }
      if skipped { host?.inkReport(InkFailure(host?.inkUndoDropped ?? "undoDropped")) }
    }
  }
}
