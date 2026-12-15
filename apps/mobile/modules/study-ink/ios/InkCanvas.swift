import PencilKit
import UIKit

/// One PencilKit canvas over a Notebook sheet, a Whiteboard or a PDF page.
///
/// What a drawing change was is read from the drawing itself, not from the order of PencilKit's callbacks:
/// - New ink is only strokes that were not in the drawing before (nor in the projection). Each is committed as soon as it
///   appears, with the tool of the latest pen or highlighter gesture and the current camera, as on `main`.
/// - A change that removes or keeps strokes is an erase. It is resolved against the projection the drawing shows once an
///   eraser gesture has ended (not been cancelled) and the canvas is quiet, as on `main`.
/// - Anything else (strokes vanished while inking, a cancelled erase) commits nothing: the committed ink shows again.
///
/// The drawing is replaced (committed ink, a remote change, another camera, the eraser's native projection) only when
/// the canvas is quiet: no gesture open, no touch down and no stroke still on its way. Replacing it while PencilKit was
/// still adding a stroke dropped that stroke and let PencilKit join the live stroke to stale geometry.
@MainActor final class InkCanvas: PKCanvasView {
  var onEdit: ((InkCommit) throws -> Void)?
  var onError: ((Error) -> Void)?
  /// The canvas became quiet: pending remote changes can be applied.
  var onIdle: (() -> Void)?
  /// A projection asked for while the canvas was busy waited: project the view's items again.
  var onReproject: (() -> Void)?
  /// Committed ink changed and the drawing was replaced: redraw the portable ink.
  var onVisualChange: (() -> Void)?
  var onLayout: (() -> Void)?
  var onPortableVisibility: ((Bool) -> Void)?
  var onFirstResponder: (() -> Void)?
  var rendersPortableInk = false
  private var showsNativeProjection = true
  /// Whether the view lets the canvas draw (not navigating, not read-only). It draws only once it has a projection.
  var drawingAllowed = true {
    didSet { updateDrawingEnabled() }
  }
  /// The selected tool. It reaches PencilKit between gestures; the eraser once the drawing shows the strokes it erases.
  var currentTool = InkToolState() {
    didSet { applyTool(); settleIfQuiet(); updateDrawingPolicy() }
  }
  /// Screen points per content unit. The view sets it whenever its camera or PDF zoom changes.
  var toolScale: Double = 1 {
    didSet { if oldValue != toolScale { applyTool() } }
  }
  var dark = false {
    didSet { if oldValue != dark { applyTool() } }
  }
  /// The tool as drawn now: the selected tool at the current zoom and appearance.
  var effectiveTool: InkToolState {
    var tool = currentTool
    tool.scale = toolScale
    tool.dark = dark
    return tool
  }
  /// From the first touch until every stroke is captured, an eraser change resolved and the drawing replaced.
  var busy: Bool { gesture != nil || touching || harvestScheduled || !strokesDue.isEmpty || eraseDue != nil }

