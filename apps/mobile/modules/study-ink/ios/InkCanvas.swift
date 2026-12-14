import PencilKit
import UIKit

@MainActor final class InkCanvas: PKCanvasView {
  private struct Gesture {
    let id = UUID()
    let tool: InkToolState
    var changed = false
    var endedAt: Double?
  }

  var onEdit: ((InkCommit) throws -> Void)?
  var onError: ((Error) -> Void)?
  var onIdle: (() -> Void)?
  var onLayout: (() -> Void)?
  var onPortableVisibility: ((Bool) -> Void)?
  var rendersPortableInk = false
  private var showsNativeProjection = true
  var currentTool = InkToolState() {
    didSet { if gesture == nil { configureTool() }; updateDrawingPolicy() }
  }
  /// Screen points per content unit. The view sets it whenever its camera or PDF zoom changes.
  var toolScale: Double = 1 {
    didSet { if oldValue != toolScale, gesture == nil { configureTool() } }
  }
  var dark = false {
    didSet { if oldValue != dark, gesture == nil { configureTool() } }
  }
  /// The tool as drawn now: the selected tool at the current zoom and appearance.
  var effectiveTool: InkToolState {
    var tool = currentTool
    tool.scale = toolScale
    tool.dark = dark
    return tool
  }
  var busy: Bool { gesture != nil }
  private var gesture: Gesture?
  private var items = [InkItem]()
  private var projection = [[PKStroke]]()
  private var projectedSpace: InkSpace?
  private var replacing = false
  private var projectedDrawing = PKDrawing()
  private var scriptedResult: [PKStroke]?
  // PencilKit forwards some private canvas selectors to its delegate. Using the
  // canvas itself as delegate would recurse before a real drawing even starts.
  private lazy var canvasObserver = InkCanvasObserver(canvas: self)
  private var inputObserver: NSObjectProtocol?
  private let canvasUndo = UndoManager()
  override var undoManager: UndoManager? { canvasUndo }
  // Wait for late estimated pressure after the end callback. This is only a
  // cancellation watchdog. Ordinary gestures finish on the drawing delegate.
  private var cancelWatchdog: Task<Void, Never>?

