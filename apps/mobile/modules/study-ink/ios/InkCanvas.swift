import PencilKit
import UIKit

/// One PencilKit canvas over a Notebook sheet, a Whiteboard or a PDF page.
///
/// What a drawing change was is read from the drawing itself, not from the order of PencilKit's callbacks:
/// - New ink is only strokes that were not in the drawing before (nor in the projection). Each is committed as soon as it
///   appears, with the tool and camera of the gesture that drew it (`InkGesture`), however late PencilKit publishes it:
///   after the next gesture began, after a tool, colour or width change, or after the canvas was laid out again.
/// - A change that removes or keeps strokes is an erase. It is resolved against the projection the drawing shows once an
///   eraser gesture has ended (not been cancelled) and the canvas is quiet, as on `main`.
/// - Anything else (strokes vanished while inking, a cancelled erase) commits nothing: the committed ink shows again.
///
/// PencilKit draws the committed ink too, so a stroke looks the same while it is drawn and after it is committed: a
/// captured stroke stays in the drawing as PencilKit drew it. The drawing is replaced (a remote change, undo, another
/// camera, the pieces of a bitmap erase) only when it does not already show the committed ink, and only when the canvas
/// is quiet: no gesture open, no touch down and no stroke still on its way. Replacing it while PencilKit was still
/// adding a stroke dropped that stroke and let PencilKit join the live stroke to stale geometry. An item that did not
/// change keeps the strokes it is drawn with, moved by a transform when only the camera changed.
@MainActor final class InkCanvas: PKCanvasView {
  /// The most pixels a canvas spans, and the most along a side. On a larger canvas PencilKit draws a stroke only while
  /// the Pencil is down: it vanished once committed, now and then or every time (iPadOS 26 simulator, strokes kept of
  /// those drawn: 6 million pixels, such as a Whiteboard's 2034 × 2950, 55 of 56; 8 million 13 of 14; 12 million 8 of
  /// 14; 3670 × 4770 and the 3 × 3 screens a Whiteboard once spanned none). A canvas therefore spans what is on screen
  /// and a margin, not a whole zoomed page, sheet or board.
  nonisolated static let pixelBudget: CGFloat = 6_000_000
  nonisolated static let pixelSide: CGFloat = 4_000

  /// Where and how finely to lay a canvas out.
  struct Region: Equatable {
    /// What the canvas spans, in the coordinates `region` was given.
    let frame: CGRect
    /// Canvas points per point of `frame`: 1 unless what is visible alone is past the pixel budget, when the canvas is
    /// laid out that much smaller and scaled up to `frame`, so all of what is visible has its ink, a little softer.
    let scale: CGFloat
  }

  /// Where to lay a canvas out: what is visible of `content` (all of it if `content` is nil), grown evenly up to the
  /// pixel budget at `pixelsPerPoint` and kept inside `content`, moved rather than cut where it fits. All of `content`
  /// if that is within the budget; never less than what is visible of it. What is visible alone past the budget (a
  /// window on a large external display) is spanned at a scale that keeps the canvas within it. Nil while nothing of
  /// `content` is visible: a canvas waits until it is, rather than spanning a whole zoomed page past the budget.
  nonisolated static func region(around visible: CGRect, within content: CGRect?, pixelsPerPoint: CGFloat) -> Region? {
    func finite(_ r: CGRect) -> Bool { !r.isNull && [r.minX, r.minY, r.width, r.height].allSatisfy(\.isFinite) }
    guard finite(visible), pixelsPerPoint.isFinite else { return nil }
    let seen = content.map { visible.intersection($0) } ?? visible
    guard finite(seen), seen.width > 0, seen.height > 0 else { return nil }
    let pixels = max(1, pixelsPerPoint)
    let budget = pixelBudget / (pixels * pixels), side = pixelSide / pixels
    if let content, content.width * content.height <= budget, content.width <= side, content.height <= side {
      return Region(frame: content, scale: 1)
    }
    // Past the budget on its own: the visible part, at the scale that brings it within.
    let fit = min(1, (budget / (seen.width * seen.height)).squareRoot(), side / max(seen.width, seen.height))
    if fit < 1 { return Region(frame: seen, scale: fit) }
    let grow = max(1, (budget / (seen.width * seen.height)).squareRoot())
    var width = max(seen.width, min(side, seen.width * grow)), height = max(seen.height, min(side, seen.height * grow))
    if let content {
      // What does not fit across the content goes along it.
      if width > content.width { width = content.width; height = min(content.height, max(seen.height, min(side, budget / width))) }
      if height > content.height { height = content.height; width = min(content.width, max(seen.width, min(side, budget / height))) }
    }
    var region = CGRect(x: seen.midX - width / 2, y: seen.midY - height / 2, width: width, height: height)
    guard let content else { return Region(frame: region, scale: 1) }
    region.origin.x = min(max(region.minX, content.minX), content.maxX - region.width)
    region.origin.y = min(max(region.minY, content.minY), content.maxY - region.height)
    return Region(frame: region.intersection(content), scale: 1)
  }