  /// The tool PencilKit draws with.
  private var appliedTool = InkToolState()
  /// The tool of the open gesture, from its begin until it ends or is cancelled.
  private var gesture: InkToolState?
  /// The tool of the last gesture that ended, until its outcome is known: a cancel that follows its end undoes it.
  private var lastEnded: InkToolState?
  private var changedDuringGesture = false
  /// The canvas cancelled the gesture as it began (`beginUsingTool`).
  private var refusing = false
  /// New ink is captured with the tool of the latest pen or highlighter gesture.
  private var inkTool = InkToolState()
  /// The eraser of the latest eraser gesture: vector or bitmap.
  private var eraserMode = InkToolState.Mode.eraser
  /// An eraser gesture ended (and was not cancelled): its change is resolved once quiet.
  private var eraseEnded = false
  /// When each ended pen gesture whose stroke has not been seen yet is given up, in the order they ended: a stroke may still be on
  /// its way. Only how long the canvas waits depends on it, never what is committed. Each gesture is given up 600 ms
  /// after it ended, whatever later strokes do: a gesture that never brings a stroke must not keep the canvas busy.
  private var strokesDue: [ContinuousClock.Instant] = []
  /// New strokes seen while their gesture was still open: that gesture's end then waits for nothing.
  private var strokesEarly = 0
  /// An eraser gesture ended before PencilKit published its change: given up at this instant.
  private var eraseDue: ContinuousClock.Instant?
  private var dueTimer: Task<Void, Never>?
  private var harvestScheduled = false
  /// A projection asked for while busy: the view projects again once quiet.
  private var reprojectPending = false
  /// The drawing no longer shows exactly the committed ink: replace it once quiet.
  private var stale = false
  private var touching: Bool {
    let state = drawingGestureRecognizer.state
    return state == .began || state == .changed || drawingGestureRecognizer.numberOfTouches > 0
  }
  private var items = [InkItem]()
  /// The strokes each item is drawn with in the drawing: projected, or as drawn for ink captured since the last
  /// replacement.
  private var projection = [[PKStroke]]()
  /// The camera: what the drawing was projected in, and what new strokes are captured in.
  private var projectedSpace: InkSpace?
  /// The strokes the drawing holds as far as the canvas knows: what it put there, then each new stroke it captured.
  private var baseline = [PKStroke]()
  /// Strokes that are not new ink: the baseline's, and the projection's while the drawing does not show it.
  private var known = Set<StrokeKey>()
  /// Every stroke captured as new ink: one PencilKit publishes again is never captured twice.
  private var captured = Set<StrokeKey>()
  private var replacing = false
  /// While `project` commits what the drawing still held: the edits committed.
  private var resolvedEdits: [InkEdit]?
  // PencilKit forwards some private canvas selectors to its delegate. Using the
  // canvas itself as delegate would recurse before a real drawing even starts.
  private lazy var canvasObserver = InkCanvasObserver(canvas: self)
  private var inputObserver: NSObjectProtocol?
  let inkUndo = InkUndoManager()
  override var undoManager: UndoManager? { inkUndo }
  override var canBecomeFirstResponder: Bool { true }