  override init(frame: CGRect) {
    super.init(frame: frame)
    delegate = canvasObserver
    isScrollEnabled = false
    isOpaque = false
    backgroundColor = .clear
    // PencilKit would otherwise invert ink in dark mode. Colours are resolved by us, the same as the portable outline.
    overrideUserInterfaceStyle = .light
    tool = currentTool.pencilTool
    drawingGestureRecognizer.addTarget(self, action: #selector(inputStarted))
    updateDrawingPolicy()
    inputObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.updateDrawingPolicy() }
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  deinit {
    if let inputObserver { NotificationCenter.default.removeObserver(inputObserver) }
    cancelWatchdog?.cancel()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout?()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateDrawingPolicy()
  }

  /// A finger draws when the palette says so; otherwise the system's "Only Draw with Apple Pencil" decides.
  var fingerDraws: Bool { currentTool.fingerDrawing ?? !UIPencilInteraction.prefersPencilOnlyDrawing }

  private func updateDrawingPolicy() {
    let policy: PKCanvasViewDrawingPolicy = fingerDraws ? .anyInput : .pencilOnly
    if drawingPolicy != policy { drawingPolicy = policy }
  }

  @objc private func inputStarted(_ recognizer: UIGestureRecognizer) {
    if recognizer.state == .cancelled || recognizer.state == .failed { settleCancelledGesture() }
  }

  private func settleCancelledGesture() {
    guard gesture != nil else { return }
    resetDrawing()
    becomeIdle()
  }

  func project(_ items: [InkItem], space: InkSpace) throws {
    let cache = try items.map { try space.project($0) }
    self.items = items
    projection = cache
    projectedSpace = space
    resetDrawing()
  }

  private func resetDrawing() {
    projectedDrawing = PKDrawing(strokes: showsNativeProjection ? projection.flatMap { $0 } : [])
    setDrawing(projectedDrawing)
  }

  private func configureTool() {
    tool = effectiveTool.pencilTool
    let showNative = !rendersPortableInk || currentTool.isErasing
    if showNative != showsNativeProjection {
      showsNativeProjection = showNative
      resetDrawing()
      onPortableVisibility?(!showNative)
    }
  }

  private func setDrawing(_ drawing: PKDrawing) {
    replacing = true
    self.drawing = drawing
    undoManager?.removeAllActions()
    replacing = false
  }

  fileprivate func beginUsingTool() {
    if gesture?.endedAt != nil { settleCancelledGesture() }
    cancelWatchdog?.cancel()
    gesture = Gesture(tool: effectiveTool)
  }

  fileprivate func drawingDidChange() {
    guard !replacing, gesture != nil, drawing != projectedDrawing else { return }
    gesture?.changed = true
    if gesture?.endedAt != nil { scheduleCompletion() }
  }

  fileprivate func endUsingTool() {
    guard gesture != nil else { return }
    gesture?.endedAt = Self.clockMs()
    // PencilKit can publish drawingDidChange before or after this callback.
    if gesture?.changed == true { scheduleCompletion() }
    if gesture != nil {
      cancelWatchdog = Task { [weak self] in
        try? await Task.sleep(for: .milliseconds(500))
        if !Task.isCancelled { self?.settleCancelledGesture() }
      }
    }
  }

  private func scheduleCompletion() {
    guard let id = gesture?.id else { return }
    // Replacing a PKDrawing is a view update. Apply it after PencilKit's
    // delegate stack has returned, while keeping the original end timestamp.
    DispatchQueue.main.async { [weak self] in
      guard let self, self.gesture?.id == id else { return }
      let scripted = self.scriptedResult
      self.scriptedResult = nil
      self.finish(result: scripted ?? self.drawing.strokes, scripted: scripted != nil)
    }
  }

  nonisolated static func clockMs() -> Double { CACurrentMediaTime() * 1000 }

  func submitScripted(_ stroke: PKStroke, tool: InkToolState) throws {
    guard !busy, projectedSpace != nil else { throw InkFailure("Ink canvas is not ready") }
    scriptedResult = (showsNativeProjection ? projection.flatMap { $0 } : []) + [stroke]
    var scaled = tool
    scaled.scale = toolScale
    gesture = Gesture(tool: scaled, changed: true)
    endUsingTool()
  }

  private func finish(result: [PKStroke], scripted: Bool = false) {
    guard let gesture, let endedAt = gesture.endedAt, let space = projectedSpace else { becomeIdle(); return }
    do {
      let edits: [InkEdit]
      if gesture.tool.isErasing {
        edits = try space.erase(items, projection: projection, result: result, partial: gesture.tool.mode == .pixelEraser)
      } else {
        let originalCount = showsNativeProjection ? projection.reduce(0) { $0 + $1.count } : 0
        let captured = try result.dropFirst(originalCount).flatMap { try space.capture($0, tool: gesture.tool) }
        edits = captured.isEmpty ? [] : [InkEdit(items: captured)]
      }
      if !edits.isEmpty {
        try onEdit?(InkCommit(endedAtMs: endedAt, kind: gesture.tool.isErasing ? .erase : .stroke, edits: edits, scripted: scripted))
        try project(applyInkEdits(edits, to: items), space: space)
      } else {
        resetDrawing()
      }
    } catch {
      resetDrawing()
      onError?(error)
    }
    becomeIdle()
  }

  private func becomeIdle() {
    gesture = nil
    cancelWatchdog?.cancel()
    cancelWatchdog = nil
    configureTool()
    onIdle?()
  }
}

@MainActor private final class InkCanvasObserver: NSObject, PKCanvasViewDelegate {
  weak var canvas: InkCanvas?

  init(canvas: InkCanvas) { self.canvas = canvas }

  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) { canvas?.beginUsingTool() }
  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) { canvas?.drawingDidChange() }
  func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) { canvas?.endUsingTool() }
}