  var onEdit: ((InkCommit) throws -> Void)?
  var onError: ((Error) -> Void)?
  /// The canvas became quiet: pending remote changes can be applied.
  var onIdle: (() -> Void)?
  /// A projection asked for while the canvas was busy waited: project the view's items again.
  var onReproject: (() -> Void)?
  /// The drawing is about to be replaced: the view can cover the canvas with what it shows now.
  var onWillReplaceDrawing: (() -> Void)?
  /// PencilKit finished drawing what is visible: a cover can go.
  var onDrawn: (() -> Void)?
  /// A touch began on the canvas: a cover must go.
  var onTouchBegan: (() -> Void)?
  var onLayout: (() -> Void)?
  var onFirstResponder: (() -> Void)?
  /// Whether the view lets the canvas draw (not navigating, not read-only). It draws only once it has a projection.
  var drawingAllowed = true {
    didSet { updateDrawingEnabled() }
  }
  /// The selected tool. It reaches PencilKit between gestures; the eraser once the drawing shows the strokes it erases.
  var currentTool = InkToolState() {
    didSet { applyTool(); keepGestureBands(); settleIfQuiet(); updateDrawingPolicy() }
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
  var busy: Bool { gesture != nil || touching || harvestScheduled || inkGestures.contains { $0.due != nil } || eraseDue != nil }

  /// The tool PencilKit draws with.
  private var appliedTool = InkToolState()
  /// The tool of the open gesture, from its begin until it ends or is cancelled.
  private var gesture: InkToolState?
  /// The tool of the last gesture that ended, until its outcome is known: a cancel that follows its end undoes it.
  private var lastEnded: InkToolState?
  private var changedDuringGesture = false
  /// The canvas cancelled the gesture as it began (`beginUsingTool`).
  private var refusing = false
  /// Pen and highlighter gestures whose stroke has not reached the drawing, in the order they began. Each waits for its
  /// stroke until 600 ms after it ended (`InkGesture.due`), whatever later strokes do: a gesture that never brings a stroke
  /// must not keep the canvas busy. One given up stays (the latest `keptGivenUp`), so a stroke that still comes is
  /// captured with its own tool and camera.
  private var inkGestures = [InkGesture]()
  /// The open pen or highlighter gesture, and the last one that ended until its outcome is known (as `lastEnded`).
  private var openInk: InkGesture?
  private var endedInk: InkGesture?
  /// The latest pen or highlighter gesture: a stroke no waiting gesture can have drawn is captured with its tool and camera.
  private var latestInk: InkGesture?
  private static let keptGivenUp = 16
  /// The eraser of the latest eraser gesture: vector or bitmap. The selected tool reaches PencilKit only while no eraser
  /// change waits (`applyTool`), so every eraser gesture of one change has this mode.
  private var eraserMode = InkToolState.Mode.eraser
  /// An eraser gesture ended (and was not cancelled): its change is resolved once quiet.
  private var eraseEnded = false
  /// An eraser gesture ended before PencilKit published its change: given up at this instant.
  private var eraseDue: ContinuousClock.Instant?
  private var dueTimer: Task<Void, Never>?
  /// The layout pass that follows a committed stroke (`layOutTilesSoon`).
  private var tileLayout: Task<Void, Never>?
  private var harvestScheduled = false
  /// A projection asked for while busy: the view projects again once quiet.
  private var reprojectPending = false
  /// The drawing may no longer show exactly the committed ink: check, and replace it if it does not, once quiet.
  private var stale = false
  /// The projection holds strokes the drawing does not show yet (projected again, or moved to another camera), or the
  /// canvas changed size since the drawing was given.
  private var unshown = false
  /// The size the canvas had when its drawing was last given (`resetDrawing`).
  private var drawnSize = CGSize.zero
  /// Whether the canvas changed size since then, by more than the rounding of a layout that only moved it.
  private var resized: Bool { abs(bounds.width - drawnSize.width) > 0.5 || abs(bounds.height - drawnSize.height) > 0.5 }
  private var touching: Bool {
    let state = drawingGestureRecognizer.state
    return state == .began || state == .changed || drawingGestureRecognizer.numberOfTouches > 0
  }
  private var items = [InkItem]()
  /// The strokes each item is drawn with in the drawing: projected, or as PencilKit drew a captured stroke.
  private var projection = [[PKStroke]]()
  /// The camera each item's strokes are in: a stroke captured while a new camera waited for a quiet canvas is in the new
  /// one, the others still in the old one.
  private var projectionSpaces = [InkSpace]()
  /// The camera: what the drawing was projected in, and what a gesture beginning now draws in (its stroke is captured in
  /// it, `InkGesture`).
  private var projectedSpace: InkSpace?
  /// The strokes the drawing holds as far as the canvas knows: what it put there, then each new stroke it captured.
  private var baseline = [PKStroke]()
  /// Strokes that are not new ink: the baseline's, and the projection's while the drawing does not show it.
  private var known = Set<StrokeKey>()
  /// Every stroke captured as new ink: one PencilKit publishes again is never captured twice.
  private var captured = Set<StrokeKey>()
  private var replacing = false
  /// The live bands of File highlighter strokes, each with its gesture until its stroke is saved, then until PencilKit has
  /// drawn the committed stroke (`InkLiveBands`).
  private lazy var liveBands = InkLiveBands(in: self)
  /// While `project` commits what the drawing still held: the edits committed.
  private var resolvedEdits: [InkEdit]?
  // PencilKit forwards some private canvas selectors to its delegate. Using the
  // canvas itself as delegate would recurse before a real drawing even starts.
  private lazy var canvasObserver = InkCanvasObserver(canvas: self)
  private var inputObserver: NSObjectProtocol?
  private var backgroundObserver: NSObjectProtocol?
  let inkUndo = InkUndoManager()
  override var undoManager: UndoManager? { inkUndo }
  override var canBecomeFirstResponder: Bool { true }

  override init(frame: CGRect) {
    super.init(frame: frame)
    delegate = canvasObserver
    isScrollEnabled = false
    isOpaque = false
    backgroundColor = .clear
    // PencilKit would otherwise invert ink in dark mode. Colours are resolved by us, as the web resolves them.
    overrideUserInterfaceStyle = .light
    appliedTool = effectiveTool
    tool = appliedTool.pencilTool
    drawingGestureRecognizer.addTarget(self, action: #selector(inputChanged))
    // Its touch trail must see a touch land, before PencilKit's gesture for it begins.
    _ = liveBands
    updateDrawingPolicy()
    updateDrawingEnabled()
    inputObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.updateDrawingPolicy() }
    }
    // In the background PencilKit draws nothing: a band waiting for its stroke to be drawn would wait in vain.
    backgroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.dropBands(settle: true) }
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  deinit {
    if let inputObserver { NotificationCenter.default.removeObserver(inputObserver) }
    if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
    dueTimer?.cancel()
    tileLayout?.cancel()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if resized { unshown = true }
    onLayout?()
    // The view projected nothing (no camera change moved a stroke): give PencilKit the drawing again at the new size.
    // Not while giving it: PencilKit lays the canvas out as its drawing is set.
    if unshown, !busy, !replacing, projectedSpace != nil, !bounds.isEmpty { resetDrawing() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateDrawingPolicy()
    // Back on screen after its bands went (`willMove`): show the committed strokes they stood for.
    if window != nil, stale { settleIfQuiet() }
  }

  /// Leaving the screen (a PDF page scrolled away, the page closed): no band stays.
  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil { dropBands(settle: false) }
    super.willMove(toWindow: newWindow)
  }