  override init(frame: CGRect) {
    super.init(frame: frame)
    delegate = canvasObserver
    isScrollEnabled = false
    isOpaque = false
    backgroundColor = .clear
    // PencilKit would otherwise invert ink in dark mode. Colours are resolved by us, the same as the portable outline.
    overrideUserInterfaceStyle = .light
    appliedTool = effectiveTool
    inkTool = appliedTool
    tool = appliedTool.pencilTool
    drawingGestureRecognizer.addTarget(self, action: #selector(inputChanged))
    updateDrawingPolicy()
    updateDrawingEnabled()
    inputObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.updateDrawingPolicy() }
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  deinit {
    if let inputObserver { NotificationCenter.default.removeObserver(inputObserver) }
    dueTimer?.cancel()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout?()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateDrawingPolicy()
  }

  @discardableResult
  override func becomeFirstResponder() -> Bool {
    let became = super.becomeFirstResponder()
    if became { onFirstResponder?() }
    return became
  }

  /// A finger draws when the picker's accessory says so; otherwise the system's "Only Draw with Apple Pencil" decides.
  var fingerDraws: Bool { currentTool.fingerDrawing ?? !UIPencilInteraction.prefersPencilOnlyDrawing }

  private func updateDrawingPolicy() {
    let policy: PKCanvasViewDrawingPolicy = fingerDraws ? .anyInput : .pencilOnly
    if drawingPolicy != policy { drawingPolicy = policy }
  }

  /// A stroke drawn before the first projection would have no camera to be stored in: draw only once there is one.
  private func updateDrawingEnabled() {
    let enabled = drawingAllowed && projectedSpace != nil
    if isDrawingEnabled != enabled { isDrawingEnabled = enabled }
  }

  // MARK: Projection

  /// Shows `items` in `space`. New strokes are captured in this camera from now on, as on `main`; the drawing follows
  /// when quiet. Asked for while busy, the view projects again then (`onReproject`).
  func project(_ items: [InkItem], space: InkSpace) throws {
    guard !busy else {
      projectedSpace = space
      reprojectPending = true
      updateDrawingEnabled()
      return
    }
    // Commit what the drawing still holds first; the view passed its items before that commit: show them with it.
    resolvedEdits = []
    harvest(resolve: true)
    let resolved = resolvedEdits ?? []
    resolvedEdits = nil
    let items = resolved.isEmpty ? items : rebaseInkEdits(resolved, onto: items)
    let cache = try items.map { try space.project($0) }
    self.items = items
    projection = cache
    projectedSpace = space
    reprojectPending = false
    stale = true
    updateDrawingEnabled()
    settleIfQuiet()
  }

  private func resetDrawing() {
    if let space = projectedSpace {
      do { projection = try items.map { try space.project($0) } } catch { onError?(error) }
    }
    let strokes = showsNativeProjection ? projection.flatMap { $0 } : []
    replacing = true
    drawing = PKDrawing(strokes: strokes)
    inkUndo.discardNative()
    replacing = false
    baseline = strokes
    known = Set((showsNativeProjection ? strokes : projection.flatMap { $0 }).map(StrokeKey.init))
  }

  /// Gives PencilKit the selected tool between gestures. The eraser works on the strokes the drawing shows, so it waits
  /// until the drawing shows the native projection (`settleIfQuiet`).
  private func applyTool() {
    guard !replacing, gesture == nil, !touching else { return }
    let next = effectiveTool
    guard next.isInking || showsNativeProjection else { return }
    if next != appliedTool {
      appliedTool = next
      tool = next.pencilTool
    }
  }

  // MARK: PencilKit callbacks

  fileprivate func beginUsingTool() {
    // Never touch the drawing here: an earlier stroke may still be on its way into it.
    lastEnded = nil
    if appliedTool.isInking && !currentTool.isInking {
      // The eraser is selected but waits for the drawing to show the strokes it erases, which waits for a stroke still
      // on its way. Cancel the gesture as it begins rather than draw with the pen.
      refusing = true
      drawingGestureRecognizer.isEnabled = false
      drawingGestureRecognizer.isEnabled = true
      return
    }
    refusing = false
    gesture = appliedTool
    changedDuringGesture = false
    if appliedTool.isInking { inkTool = appliedTool } else { eraserMode = appliedTool.mode }
    if !isFirstResponder { becomeFirstResponder() }
  }

  fileprivate func drawingDidChange() {
    guard !replacing else { return }
    changedDuringGesture = true
    eraseDue = nil
    scheduleHarvest()
  }

  fileprivate func endUsingTool() {
    guard let ended = gesture else { return }
    gesture = nil
    lastEnded = ended
    let giveUp = ContinuousClock.now + Self.dueWait
    if ended.isInking {
      // PencilKit can publish the stroke before or after this callback.
      if strokesEarly > 0 { strokesEarly -= 1 } else { strokesDue.append(giveUp) }
    } else {
      eraseEnded = true
      if !changedDuringGesture { eraseDue = giveUp }
    }
    scheduleDueTimer()
    scheduleHarvest()
  }

  @objc private func inputChanged(_ recognizer: UIGestureRecognizer) {
    switch recognizer.state {
    case .cancelled, .failed:
      // As on `main`, a cancelled gesture commits nothing of its own: PencilKit drops a cancelled stroke, and an
      // eraser's change is not kept (the committed ink shows again). Strokes of earlier gestures still on their way are
      // kept. PencilKit does not always report the end of a cancelled gesture, and may report it before the cancel.
      if refusing {
        refusing = false
      } else if let cancelled = gesture ?? lastEnded {
        if cancelled.isInking {
          // The cancelled gesture brings no stroke: stop waiting for it.
          if gesture == nil { _ = strokesDue.popLast() }
          strokesEarly = 0
        } else {
          eraseEnded = false
          eraseDue = nil
          stale = true
        }
        gesture = nil
      }
      lastEnded = nil
      scheduleHarvest()
    case .ended:
      scheduleHarvest()
    default: break
    }
  }

  private static let dueWait = Duration.milliseconds(600)

  /// Wakes at the earliest instant a due stroke or erase is given up, and gives up everything due by then.
  private func scheduleDueTimer() {
    dueTimer?.cancel()
    dueTimer = nil
    guard let next = ([eraseDue].compactMap { $0 } + strokesDue.prefix(1)).min() else { return }
    dueTimer = Task { [weak self] in
      try? await Task.sleep(until: next, clock: .continuous)
      guard !Task.isCancelled, let self else { return }
      self.dueTimer = nil
      let now = ContinuousClock.now
      self.strokesDue.removeAll { $0 <= now }
      if let erase = self.eraseDue, erase <= now { self.eraseDue = nil }
      if self.strokesDue.isEmpty && self.eraseDue == nil { self.lastEnded = nil }
      self.scheduleDueTimer()
      self.settleIfQuiet()
    }
  }

  private func scheduleHarvest() {
    guard !harvestScheduled else { return }
    harvestScheduled = true
    // Replacing a PKDrawing is a view update. Run after PencilKit's delegate stack has returned.
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.harvestScheduled = false
      self.harvest(resolve: false)
      self.applyTool()
      self.settleIfQuiet()
    }
  }

  nonisolated static func clockMs() -> Double { CACurrentMediaTime() * 1000 }

  // MARK: Reading the drawing

  /// Commits what the drawing gained: new strokes at once, as new ink. With `resolve` (quiet, or leaving the screen),
  /// also the change of an eraser gesture that ended. Any other change commits nothing; the drawing is replaced when
  /// quiet. Without a projection nothing can be captured yet (the canvas does not draw then).
  private func harvest(resolve: Bool) {
    guard !replacing, let space = projectedSpace else { return }
    let strokes = drawing.strokes
    var fresh = [PKStroke](), kept = [PKStroke]()
    for stroke in strokes {
      let key = StrokeKey(stroke)
      if known.contains(key) || captured.contains(key) { kept.append(stroke) } else { fresh.append(stroke) }
    }
    let unchanged = Self.same(kept, baseline)
    if resolve, eraseEnded, gesture == nil, !touching, showsNativeProjection {
      // The eraser's change, against the projection the drawing shows (new ink is not part of it). If the drawing does
      // not show it (an earlier commit failed), nothing is committed and the committed ink shows again.
      eraseEnded = false
      lastEnded = nil
      if !unchanged, !Self.same(baseline, projection.flatMap { $0 }) {
        stale = true
      } else if !unchanged {
        let partial = eraserMode == .pixelEraser
        commit(kind: .erase, endedAt: Self.clockMs()) {
          try space.erase(items, projection: projection, result: kept, partial: partial)
        }
        // Also when nothing was committed: a stroke the bitmap eraser must keep whole shows again.
        stale = true
      }
    } else if !unchanged {
      // Strokes vanished or changed while no eraser gesture ended (a cancelled erase, a late result): show the
      // committed ink again, as on `main`.
      stale = true
    }
    guard !fresh.isEmpty else { return }
    // A stroke settles the latest gesture still waiting: an older gesture that never brings a stroke (an empty touch)
    // is given up on its own deadline instead of handing it on to every later stroke.
    for _ in fresh {
      if !strokesDue.isEmpty {
        strokesDue.removeLast()
      } else if gesture != nil {
        strokesEarly += 1
      }
    }
    scheduleDueTimer()
    for stroke in fresh {
      baseline.append(stroke)
      known.insert(StrokeKey(stroke))
      captured.insert(StrokeKey(stroke))
      let tool = inkTool
      commit(kind: .stroke, endedAt: Self.clockMs(), native: stroke) {
        let captured = try space.capture(stroke, tool: tool)
        return captured.isEmpty ? [] : [InkEdit(items: captured)]
      }
    }
  }