  @discardableResult
  override func becomeFirstResponder() -> Bool {
    let became = super.becomeFirstResponder()
    if became { onFirstResponder?() }
    return became
  }

  /// While the File page selects text with a finger, only the Pencil draws (StudyPDFView `selecting`).
  var fingerDrawingBlocked = false {
    didSet { if oldValue != fingerDrawingBlocked { updateDrawingPolicy() } }
  }

  /// A finger draws when the picker's accessory says so; otherwise the system's "Only Draw with Apple Pencil" decides.
  var fingerDraws: Bool { !fingerDrawingBlocked && (currentTool.fingerDrawing ?? !UIPencilInteraction.prefersPencilOnlyDrawing) }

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

  /// Shows `items` in `space`. Gestures that begin from now on draw in this camera; the drawing follows when quiet. Asked
  /// for while busy, the view projects again then (`onReproject`).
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
    let cache = try reproject(items, in: space)
    self.items = items
    projection = cache
    projectionSpaces = Array(repeating: space, count: cache.count)
    projectedSpace = space
    reprojectPending = false
    stale = true
    updateDrawingEnabled()
    settleIfQuiet()
  }

  /// The strokes of `items` in `space`. An item that did not change keeps the strokes it is drawn with (a captured
  /// stroke as PencilKit drew it), moved by a transform when only the camera changed; the others are projected.
  private func reproject(_ items: [InkItem], in space: InkSpace) throws -> [[PKStroke]] {
    var drawn = [String: (item: InkItem, strokes: [PKStroke], space: InkSpace)]()
    for (index, item) in self.items.enumerated() where index < projection.count && index < projectionSpaces.count {
      drawn[item.id] = (item, projection[index], projectionSpaces[index])
    }
    return try items.map { item in
      if let previous = drawn[item.id], previous.item == item, let move = previous.space.transform(to: space) {
        if move.isIdentity { return previous.strokes }
        unshown = true
        return previous.strokes.map { stroke in
          var moved = stroke
          moved.transform = stroke.transform.concatenating(move)
          return moved
        }
      }
      unshown = true
      return try space.project(item)
    }
  }

  /// Shows the projection. A drawing that already shows it is left alone (replacing it with a copy makes PencilKit draw
  /// everything again), unless the canvas has a new size.
  private func resetDrawing() {
    let strokes = projection.flatMap { $0 }
    let resized = self.resized
    defer {
      unshown = false
      drawnSize = bounds.size
      baseline = strokes
      known = Set(strokes.map(StrokeKey.init))
    }
    if !unshown && !resized && Self.same(drawing.strokes, strokes) {
      // Already drawn: a band whose stroke it shows can go.
      liveBands.handOff()
      liveBands.rendered()
      return
    }
    onWillReplaceDrawing?()
    replacing = true
    if resized && Self.same(drawing.strokes, strokes) {
      // PencilKit lays its tiles out for a new size only when given a drawing unlike the one it has: on a canvas
      // resized with nothing on it to move, the next stroke vanished once committed (every time, iPadOS 26; one
      // first stroke in five when the canvas was projected before its first layout).
      drawing = PKDrawing(strokes: [PencilInk.blank])
    }
    drawing = PKDrawing(strokes: strokes)
    // The bands of saved strokes stay until PencilKit has drawn the drawing that holds them (`didFinishRendering`).
    liveBands.handOff()
    replacing = false
  }

  /// Gives PencilKit the selected tool between gestures. The eraser works on the strokes the drawing shows, so it waits
  /// until the canvas is quiet and the drawing shows the committed ink (`settleIfQuiet`).
  private func applyTool() {
    guard !replacing, gesture == nil, !touching else { return }
    let next = effectiveTool
    guard next.isInking || !busy else { return }
    if next != appliedTool {
      appliedTool = next
      tool = next.pencilTool
    }
  }

  // MARK: PencilKit callbacks

  fileprivate func beginUsingTool() {
    // Never touch the drawing here: an earlier stroke may still be on its way into it.
    lastEnded = nil
    endedInk = nil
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
    if appliedTool.isInking {
      // `appliedTool` is the gesture's tool: PencilKit's tool changes only between gestures (`applyTool`).
      let ink = InkGesture(tool: appliedTool, space: projectedSpace, began: Date())
      if appliedTool.drawsBand {
        var page: PDFInkSpace?
        if case .pdf(_, let space) = projectedSpace { page = space }
        ink.band = liveBands.begin(following: drawingGestureRecognizer, tool: appliedTool, width: bandWidth(appliedTool), space: page)
      }
      inkGestures.append(ink)
      openInk = ink
      latestInk = ink
      let givenUp = inkGestures.filter { $0.ended && $0.due == nil }
      if givenUp.count > Self.keptGivenUp {
        let dropped = Set(givenUp.prefix(givenUp.count - Self.keptGivenUp).map(ObjectIdentifier.init))
        inkGestures.removeAll { dropped.contains(ObjectIdentifier($0)) }
      }
    } else {
      eraserMode = appliedTool.mode
    }
    if !isFirstResponder { becomeFirstResponder() }
  }

  /// PencilKit has drawn what is visible: the bands of the strokes it drew can go, and a cover too.
  fileprivate func didFinishRendering() {
    liveBands.rendered()
    onDrawn?()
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
      if let ink = openInk {
        ink.ended = true
        // PencilKit can publish the stroke before or after this callback: wait only if it has not come.
        if inkGestures.contains(where: { $0 === ink }) { ink.due = giveUp }
        endedInk = ink
      }
      openInk = nil
    } else {
      eraseEnded = true
      if !changedDuringGesture { eraseDue = giveUp }
    }
    scheduleDueTimer()
    scheduleHarvest()
  }

  @objc private func inputChanged(_ recognizer: UIGestureRecognizer) {
    switch recognizer.state {
    case .began:
      onTouchBegan?()
    case .cancelled, .failed:
      // As on `main`, a cancelled gesture commits nothing of its own: PencilKit drops a cancelled stroke, and an
      // eraser's change is not kept (the committed ink shows again). Strokes of earlier gestures still on their way are
      // kept. PencilKit does not always report the end of a cancelled gesture, and may report it before the cancel.
      if refusing {
        refusing = false
      } else if let cancelled = gesture ?? lastEnded {
        if cancelled.isInking {
          // The cancelled gesture brings no stroke: stop waiting for it, and its band goes (one whose stroke was already
          // saved stays until that stroke is drawn).
          if let ink = gesture != nil ? openInk : endedInk { drop(ink) }
        } else {
          eraseEnded = false
          eraseDue = nil
          stale = true
        }
        gesture = nil
        openInk = nil
      }
      lastEnded = nil
      endedInk = nil
      scheduleHarvest()
    case .ended:
      // The band keeps the shape it has now; its stroke gives it the stored one (`harvest`).
      let ink = openInk ?? endedInk
      ink?.released = true
      if let band = ink?.band { liveBands.end(band) }
      scheduleHarvest()
    default: break
    }
  }

  /// A gesture that brings no stroke: no longer waited for, and its band goes.
  private func drop(_ ink: InkGesture) {
    inkGestures.removeAll { $0 === ink }
    if let band = ink.band { liveBands.remove(band) }
    ink.band = nil
  }

  /// Removes every band (the app went to the background, the canvas leaves the screen): the drawing is replaced with the
  /// committed strokes they stood for once quiet, or once back on screen.
  private func dropBands(settle: Bool) {
    guard !liveBands.isEmpty else { return }
    liveBands.clear()
    for ink in inkGestures { ink.band = nil }
    openInk?.band = nil
    endedInk?.band = nil
    stale = true
    if settle { settleIfQuiet() }
  }

  /// The stroke of a gesture that has not reached the drawing, which PencilKit can publish after the next gesture began:
  /// a gesture whose tool paints the stroke's ink (PencilKit gives a stroke its tool's ink type and colour, exactly, alpha
  /// too), the latest of them that began by the time the stroke did (PencilKit dates a stroke as its gesture begins: 0.2
  /// to 3.4 ms after `canvasViewDidBeginUsingTool`, iPadOS 26.5 simulator; the next gesture begins a stroke's length and a
  /// lift later), else the first. Nil if none waits.
  private func owner(of stroke: PKStroke) -> InkGesture? {
    let painting = inkGestures.filter { $0.tool.paints(stroke.ink) }
    let candidates = painting.isEmpty ? inkGestures : painting
    let started = stroke.path.creationDate.addingTimeInterval(Self.startAllowance)
    guard let found = candidates.last(where: { $0.began <= started }) ?? candidates.first else { return nil }
    inkGestures.removeAll { $0 === found }
    return found
  }

  private static let startAllowance: TimeInterval = 0.01

  /// The width a band tool's stroke is stored with, in canvas points: the tool's, within the File format's limits.
  private func bandWidth(_ tool: InkToolState) -> CGFloat {
    guard case .pdf(_, let space) = projectedSpace else { return tool.screenWidth }
    return min(0.2, max(0.0001, tool.screenWidth / space.pageWidth)) * space.pageWidth
  }

  private static let dueWait = Duration.milliseconds(600)

  /// Wakes at the earliest instant a due stroke or erase is given up, and gives up everything due by then. A gesture given
  /// up no longer keeps the canvas busy and its band goes; a stroke it still brings is captured with its tool and camera.
  private func scheduleDueTimer() {
    dueTimer?.cancel()
    dueTimer = nil
    guard let next = ([eraseDue] + inkGestures.map(\.due)).compactMap({ $0 }).min() else { return }
    dueTimer = Task { [weak self] in
      try? await Task.sleep(until: next, clock: .continuous)
      guard !Task.isCancelled, let self else { return }
      self.dueTimer = nil
      let now = ContinuousClock.now
      for ink in self.inkGestures {
        guard let due = ink.due, due <= now else { continue }
        ink.due = nil
        if let band = ink.band { self.liveBands.remove(band) }
        ink.band = nil
      }
      if let erase = self.eraseDue, erase <= now { self.eraseDue = nil }
      if !self.inkGestures.contains(where: { $0.due != nil }) && self.eraseDue == nil {
        self.lastEnded = nil
        self.endedInk = nil
      }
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
    guard !replacing, let current = projectedSpace else { return }
    let strokes = drawing.strokes
    var fresh = [PKStroke](), kept = [PKStroke]()
    for stroke in strokes {
      let key = StrokeKey(stroke)
      if known.contains(key) || captured.contains(key) { kept.append(stroke) } else { fresh.append(stroke) }
    }
    let unchanged = Self.same(kept, baseline)
    if resolve, eraseEnded, gesture == nil, !touching {
      // The eraser's change, against the projection the drawing shows (new ink is not part of it). If the drawing does
      // not show it (an earlier commit failed), nothing is committed and the committed ink shows again.
      eraseEnded = false
      lastEnded = nil
      if !unchanged, !Self.same(baseline, projection.flatMap { $0 }) {
        stale = true
      } else if !unchanged {
        let partial = eraserMode == .pixelEraser
        commit(kind: .erase, endedAt: Self.clockMs()) {
          try current.erase(items, projection: projection, result: kept, partial: partial)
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
    for stroke in fresh {
      baseline.append(stroke)
      known.insert(StrokeKey(stroke))
      captured.insert(StrokeKey(stroke))
      // The gesture that drew it settles: an older gesture that never brings a stroke (an empty touch) is given up on its
      // own deadline instead of handing it on to every later stroke.
      let owner = owner(of: stroke)
      let binding = owner ?? latestInk
      let tool = binding?.tool ?? appliedTool
      let space = binding?.space ?? current
      var made = [InkItem]()
      // Only a stroke paired with a released drawing gesture can carry recovery provenance.
      let recoveryStart: Double? = owner.flatMap { gesture in
        gesture.released && gesture.tool.paints(stroke.ink) &&
          abs(stroke.path.creationDate.timeIntervalSince(gesture.began)) <= Self.startAllowance ? gesture.beganAtMs : nil
      }
      let saved = commit(kind: .stroke, endedAt: Self.clockMs(), native: stroke, capturedIn: space, recoveryStart: recoveryStart) {
        made = try space.capture(stroke, tool: tool)
        return made.isEmpty ? [] : [InkEdit(items: made)]
      }
      if let owner, let band = owner.band {
        owner.band = nil
        // The band takes the saved stroke's shape and stays until PencilKit has drawn that stroke; without a saved
        // stroke behind it, or in a camera the canvas has left, it goes.
        if saved, case .pdf(_, let page) = space, space.transform(to: current)?.isIdentity == true {
          liveBands.save(band, strokes: made.flatMap { $0.anchor?.strokes ?? [] }, space: page)
        } else {
          liveBands.remove(band)
        }
      }
    }
    scheduleDueTimer()
    layOutTilesSoon()
  }

  /// PencilKit now and then left the tiles under a committed stroke undrawn, after the canvas had been moved, zoomed or
  /// scrolled: the stroke vanished as the Pencil lifted, though the drawing held it (iPadOS 26 simulator: one stroke in
  /// six after scrolling a zoomed PDF, up to one in two after panning a zoomed Notebook). Scrolling the canvas by a
  /// point and back a moment later, within one frame, has PencilKit draw them (none of 40 vanished); a layout pass
  /// alone did not on a Notebook. Not while a gesture is open: the next stroke's commit asks again.
  private func layOutTilesSoon() {
    tileLayout?.cancel()
    tileLayout = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(300))
      guard !Task.isCancelled, let self, !self.busy, !self.replacing else { return }
      let origin = self.bounds.origin
      self.bounds.origin = CGPoint(x: origin.x, y: origin.y + 1)
      self.setNeedsLayout()
      self.layoutIfNeeded()
      self.bounds.origin = origin
      self.setNeedsLayout()
      self.layoutIfNeeded()
    }
  }

  /// Commits `edits` and applies them to the items; whether they were committed. Ink captured from the drawing (`native`,
  /// in the camera `capturedIn`) stays drawn by that stroke, as PencilKit drew it, when the eraser can address the item
  /// through it (`InkSpace.fits`) and the canvas is still in that camera; the items that changed otherwise are projected,
  /// the others keep their strokes.
  @discardableResult
  private func commit(kind: InkCommit.Kind, endedAt: Double, scripted: Bool = false, native: PKStroke? = nil,
                      capturedIn: InkSpace? = nil, recoveryStart: Double? = nil, edits make: () throws -> [InkEdit]) -> Bool {
    do {
      let edits = try make()
      guard !edits.isEmpty else { stale = true; return false }
      try onEdit?(InkCommit(endedAtMs: endedAt, kind: kind, edits: edits, scripted: scripted, recoveryBeganAtMs: recoveryStart))
      resolvedEdits?.append(contentsOf: edits)
      let next = try applyInkEdits(edits, to: items)
      if let native, let space = projectedSpace, edits.allSatisfy({ $0.replace == nil }),
         (capturedIn ?? space).transform(to: space)?.isIdentity == true, space.fits(native, edits.flatMap(\.items)) {
        items = next
        projection.append([native])
        projectionSpaces.append(space)
      } else if let space = projectedSpace {
        let cache = try reproject(next, in: space)
        items = next
        projection = cache
        projectionSpaces = Array(repeating: space, count: cache.count)
        stale = true
      } else {
        items = next
        stale = true
      }
      return true
    } catch {
      stale = true
      onError?(error)
      return false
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
    if stale {
      stale = false
      resetDrawing()
    }
    // PencilKit registers its own undo steps, which never run (`InkHistory` undoes): forget them while no gesture is open.
    inkUndo.discardNative()
    applyTool()
    onIdle?()
  }

  /// Commits what the user already finished without waiting: new strokes, and an ended eraser gesture's change. Called
  /// before the canvas leaves the screen, so the change is journalled even if the canvas is destroyed.
  func flushPendingEdits() {
    harvest(resolve: true)
  }

  /// A tool change leaves only the bands of gestures still open or waiting for their stroke, and of saved strokes not yet
  /// drawn: a band belongs to its gesture, not to the tool.
  private func keepGestureBands() {
    liveBands.retain(inkGestures.compactMap(\.band) + [openInk?.band, endedInk?.band].compactMap { $0 })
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

/// A pen or highlighter gesture, from its begin until PencilKit's stroke for it is in the drawing: the tool and camera that
/// stroke is captured with, whenever it comes, and its live band.
@MainActor private final class InkGesture {
  /// The gesture's tool at its zoom and appearance.
  let tool: InkToolState
  /// The camera the canvas was in as it began; nil before the first projection.
  let space: InkSpace?
  let began: Date
  let beganAtMs = InkCanvas.clockMs()
  var released = false
  var ended = false
  /// Until when the canvas waits for its stroke once it ended; nil while it is open, and once given up.
  var due: ContinuousClock.Instant?
  var band: InkLiveBands.Band?

  init(tool: InkToolState, space: InkSpace?, began: Date) {
    self.tool = tool
    self.space = space
    self.began = began
  }
}

@MainActor private final class InkCanvasObserver: NSObject, PKCanvasViewDelegate {
  weak var canvas: InkCanvas?

  init(canvas: InkCanvas) { self.canvas = canvas }

  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) { canvas?.beginUsingTool() }
  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) { canvas?.drawingDidChange() }
  func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) { canvas?.endUsingTool() }
  func canvasViewDidFinishRendering(_ canvasView: PKCanvasView) { canvas?.didFinishRendering() }
}