  /// Commits `edits` and applies them to the items. Ink captured from the drawing (`native`) is drawn by that stroke
  /// until the drawing is replaced; anything else is projected again.
  private func commit(kind: InkCommit.Kind, endedAt: Double, scripted: Bool = false, native: PKStroke? = nil,
                      edits make: () throws -> [InkEdit]) {
    do {
      let edits = try make()
      guard !edits.isEmpty else { stale = true; return }
      try onEdit?(InkCommit(endedAtMs: endedAt, kind: kind, edits: edits, scripted: scripted))
      resolvedEdits?.append(contentsOf: edits)
      items = try applyInkEdits(edits, to: items)
      if let native, edits.allSatisfy({ $0.replace == nil }) {
        let added = edits.flatMap(\.items).count
        projection += [[native]] + Array(repeating: [], count: max(0, added - 1))
      } else if let space = projectedSpace {
        projection = try items.map { try space.project($0) }
      }
      stale = true
    } catch {
      stale = true
      onError?(error)
    }
  }

  /// When nothing is in flight: resolve an ended eraser gesture, replace the drawing if it does not show exactly the
  /// committed ink, give PencilKit the selected tool, then let the view apply remote changes.
  private func settleIfQuiet() {
    guard !replacing, !busy else { return }
    harvest(resolve: true)
    if reprojectPending {
      // The view projects its items (with the commits since) in the camera it has now (`project`).
      reprojectPending = false
      onReproject?()
    }
    let showNative = !rendersPortableInk || !currentTool.isInking
    if showNative != showsNativeProjection {
      showsNativeProjection = showNative
      stale = true
      onPortableVisibility?(!showNative)
    }
    let visual = stale
    if stale {
      stale = false
      resetDrawing()
    }
    applyTool()
    if visual { onVisualChange?() }
    onIdle?()
  }

  /// Commits what the user already finished without waiting: new strokes, and an ended eraser gesture's change. Called
  /// before the canvas leaves the screen, so the change is journalled even if the canvas is destroyed.
  func flushPendingEdits() {
    harvest(resolve: true)
  }

  // MARK: Scripted strokes (simulator checks)

  func submitScripted(_ stroke: PKStroke, tool: InkToolState) throws {
    guard !busy, let space = projectedSpace else { throw InkFailure("Ink canvas is not ready") }
    var scaled = tool
    scaled.scale = toolScale
    commit(kind: .stroke, endedAt: Self.clockMs(), scripted: true) {
      let captured = try space.capture(stroke, tool: scaled)
      return captured.isEmpty ? [] : [InkEdit(items: captured)]
    }
    settleIfQuiet()
  }

  // MARK: Stroke identity

  /// A stroke's identity in a drawing: PencilKit keeps seed, creation date and points when it masks or keeps a stroke.
  private struct StrokeKey: Hashable {
    let seed: UInt32
    let created: Date
    let count: Int

    init(_ stroke: PKStroke) {
      seed = stroke.randomSeed
      created = stroke.path.creationDate
      count = stroke.path.count
    }
  }

  /// Whether two lists hold the same strokes, unmasked and masked alike, in order.
  private static func same(_ a: [PKStroke], _ b: [PKStroke]) -> Bool {
    a.count == b.count && zip(a, b).allSatisfy { x, y in
      StrokeKey(x) == StrokeKey(y) && x.transform == y.transform && x.mask?.cgPath == y.mask?.cgPath
        && x.maskedPathRanges == y.maskedPathRanges
    }
  }
}

@MainActor private final class InkCanvasObserver: NSObject, PKCanvasViewDelegate {
  weak var canvas: InkCanvas?

  init(canvas: InkCanvas) { self.canvas = canvas }

  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) { canvas?.beginUsingTool() }
  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) { canvas?.drawingDidChange() }
  func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) { canvas?.endUsingTool() }
}
