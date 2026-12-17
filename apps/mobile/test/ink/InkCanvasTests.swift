// Compiled with modules/study-ink/ios/InkCanvas.swift and InkItems.swift, unchanged but for their imports, against
// the PencilKit stand-ins of PencilKitStubs.swift, by native.test.ts (macOS only). The test plays PencilKit: its
// callbacks, its drawing and the time between them, as the reviews of PR #384 did.
import CoreGraphics
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
  if !condition { failures += 1; print("FAIL line \(line): \(message)") }
}

let sample = PencilInk.sample
func item(_ id: String, _ x: Double) -> InkItem { InkItem(id: id, payload: .init(data: sample, transform: [1, 0, 0, 1, x, 0])) }
let inputs = [item("a", 10), item("b", 60)]
let camera = InkSpace.surface(scale: 1, origin: CGPoint(x: 100, y: 100))
let panned = InkSpace.surface(scale: 1, origin: CGPoint(x: 140, y: 100))

func wait(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }

/// A canvas as a view binds it: commits are recorded and applied to the view's items, and a projection the canvas
/// put off is asked for again with the view's items in the view's current camera.
@MainActor final class Harness {
  let canvas = InkCanvas(frame: .zero)
  var items: [InkItem]
  var space: InkSpace
  var commits = [InkCommit]()
  /// How often the canvas replaced its drawing.
  var replacements = 0

  init(_ items: [InkItem], tool: InkToolState.Mode, space: InkSpace = camera) {
    self.items = items
    self.space = space
    canvas.onWillReplaceDrawing = { [weak self] in self?.replacements += 1 }
    canvas.currentTool = InkToolState(mode: tool)
    canvas.onError = { print("ink error", $0) }
    canvas.onEdit = { [weak self] commit in
      guard let self else { return }
      self.commits.append(commit)
      self.items = try applyInkEdits(commit.edits, to: self.items)
    }
    canvas.onReproject = { [weak self] in
      guard let self else { return }
      try? self.canvas.project(self.items, space: self.space)
    }
    try? canvas.project(items, space: space)
  }

  /// The view's camera moved: it projects its items again.
  func pan(to space: InkSpace) {
    self.space = space
    try? canvas.project(items, space: space)
  }

  var recognizer: UIGestureRecognizer { canvas.drawingGestureRecognizer }

  /// Each gesture begun: when, and the ink PencilKit draws its stroke with.
  var gestures = [(began: Date, ink: PKInk)]()

  func begin() {
    recognizer.numberOfTouches = 1
    recognizer.state = .began
    gestures.append((Date(), canvas.tool.ink))
    canvas.delegate?.canvasViewDidBeginUsingTool(canvas)
  }

  /// PencilKit finished drawing what is visible.
  func rendered() { canvas.delegate?.canvasViewDidFinishRendering(canvas) }

  func end() {
    recognizer.numberOfTouches = 0
    recognizer.state = .ended
    canvas.delegate?.canvasViewDidEndUsingTool(canvas)
    recognizer.send(.ended)
  }

  /// UIKit cancels the gesture (the canvas disabled its recognizer, a palm, a system gesture); PencilKit ends it and
  /// drops its stroke.
  func cancelled() {
    recognizer.numberOfTouches = 0
    recognizer.send(.cancelled)
    canvas.delegate?.canvasViewDidEndUsingTool(canvas)
  }

  /// The same cancel, with PencilKit's end callback before it, or without one.
  func cancelled(endFirst: Bool) {
    recognizer.numberOfTouches = 0
    if endFirst { canvas.delegate?.canvasViewDidEndUsingTool(canvas) }
    recognizer.send(.cancelled)
  }

  /// The eraser removes the drawing's first stroke.
  func eraseFirst(line: Int = #line) {
    guard !canvas.drawing.strokes.isEmpty else { check(false, "the drawing shows no stroke to erase", line: line); return }
    canvas.drawing.strokes.removeFirst()
  }

  /// PencilKit adds a finished stroke to the drawing.
  func addStroke() throws { canvas.drawing.strokes.append(try camera.project(item("new", 200))[0]) }

  /// PencilKit adds a finished stroke drawn at screen point (x, 100), as a new stroke has no transform, by gesture
  /// `gesture` (the latest by default): with its ink, dated as it began.
  func addStroke(atScreenX x: CGFloat, by gesture: Int? = nil) {
    let drawn = gesture.map { gestures[$0] } ?? gestures.last
    canvas.drawing.strokes.append(PKStroke(ink: drawn?.ink ?? PKInk(), path: PKStrokePath(points: [PKStrokePoint(location: CGPoint(x: x, y: 100))],
                                                                                        creationDate: drawn?.began ?? Date())))
  }

  /// `strokes` as PencilKit draws them by gesture `gesture` (the latest by default): its ink, dated as it began.
  func drawn(_ strokes: [PKStroke], by gesture: Int? = nil) -> [PKStroke] {
    guard let drawn = gesture.map({ gestures[$0] }) ?? gestures.last else { return strokes }
    return strokes.map { stroke in
      var copy = stroke
      copy.ink = drawn.ink
      copy.path.creationDate = drawn.began
      return copy
    }
  }

  /// Where each captured stroke starts, in content units.
  var storedX: [Double] {
    commits.filter { $0.kind == .stroke }.flatMap(\.edits).flatMap(\.items).compactMap { item in
      item.payload.flatMap { try? InkCodec.decodeBase64($0.data).points.first?.x }
    }
  }

  /// The tool and colour each captured File stroke is stored with.
  var storedFile: [String] {
    commits.filter { $0.kind == .stroke }.flatMap(\.edits).flatMap(\.items).compactMap { item in
      item.anchor?.strokes.first.map { "\($0.tool.rawValue) \($0.color) \($0.width)" }
    }
  }

  /// The colour each captured stroke is stored with.
  var storedColors: [String] {
    commits.filter { $0.kind == .stroke }.flatMap(\.edits).flatMap(\.items).compactMap { item in
      item.anchor?.strokes.first?.color ?? item.payload.flatMap { try? InkCodec.decodeBase64($0.data).color }
    }
  }

  var summary: [String] { commits.map { "\($0.kind.rawValue):" + $0.edits.map { $0.replace ?? "append" }.joined(separator: ",") } }
  var shown: [Double] { canvas.drawing.strokes.map { Double($0.transform.tx) } }
  func x(_ edit: InkEdit) -> Double? { edit.items.first?.payload?.transform?[4] }
}

let page = InkSpace.pdf(page: 1, space: PDFInkSpace(normalizedToCanvas: CGAffineTransform(scaleX: 612, y: 792)))
func annotation(_ id: String, _ x: Double) -> InkItem {
  InkItem(id: id, anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [
    FileInkStroke(tool: .pen, color: "#2563eb", width: 0.004, points: [[x, 0.3, 0.5, 0], [x + 0.2, 0.35, 0.6, 16]]),
  ]), color: "blue")
}

// MARK: Fast writing (the two reported bugs: a long line that vanished, skipped segments)

// Each next gesture can begin before the previous stroke reaches the drawing. Both strokes are kept.
do {
  let h = Harness([], tool: .pen)
  for _ in 0..<2 {
    h.begin()
    try h.addStroke()
    h.end()
  }
  await wait(50)
  check(h.summary == ["stroke:append", "stroke:append"], "both fast strokes are captured: \(h.summary)")
} catch { check(false, "fast strokes: \(error)") }

// 300 strokes, each next gesture beginning before the previous stroke reaches the drawing, with colour changes,
// cancelled touches and, whenever the canvas is quiet (the view pans only then), pans. Every stroke is kept once, in
// order, in the camera it was drawn in; no gesture is refused; and the drawing is never replaced while a stroke is on
// its way into it.
do {
  let h = Harness([], tool: .pen)
  var origin: CGFloat = 100
  var expected = [Double]()
  var replacedInFlight = 0
  var pending: (x: CGFloat, count: Int, gesture: Int)?
  for n in 0..<300 {
    if n % 41 == 17 {
      // The view pans only a quiet canvas (StudySurfaceView.gestureRecognizerShouldBegin).
      if let stroke = pending { h.addStroke(atScreenX: stroke.x, by: stroke.gesture); pending = nil }
      await wait(20)
      check(!h.canvas.busy, "quiet before the pan")
      origin += 13
      h.pan(to: .surface(scale: 1, origin: CGPoint(x: origin, y: 100)))
    }
    let x = CGFloat(150 + n % 37)
    expected.append(Double(x - origin))
    h.begin()
    if let stroke = pending {
      // The previous stroke arrives while this gesture is down.
      if h.canvas.drawing.strokes.count < stroke.count { replacedInFlight += 1 }
      h.addStroke(atScreenX: stroke.x, by: stroke.gesture)
    }
    h.end()
    pending = (x, h.canvas.drawing.strokes.count, h.gestures.count - 1)
    if n % 7 == 3 { h.canvas.currentTool = InkToolState(color: n % 2 == 0 ? "#ff0000" : "#0000ff") }
    if n % 11 == 5 {
      // A touch PencilKit cancels.
      h.begin()
      h.cancelled()
    }
    if n % 3 == 0 { await wait(1) }
  }
  if let stroke = pending { h.addStroke(atScreenX: stroke.x, by: stroke.gesture) }
  await wait(50)
  check(h.recognizer.cancellations == 0, "no gesture is refused: \(h.recognizer.cancellations)")
  check(replacedInFlight == 0, "the drawing is never replaced while a stroke is on its way: \(replacedInFlight)")
  check(h.summary.count == 300 && h.summary.allSatisfy { $0 == "stroke:append" }, "every stroke is kept once: \(h.summary.count)")
  check(h.storedX == expected, "each stroke in order, in its own camera")
  check(!h.canvas.busy, "quiet afterwards")
}

// A gesture that ended keeps the canvas busy until its stroke arrives, so the view neither pans nor applies a remote
// change before then; a gesture that never brings a stroke is given up after 600 ms.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  await wait(30)
  check(h.canvas.busy, "busy while the stroke is on its way")
  h.addStroke(atScreenX: 150)
  await wait(20)
  check(!h.canvas.busy && h.storedX == [50], "quiet once it arrived, stored where drawn: \(h.storedX)")
  h.begin()
  h.end()
  await wait(650)
  check(!h.canvas.busy, "a gesture without a stroke does not keep the canvas busy")
  h.addStroke(atScreenX: 160)
  await wait(20)
  check(h.storedX == [50, 60], "a stroke that still arrives later is kept: \(h.storedX)")
}

// A tool or colour change never drops a stroke: a colour picked while the previous pen stroke is still on its way
// into the drawing does not refuse the next stroke, and both strokes are kept.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  h.canvas.currentTool = InkToolState(color: "#ff0000")
  h.begin()
  check(h.recognizer.cancellations == 0, "the next pen stroke is not refused")
  try h.addStroke()
  try h.addStroke()
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append", "stroke:append"], "both strokes are kept: \(h.summary)")
  check(!h.canvas.busy, "quiet afterwards")
} catch { check(false, "colour while a stroke arrives: \(error)") }

// Fourth review of PR #384: each ended gesture is given up 600 ms after it ended, whatever later strokes do. An empty
// gesture followed by continuous writing must not keep the canvas busy, or the eraser and Undo right after the writing
// are refused (`main` accepts them).
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  for n in 0..<8 {
    await wait(120)
    h.begin()
    h.addStroke(atScreenX: 150 + Double(n))
    h.end()
  }
  await wait(40)
  check(!h.canvas.busy, "quiet soon after the last stroke, though an empty gesture came first")
  check(h.commits.count == 8, "every stroke is kept: \(h.commits.count)")
  h.canvas.currentTool = InkToolState(mode: .eraser)
  await wait(20)
  h.begin()
  check(h.recognizer.cancellations == 0, "the eraser right after the writing is not refused")
  h.end()
}

// MARK: Third review of PR #384, finding 1: an empty gesture never decides the next stroke's camera or tool

// A pen gesture begins and ends without a stroke, the board pans from origin 100 to 140, and a stroke is drawn at
// screen x = 150 within 600 ms. It is stored in the new camera (x = 10), as on `main`.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  await wait(60)
  h.pan(to: panned)
  await wait(60)
  h.begin()
  h.addStroke(atScreenX: 150)
  h.end()
  await wait(660)
  check(h.storedX == [10], "stored in the panned camera: \(h.storedX)")
  check(!h.canvas.busy, "quiet afterwards")
}

// The same with a colour: an empty blue pen gesture, a red highlighter selected 50 ms later, a stroke 40 ms after that.
// The stroke is red.
do {
  let h = Harness([], tool: .pen, space: page)
  h.canvas.currentTool = InkToolState(color: "#0000ff")
  h.begin()
  h.end()
  await wait(50)
  h.canvas.currentTool = InkToolState(mode: .highlighter, color: "#ff0000", width: 12)
  await wait(40)
  h.begin()
  h.canvas.drawing.strokes += h.drawn(try page.project(annotation("x", 0.1)))
  h.end()
  await wait(650)
  check(h.storedColors == ["#ff0000"], "stored red: \(h.storedColors)")
} catch { check(false, "empty gesture then colour: \(error)") }

// An empty tap, then eight zooms, each followed by a tap whose stroke arrives after its end: each stroke in its zoom.
do {
  let h = Harness([], tool: .pen, space: .surface(scale: 1, origin: .zero))
  h.begin()
  h.end()
  await wait(40)
  for n in 1...8 {
    h.canvas.toolScale = Double(n + 1)
    h.pan(to: .surface(scale: CGFloat(n + 1), origin: .zero))
    h.begin()
    h.end()
    h.addStroke(atScreenX: CGFloat(10 * (n + 1)))
    await wait(35)
  }
  await wait(680)
  check(h.storedX == Array(repeating: 10, count: 8), "every stroke in its zoom: \(h.storedX)")
}

// A pen stroke that reaches the drawing long after its gesture, once the eraser is selected and shown: it is new ink
// (it was in no drawing before), kept as a pen stroke, never read as an erase.
do {
  let h = Harness([annotation("a", 0.1), annotation("b", 0.5)], tool: .pen, space: page)
  h.begin()
  h.end()
  await wait(30)
  h.canvas.currentTool = InkToolState(mode: .eraser)
  await wait(650)
  check(h.canvas.tool.mode == .eraser && h.canvas.drawing.strokes.count == 2, "the eraser is shown with the native projection")
  h.canvas.drawing.strokes += try page.project(annotation("c", 0.75))
  await wait(50)
  check(h.summary == ["stroke:append"], "kept as a pen stroke: \(h.summary)")
} catch { check(false, "late pen stroke: \(error)") }

// MARK: Third review of PR #384, finding 2: a cancelled eraser gesture deletes nothing (as on `main`)

for (name, endFirst, end) in [("cancel, then end", false, true), ("end, then cancel", true, false), ("cancel without end", false, false)] {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.eraseFirst()
  await wait(20)
  h.cancelled(endFirst: endFirst)
  if end { h.canvas.delegate?.canvasViewDidEndUsingTool(h.canvas) }
  await wait(100)
  check(h.commits.isEmpty, "\(name): nothing is committed: \(h.summary)")
  check(h.shown == [110, 160], "\(name): both strokes show again: \(h.shown)")
  check(!h.canvas.busy, "\(name): quiet afterwards")
  // A late change of the cancelled gesture is not kept either.
  h.eraseFirst()
  await wait(50)
  check(h.commits.isEmpty && h.shown == [110, 160], "\(name): a late change of the cancelled erase is not kept: \(h.summary)")
}

// MARK: Third review of PR #384, finding 3: a change that removes or keeps strokes is never new ink

// Erase A, end; the pen is selected 20 ms later; then the eraser's final drawing arrives. It erases A, as on `main`.
do {
  let a = annotation("a", 0.1), b = annotation("b", 0.5)
  let h = Harness([a, b], tool: .eraser, space: page)
  h.begin()
  h.end()
  await wait(20)
  h.canvas.currentTool = InkToolState()
  h.canvas.drawing.strokes = try page.project(b)
  await wait(100)
  check(h.summary == ["erase:a"], "A is erased, nothing is drawn: \(h.summary)")
  check(ids(h.items) == ["b"], "B stays once: \(ids(h.items))")
  check(h.canvas.drawing.strokes.count == 1, "PencilKit shows B, with the pen as with the eraser")
} catch { check(false, "late eraser result: \(error)") }

// The same with a pen stroke begun before the eraser's final drawing arrives: the erase and the new stroke are both
// kept, each as what it is.
do {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.end()
  await wait(20)
  h.canvas.currentTool = InkToolState()
  h.begin()
  h.eraseFirst()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  check(h.summary.sorted() == ["erase:a", "stroke:append"], "one erase and one stroke: \(h.summary)")
  check(h.storedX == [200], "the stroke is stored where drawn: \(h.storedX)")
}

// Strokes that vanish while the pen is selected (no eraser gesture ended): nothing is committed and the committed ink
// shows again, as on `main`.
do {
  let h = Harness(inputs, tool: .pen)
  h.canvas.currentTool = InkToolState(mode: .eraser)
  await wait(10)
  h.canvas.currentTool = InkToolState()
  await wait(10)
  check(h.shown == [110, 160], "PencilKit shows the committed ink with the pen: \(h.shown)")
  h.canvas.currentTool = InkToolState(mode: .eraser)
  await wait(10)
  h.eraseFirst()
  await wait(50)
  check(h.commits.isEmpty, "a change without an eraser gesture commits nothing: \(h.summary)")
  check(h.shown == [110, 160], "both strokes show again: \(h.shown)")
}

// An ordinary erase, then a pen stroke drawn exactly where A was: the erase and the stroke are both kept.
do {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.eraseFirst()
  h.end()
  await wait(50)
  check(h.summary == ["erase:a"], "A is erased: \(h.summary)")
  check(h.shown == [160], "B shows: \(h.shown)")
  h.canvas.currentTool = InkToolState()
  h.begin()
  h.canvas.drawing.strokes += try camera.project(inputs[0])
  h.end()
  await wait(100)
  check(h.summary == ["erase:a", "stroke:append"], "the new stroke is kept: \(h.summary)")
} catch { check(false, "erase then stroke: \(error)") }

// A bitmap erase of part of A: A is replaced by its pieces.
do {
  let h = Harness(inputs, tool: .pixelEraser)
  h.begin()
  h.canvas.drawing.strokes[0].mask = PKStrokeMask(cgPath: 1)
  h.canvas.drawing.strokes[0].maskedPathRanges = [0...0]
  h.end()
  await wait(50)
  check(h.summary == ["erase:a"], "A is replaced: \(h.summary)")
  check(h.items.count == 2 && !ids(h.items).contains("a"), "by its piece: \(ids(h.items))")
}

// MARK: Tool changes between gestures (first and second reviews)

// An eraser gesture that missed every stroke waits for its change (600 ms). The pen selected meanwhile reaches
// PencilKit before the next gesture: that gesture draws, it does not erase stroke A.
do {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.end()
  await wait(80)
  h.canvas.currentTool = InkToolState(mode: .pen)
  await wait(400)
  h.begin()
  check(h.canvas.tool.mode == .pen, "PencilKit has the selected pen at the next gesture, not the eraser (\(h.canvas.tool.mode))")
  check(h.recognizer.cancellations == 0, "the pen gesture is not refused")
  if h.canvas.tool.mode == .eraser { h.eraseFirst() } else { try h.addStroke() }
  h.end()
  await wait(650)
  check(h.summary == ["stroke:append"], "the gesture drew a stroke and erased nothing: \(h.summary)")
} catch { check(false, "pen after a missed erase: \(error)") }

// The pen is selected while an eraser gesture is still down and erases nothing: at lift the pen reaches PencilKit, so
// the next stroke draws (it is not refused, and does not wait 600 ms).
do {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.canvas.currentTool = InkToolState(mode: .pen)
  h.end()
  await wait(20)
  h.begin()
  check(h.recognizer.cancellations == 0, "the pen stroke after the eraser is not refused")
  check(h.canvas.tool.mode == .pen, "PencilKit has the pen (\(h.canvas.tool.mode))")
  try h.addStroke()
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the stroke is kept and nothing is erased: \(h.summary)")
} catch { check(false, "pen selected during an eraser gesture: \(error)") }

// A pen stroke still on its way into the drawing keeps the pen in PencilKit: the eraser needs the drawing to show the
// strokes it erases. A gesture begun meanwhile is refused (never drawn with the pen), and the late stroke is still
// captured as a pen stroke.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  h.canvas.currentTool = InkToolState(mode: .eraser)
  h.begin()
  check(h.recognizer.cancellations == 1, "a gesture begun before the eraser reached PencilKit is cancelled")
  h.cancelled()
  try h.addStroke()
  await wait(20)
  check(h.summary == ["stroke:append"], "the stroke that was on its way is kept: \(h.summary)")
  check(h.canvas.tool.mode == .eraser, "the eraser reaches PencilKit once the stroke arrived (\(h.canvas.tool.mode))")
  h.begin()
  check(h.recognizer.cancellations == 1, "the next gesture erases normally")
  h.end()
  await wait(650)
  check(!h.canvas.busy, "the refused gesture does not keep the canvas busy")
} catch { check(false, "eraser while a stroke arrives: \(error)") }

// Second review of PR #384, finding 1: PencilKit cancels a touch, the colour changes 80 ms later and a real stroke
// begins 100 ms after that. The cancelled gesture does not keep the canvas busy, so the colour reaches PencilKit and
// the stroke is drawn and kept, not cancelled.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.cancelled()
  await wait(80)
  h.canvas.currentTool = InkToolState(color: "#ff0000")
  await wait(100)
  check(!h.canvas.busy, "a cancelled touch does not keep the canvas busy")
  h.begin()
  check(h.recognizer.cancellations == 0, "the real stroke is not cancelled")
  if h.recognizer.cancellations == 0 { try h.addStroke() }
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the real stroke is kept: \(h.summary)")
} catch { check(false, "cancelled touch, colour, stroke: \(error)") }

// Second review of PR #384, finding 2: a finger stroke is cancelled (a second finger starts a pan), the Whiteboard
// pans from origin 100 to 140, and a stroke is drawn at screen x = 150. It is stored in the new camera: x = 10.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.cancelled()
  await wait(140)
  h.pan(to: panned)
  await wait(60)
  h.begin()
  h.addStroke(atScreenX: 150)
  h.end()
  await wait(700)
  check(h.storedX == [10], "the stroke is stored in the panned camera: \(h.storedX)")
}

// MARK: Projection, leaving the screen

// Second review of PR #384, finding 5: a canvas draws only once it has a projection. Should PencilKit still report a
// stroke before then, the canvas does not stay busy (the view projects only a quiet canvas), and the stroke is kept
// once the projection arrives.
do {
  let canvas = InkCanvas(frame: .zero)
  canvas.currentTool = InkToolState()
  var commits = 0
  canvas.onEdit = { _ in commits += 1 }
  check(!canvas.isDrawingEnabled, "no drawing before the first projection")
  canvas.delegate?.canvasViewDidBeginUsingTool(canvas)
  canvas.drawing.strokes.append(try camera.project(item("early", 30))[0])
  canvas.delegate?.canvasViewDidEndUsingTool(canvas)
  await wait(800)
  check(!canvas.busy, "the canvas is not left busy without a projection")
  try canvas.project([], space: camera)
  check(canvas.isDrawingEnabled, "drawing is enabled by the first projection")
  await wait(50)
  check(commits == 1, "the early stroke is kept once: \(commits)")
  check(!canvas.busy, "quiet afterwards")
  canvas.drawingAllowed = false
  check(!canvas.isDrawingEnabled, "the view can still turn drawing off")
} catch { check(false, "before the first projection: \(error)") }

// A remote change waits for a quiet canvas: a projection asked for while a stroke is on its way is applied once it
// arrived, with the stroke.
do {
  let h = Harness(inputs, tool: .pen)
  h.begin()
  h.end()
  h.items = [inputs[1]]
  try h.canvas.project(h.items, space: camera)
  check(h.canvas.busy, "still waiting for the stroke")
  h.addStroke(atScreenX: 150)
  await wait(30)
  check(h.summary == ["stroke:append"] && h.storedX == [50], "the stroke is kept: \(h.summary) \(h.storedX)")
  check(h.items.count == 2 && h.items[0].id == "b", "the view's items: the remote change and the stroke: \(ids(h.items))")
  check(!h.canvas.busy, "quiet afterwards")
} catch { check(false, "projection while a stroke arrives: \(error)") }

// Leaving the screen commits what is finished at once, before the harvest that was scheduled: a finished erase and a
// stroke that arrived.
do {
  let h = Harness(inputs, tool: .eraser)
  h.begin()
  h.eraseFirst()
  h.end()
  h.canvas.flushPendingEdits()
  check(h.summary == ["erase:a"], "the erase is committed at once: \(h.summary)")
  await wait(50)
  check(h.summary == ["erase:a"], "and only once: \(h.summary)")
  let p = Harness([], tool: .pen)
  p.begin()
  try p.addStroke()
  p.end()
  p.canvas.flushPendingEdits()
  check(p.summary == ["stroke:append"], "the stroke is committed at once: \(p.summary)")
  await wait(50)
  check(p.summary == ["stroke:append"], "and only once: \(p.summary)")
} catch { check(false, "flush: \(error)") }

// MARK: No flash: PencilKit draws the committed ink, and the drawing is never replaced with a copy of itself

// A pen stroke stays in the drawing as PencilKit drew it: committing it replaces nothing, so the stroke looks the same
// before and after the Pencil lifts. Projecting the same items again (JavaScript's acknowledgement, a layout pass)
// replaces nothing either.
do {
  let h = Harness(inputs, tool: .pen)
  let before = h.replacements
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the stroke is committed: \(h.summary)")
  check(h.replacements == before, "committing a stroke does not replace the drawing: \(h.replacements - before)")
  check(h.canvas.drawing.strokes.count == 3 && h.canvas.drawing.strokes[2].path.points[0].location.x == 300,
        "the stroke PencilKit drew is still the one shown")
  h.pan(to: camera)
  try h.canvas.project(h.items, space: camera)
  await wait(20)
  check(h.replacements == before, "projecting the same items again replaces nothing: \(h.replacements - before)")
  check(!h.canvas.busy, "quiet afterwards")
} catch { check(false, "no reset after commit: \(error)") }

// The same on a PDF page, with the highlighter.
do {
  let h = Harness([annotation("a", 0.1)], tool: .highlighter, space: page)
  let before = h.replacements
  h.begin()
  h.canvas.drawing.strokes += try page.project(annotation("x", 0.5))
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the highlighter stroke is committed: \(h.summary)")
  check(h.replacements == before, "committing it does not replace the drawing: \(h.replacements - before)")
  check(h.canvas.drawing.strokes.count == 2, "both strokes show")
} catch { check(false, "no reset after a PDF commit: \(error)") }

// Another camera moves the strokes PencilKit drew by a transform, the captured stroke included, in one replacement.
do {
  let h = Harness(inputs, tool: .pen)
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  let before = h.replacements
  h.pan(to: panned)
  await wait(20)
  check(h.replacements == before + 1, "one replacement for the new camera: \(h.replacements - before)")
  check(h.shown == [150, 200, 40], "every stroke moved 40 points: \(h.shown)")
  check(h.canvas.drawing.strokes[2].path.points[0].location.x == 300, "the captured stroke is moved, not rebuilt")
  h.pan(to: .surface(scale: 2, origin: CGPoint(x: 100, y: 100)))
  await wait(20)
  let zoomed = h.canvas.drawing.strokes.map(\.transform)
  check(zoomed.allSatisfy { $0.a == 2 && $0.d == 2 }, "zoom scales the strokes: \(zoomed.map(\.a))")
  check(abs(zoomed[0].tx - 120) < 1e-9 && abs(zoomed[2].tx + 100) < 1e-9, "around the new origin: \(zoomed.map(\.tx))")
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  check(h.storedX.last == 100, "a stroke after the zoom is stored in the zoomed camera: \(h.storedX)")
} catch { check(false, "camera moves: \(error)") }

// An undo (the view's items without the stroke) and a remote change replace the drawing once each; an erase whose result
// the drawing already shows replaces nothing.
do {
  let h = Harness(inputs, tool: .pen)
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  var before = h.replacements
  h.items = inputs
  try h.canvas.project(h.items, space: camera)
  await wait(20)
  check(h.replacements == before + 1 && h.shown == [110, 160], "undo shows the items without the stroke: \(h.shown)")
  before = h.replacements
  h.items = [inputs[0], inputs[1], item("remote", 90)]
  try h.canvas.project(h.items, space: camera)
  await wait(20)
  check(h.replacements == before + 1 && h.shown == [110, 160, 190], "a remote stroke is added: \(h.shown)")
  before = h.replacements
  h.canvas.currentTool = InkToolState(mode: .eraser)
  await wait(20)
  h.begin()
  h.eraseFirst()
  h.end()
  await wait(50)
  check(h.summary.last == "erase:a", "A is erased: \(h.summary)")
  check(h.replacements == before, "the erase result is already shown: \(h.replacements - before)")
  check(h.shown == [160, 190], "B and the remote stroke show: \(h.shown)")
} catch { check(false, "undo, remote, erase: \(error)") }

// A captured stroke the eraser could not address through PencilKit's stroke (its stored points are not the stroke's
// points one for one) is shown as projected from the stored item.
do {
  let h = Harness([], tool: .pen)
  let before = h.replacements
  h.begin()
  h.canvas.drawing.strokes.append(PKStroke(path: PKStrokePath(points: [PKStrokePoint(location: CGPoint(x: 150, y: 100)), PKStrokePoint(location: CGPoint(x: 160, y: 100))], creationDate: Date())))
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the stroke is committed: \(h.summary)")
  check(h.replacements == before + 1 && h.canvas.drawing.strokes.count == 1 && h.canvas.drawing.strokes[0].path.count == 1,
        "shown as stored: \(h.replacements - before)")
}

// PencilKit lays its tiles out for a new size only when given a drawing unlike the one it has (without, the next stroke
// vanished once committed): a canvas given its first size or a new one is given another drawing first, even when its
// drawing already shows the ink, and also when it was projected before its first layout. PencilKit lays the canvas out
// as its drawing is set; that layout starts no replacement inside the one under way.
do {
  let h = Harness([], tool: .pen)
  check(h.replacements == 1 && h.canvas.drawingsGiven == [1, 0], "the first size, before any layout: \(h.canvas.drawingsGiven)")
  h.canvas.layoutsWhenDrawn = true
  h.canvas.layoutSubviews()
  check(h.replacements == 1, "the same size again replaces nothing: \(h.replacements)")
  h.canvas.bounds.size = CGSize(width: 800, height: 1000)
  h.canvas.layoutSubviews()
  check(h.replacements == 2 && h.canvas.drawingsGiven == [1, 0, 1, 0], "a new size, once: \(h.canvas.drawingsGiven)")
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"], "the blank drawing is never committed: \(h.summary)")
  h.canvas.bounds.size = CGSize(width: 1000, height: 1000)
  h.canvas.layoutSubviews()
  check(h.replacements == 3 && h.canvas.drawingsGiven.suffix(2) == [1, 1] && h.canvas.drawing.strokes.count == 1,
        "with ink on it too: \(h.canvas.drawingsGiven)")
  check(h.summary == ["stroke:append"], "and nothing is committed: \(h.summary)")
  // A canvas that only moved, its size rounded differently (a PDF canvas following a scroll), keeps its drawing.
  h.canvas.bounds.size = CGSize(width: 1000.000000000001, height: 999.999999999999)
  h.canvas.layoutSubviews()
  check(h.replacements == 3, "a size off by rounding replaces nothing: \(h.replacements)")
}

// A moment after a committed stroke the canvas scrolls by a point and back, laid out each time: PencilKit now and then
// left the tiles under the stroke undrawn. Not while the next stroke is being drawn.
do {
  let h = Harness(inputs, tool: .pen)
  let before = h.canvas.layoutRequests
  h.begin()
  h.addStroke(atScreenX: 300)
  h.end()
  await wait(50)
  check(h.summary == ["stroke:append"] && h.canvas.layoutRequests == before, "committed, not laid out yet: \(h.summary)")
  await wait(400)
  check(h.canvas.layoutRequests == before + 2 && h.canvas.bounds.origin == .zero,
        "scrolled and back: \(h.canvas.layoutRequests - before), \(h.canvas.bounds.origin)")
  h.begin()
  h.addStroke(atScreenX: 320)
  h.end()
  await wait(50)
  h.begin()
  await wait(400)
  check(h.canvas.layoutRequests == before + 2, "not during a stroke: \(h.canvas.layoutRequests - before)")
  h.addStroke(atScreenX: 340)
  h.end()
  await wait(400)
  check(h.canvas.layoutRequests == before + 4 && h.summary.count == 3, "after it: \(h.canvas.layoutRequests - before), \(h.summary)")
}

func ids(_ items: [InkItem]) -> [String] { items.map(\.id) }

// MARK: Second review of PR #399, finding 1: a stroke keeps the tool, colour, width and camera of its own gesture

let yellow = InkToolState(mode: .highlighter, color: "yellow", width: 16, fileColors: true)
let bluePen = InkToolState(color: "#2563eb", width: 2)

// The reviewer's sequence: a yellow File highlight lifts, a blue pen gesture begins, then PencilKit publishes the
// (transparent) highlight stroke. It is saved as a yellow highlight, and the pen stroke as a blue pen stroke.
do {
  let h = Harness([], tool: .pen, space: page)
  h.canvas.currentTool = yellow
  await wait(20)
  h.begin()
  h.end()
  h.canvas.currentTool = bluePen
  await wait(20)
  h.begin()
  check(h.canvas.tool.ink.color == "#2563eb", "the pen reached PencilKit before the next gesture")
  h.canvas.drawing.strokes += h.drawn(try page.project(annotation("h", 0.1)), by: 0)
  await wait(20)
  h.end()
  h.canvas.drawing.strokes += h.drawn(try page.project(annotation("p", 0.5)), by: 1)
  await wait(50)
  check(h.storedFile == ["highlighter yellow 0.016", "pen #2563eb 0.002"], "each stroke with its own tool: \(h.storedFile)")
  check(!h.canvas.busy, "quiet afterwards")
} catch { check(false, "late highlight: \(error)") }

// Two quick strokes with different tools, both published after both lifted, in order and in reverse order; on a
// Whiteboard too (a translucent highlighter and a pen, no bands).
for reversed in [false, true] {
  do {
    let h = Harness([], tool: .pen, space: page)
    h.canvas.currentTool = yellow
    h.begin()
    h.end()
    await wait(15)
    h.canvas.currentTool = bluePen
    h.begin()
    h.end()
    let strokes = [h.drawn(try page.project(annotation("h", 0.1)), by: 0), h.drawn(try page.project(annotation("p", 0.5)), by: 1)]
    for stroke in reversed ? strokes.reversed() : strokes { h.canvas.drawing.strokes += stroke }
    await wait(50)
    let expected = ["highlighter yellow 0.016", "pen #2563eb 0.002"]
    check(h.storedFile == (reversed ? expected.reversed() : expected), "reversed \(reversed): each with its tool: \(h.storedFile)")
  } catch { check(false, "two late strokes: \(error)") }
  let board = Harness([], tool: .pen)
  board.canvas.currentTool = InkToolState(mode: .highlighter, color: "#facc15", width: 12)
  board.begin()
  board.end()
  await wait(15)
  board.canvas.currentTool = bluePen
  board.begin()
  board.end()
  let order = reversed ? [1, 0] : [0, 1]
  for gesture in order { board.addStroke(atScreenX: 150, by: gesture) }
  await wait(50)
  let packed = board.commits.flatMap(\.edits).flatMap(\.items).compactMap { $0.payload.flatMap { try? InkCodec.decodeBase64($0.data) } }
  let inks = packed.map { "\($0.ink) \($0.color)" }
  let expected = ["highlighter #facc15ff", "pen #2563ebff"]
  check(inks == (reversed ? expected.reversed() : expected), "Whiteboard, reversed \(reversed): \(inks)")
}

// The same tool for both, the camera changed between them (a deferred projection: the view moved while a stroke was on
// its way): each stroke in the camera its gesture began in, whichever is published first.
for reversed in [false, true] {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  h.pan(to: panned)
  await wait(15)
  h.begin()
  h.end()
  for gesture in reversed ? [1, 0] : [0, 1] { h.addStroke(atScreenX: 150, by: gesture) }
  await wait(700)
  check(h.storedX == (reversed ? [10, 50] : [50, 10]), "reversed \(reversed): each in its own camera: \(h.storedX)")
}

// A tool, colour or width change with no new gesture before the late publish.
do {
  let h = Harness([], tool: .pen, space: page)
  h.canvas.currentTool = yellow
  h.begin()
  h.end()
  h.canvas.currentTool = InkToolState(color: "#ff0000", width: 2)
  h.canvas.currentTool = InkToolState(mode: .highlighter, color: "green", width: 30, fileColors: true)
  await wait(30)
  h.canvas.drawing.strokes += h.drawn(try page.project(annotation("h", 0.1)), by: 0)
  await wait(50)
  check(h.storedFile == ["highlighter yellow 0.016"], "the gesture's tool, colour and width: \(h.storedFile)")
} catch { check(false, "tool change before a late stroke: \(error)") }

// A stroke published after the canvas was laid out again: given up (600 ms), the canvas quiet, the view zoomed and
// projected (the drawing replaced), then the stroke drawn at screen x = 150 in the old camera arrives. It is stored in
// its gesture's camera (x = 50, not 10), and shown where it was drawn, in the new camera.
do {
  let h = Harness([], tool: .pen)
  h.begin()
  h.end()
  await wait(650)
  check(!h.canvas.busy, "given up")
  h.pan(to: panned)
  await wait(20)
  h.addStroke(atScreenX: 150)
  await wait(50)
  check(h.storedX == [50], "stored in its gesture's camera: \(h.storedX)")
  let shown = h.canvas.drawing.strokes.last.map { Double($0.path.points[0].location.x + $0.transform.tx) }
  check(shown == 190, "shown where it was drawn, in the new camera: \(String(describing: shown))")
  check(!h.canvas.busy, "quiet afterwards")
}

// The same on a PDF page zoomed 2× between lift and publish: the stroke drawn at page point (0.1, 0.3) is stored there.
do {
  let h = Harness([], tool: .pen, space: page)
  h.begin()
  h.end()
  let zoomedPage = InkSpace.pdf(page: 1, space: PDFInkSpace(normalizedToCanvas: CGAffineTransform(scaleX: 1224, y: 1584)))
  h.pan(to: zoomedPage)
  let drawnStroke = PKStroke(path: PKStrokePath(points: [PKStrokePoint(location: CGPoint(x: 61.2, y: 237.6))], creationDate: Date()))
  h.canvas.drawing.strokes += h.drawn([drawnStroke])
  await wait(50)
  let stored = h.commits.flatMap(\.edits).flatMap(\.items).first?.anchor?.strokes.first?.points.first
  check(stored.map { abs($0[0] - 0.1) < 1e-9 && abs($0[1] - 0.3) < 1e-9 } == true, "stored where it was drawn on the page: \(String(describing: stored))")
} catch { check(false, "PDF zoom before a late stroke: \(error)") }

// MARK: Second review of PR #399, finding 2: a band stays until PencilKit has drawn its saved stroke, and goes
// whenever no saved stroke is behind it

do {
  func band(_ tool: InkToolState, _ h: Harness? = nil) async -> (Harness, InkLiveBands.Band?) {
    let h = h ?? Harness([annotation("a", 0.1)], tool: .pen, space: page)
    h.canvas.currentTool = tool
    let before = InkLiveBands.made.count
    // PencilKit's gesture begins once the touch has moved a way from where it landed.
    InkLiveBands.touch = [CGPoint(x: 40, y: 100), CGPoint(x: 100, y: 100), CGPoint(x: 160, y: 104)]
    h.recognizer.location = CGPoint(x: 160, y: 104)
    h.begin()
    h.recognizer.send(.began)
    return (h, InkLiveBands.made.count > before ? InkLiveBands.made.last : nil)
  }
  func publish(_ h: Harness, by gesture: Int? = nil) {
    h.canvas.drawing.strokes += h.drawn([PKStroke(path: PKStrokePath(points: [
      PKStrokePoint(location: CGPoint(x: 100, y: 100)), PKStrokePoint(location: CGPoint(x: 170, y: 104)),
    ], creationDate: Date()))], by: gesture)
  }

  // Drawn: the band runs along the touch from where it landed, at the stored width (16 points of a 612-point page at
  // 100 %), from where the gesture began.
  var (h, shown) = await band(yellow)
  check(shown != nil && shown!.width == 16 && shown!.points == InkLiveBands.touch && shown!.began == CGPoint(x: 160, y: 104),
        "a File highlighter draws its band: \(String(describing: shown?.points)), \(String(describing: shown?.width))")
  // Lifted: the band stops following, and stays.
  InkLiveBands.touch.append(CGPoint(x: 170, y: 104))
  h.end()
  check(shown?.shown == true && shown?.following == false && shown?.points.last == CGPoint(x: 170, y: 104), "the band stays as the finger lifts")
  // Its stroke is saved: the band takes the saved stroke's shape and stays while the drawing is replaced with the
  // committed stroke, and after, until PencilKit has drawn it. The cover is not needed for it.
  var shownWhenReplaced = [Bool]()
  h.canvas.onWillReplaceDrawing = { shownWhenReplaced.append(shown?.shown ?? false) }
  publish(h)
  check(shown?.shown == true, "the band stays while the stroke is committed")
  await wait(50)
  check(h.commits.count == 1 && shown?.saved?.first?.tool == .highlighter && shown?.saved?.first?.color == "yellow",
        "the band has the saved stroke's shape: \(String(describing: shown?.saved))")
  check(shownWhenReplaced == [true] && shown?.handedOff == true && shown?.shown == true,
        "the drawing is replaced and the band stays until PencilKit has drawn it: \(shownWhenReplaced)")
  await wait(400)
  check(shown?.shown == true, "however long PencilKit takes")
  h.rendered()
  check(shown?.shown == false, "drawn: the committed stroke takes the band's place")

  // Two highlights in quick succession: each band waits for its own stroke.
  (h, shown) = await band(yellow)
  h.end()
  let first = shown
  (h, shown) = await band(InkToolState(mode: .highlighter, color: "green", width: 16, fileColors: true), h)
  publish(h, by: h.gestures.count - 2)
  await wait(20)
  check(first?.saved?.first?.color == "yellow" && shown?.following == true && shown?.saved == nil, "the first band takes the first stroke")
  h.end()
  publish(h)
  await wait(50)
  check(shown?.saved?.first?.color == "green" && first?.shown == true && shown?.shown == true, "the second its own; both wait to be drawn")
  h.rendered()
  check(first?.shown == false && shown?.shown == false, "both go once drawn")

  // Cancelled while drawing (a palm, a system gesture, a second finger turning it into a pinch: StudySurfaceView and
  // StudyPDFView cancel it), and cancelled after PencilKit ended it: PencilKit drops the stroke, so the band goes at once.
  (h, shown) = await band(yellow)
  h.cancelled()
  check(shown?.shown == false, "a band cancelled while drawing goes")
  (h, shown) = await band(yellow)
  h.end()
  h.recognizer.send(.cancelled)
  check(shown?.shown == false, "a band cancelled after its end goes")
  (h, shown) = await band(yellow)
  h.cancelled(endFirst: true)
  check(shown?.shown == false, "a band cancelled after PencilKit's end callback goes")
  // A cancel after the stroke was saved keeps the band until that stroke is drawn.
  (h, shown) = await band(yellow)
  h.end()
  publish(h)
  await wait(50)
  h.recognizer.send(.cancelled)
  check(shown?.shown == true && h.commits.count == 1, "a saved stroke keeps its band")
  h.rendered()
  check(shown?.shown == false, "until it is drawn")

  // No stroke came: the band goes once the canvas stops waiting for one.
  (h, shown) = await band(yellow)
  h.end()
  check(shown?.shown == true, "the band waits for its stroke")
  await wait(700)
  check(shown?.shown == false && h.commits.isEmpty, "a band whose stroke never came goes")

  // A tool change keeps a band waiting for its stroke, which then hands over as usual.
  (h, shown) = await band(yellow)
  h.end()
  h.canvas.currentTool = bluePen
  check(shown?.shown == true, "a tool change keeps a waiting band")
  publish(h)
  await wait(50)
  check(shown?.handedOff == true && shown?.shown == true && h.storedFile == ["highlighter yellow 0.016"], "its stroke is saved with its tool")
  h.rendered()
  check(shown?.shown == false, "and drawn")

  // The app goes to the background, or the canvas leaves the screen (a PDF page scrolled away): every band goes, and
  // the drawing shows the committed strokes once back.
  for leave in ["background", "teardown"] {
    (h, shown) = await band(yellow)
    h.end()
    // The next gesture begins a stroke's length and a lift later.
    await wait(20)
    let open = await band(yellow, h).1
    // The first stroke arrives while the next gesture is drawn: saved, its band waiting for the drawing to hold it.
    publish(h, by: h.gestures.count - 2)
    await wait(20)
    check(shown?.saved != nil && shown?.handedOff == false && shown?.shown == true && open?.shown == true,
          "\(leave): a saved band and an open one")
    let replaced = h.replacements
    if leave == "background" {
      NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
    } else {
      h.canvas.willMove(toWindow: nil)
    }
    check(shown?.shown == false && open?.shown == false, "\(leave): no band stays")
    h.cancelled()
    await wait(50)
    if leave == "teardown" { h.canvas.didMoveToWindow() }
    check(h.replacements > replaced, "\(leave): the drawing shows the committed stroke again: \(h.replacements - replaced)")
  }

  // A stroke published after the canvas was laid out in another camera: saved in its own, but its band, drawn in the old
  // one, goes rather than stand somewhere else.
  (h, shown) = await band(yellow)
  h.end()
  h.pan(to: .pdf(page: 1, space: PDFInkSpace(normalizedToCanvas: CGAffineTransform(scaleX: 1224, y: 1584))))
  publish(h)
  await wait(50)
  check(h.commits.count == 1 && shown?.shown == false, "a band in a camera the canvas left goes")

  // The pen, and a Notebook's or Whiteboard's highlighter (stored with each point's width), draw no band.
  for tool in [InkToolState(mode: .pen, width: 2, fileColors: true), InkToolState(mode: .highlighter, width: 16)] {
    let (_, none) = await band(tool)
    check(none == nil, "\(tool.mode) with File colours \(tool.fileColors) draws no band")
  }
}

// MARK: Second review of PR #399, finding 3: a bitmap erase never shrinks or deletes a dot it did not clearly cover

// What PencilKit left of a 12-point dot after a 30-point bitmap eraser gesture (iPadOS 26.5 simulator,
// `fixedWidthBitmap`): removed when the eraser went through its middle; kept with a mask and no path range when it went
// over its lower half, and when it passed 3 points clear of it (the dot still shows whole); untouched when far from it.
enum DotErase { case removed, maskedWithoutRange, untouched }
let measuredDotErases: [(String, DotErase)] = [("through its middle", .removed), ("over its lower half", .maskedWithoutRange),
                                                ("3 points clear of it", .maskedWithoutRange), ("far from it", .untouched)]
for (name, outcome) in measuredDotErases {
  let fileDot = InkItem(id: "dot", anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [
    FileInkStroke(tool: .pen, color: "#2563eb", width: 0.02, points: [[0.5, 0.5, 0.5, 0]]),
  ]), color: "blue")
  let packedDot = InkItem(id: "dot", payload: .init(data: sample, transform: [1, 0, 0, 1, 40, 0]))
  for (kind, item, space) in [("File", fileDot, page), ("Notebook", packedDot, camera)] {
    let h = Harness([item, kind == "File" ? annotation("b", 0.1) : inputs[1]], tool: .pixelEraser, space: space)
    let replaced = h.replacements
    h.begin()
    switch outcome {
    case .removed: h.eraseFirst()
    case .maskedWithoutRange:
      h.canvas.drawing.strokes[0].mask = PKStrokeMask(cgPath: 7)
      h.canvas.drawing.strokes[0].maskedPathRanges = []
    case .untouched: break
    }
    h.end()
    await wait(50)
    switch outcome {
    case .removed:
      check(h.summary == ["erase:dot"] && !ids(h.items).contains("dot"), "\(kind), \(name): the dot is erased: \(h.summary)")
    case .maskedWithoutRange:
      check(h.commits.isEmpty && h.items.first == item, "\(kind), \(name): the dot is kept, unchanged: \(h.summary)")
      check(h.replacements == replaced + 1 && h.canvas.drawing.strokes.first?.mask == nil, "\(kind), \(name): and shown whole again")
    case .untouched:
      check(h.commits.isEmpty && h.replacements == replaced, "\(kind), \(name): nothing changes: \(h.summary)")
    }
  }
}
// Out-of-order and overlapping ranges of a line's copies: one piece per visible run, none twice.
do {
  let line = InkItem(id: "line", anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [
    FileInkStroke(tool: .pen, color: "#2563eb", width: 0.004, points: (0...10).map { [0.1 + Double($0) * 0.05, 0.3, 0.5, Double($0 * 10)] }),
  ]), color: "blue")
  let h = Harness([line], tool: .pixelEraser, space: page)
  h.begin()
  var right = h.canvas.drawing.strokes[0], left = right
  right.mask = PKStrokeMask(cgPath: 1)
  right.maskedPathRanges = [8...10, 6...7]
  left.mask = PKStrokeMask(cgPath: 2)
  left.maskedPathRanges = [0...2, 1.5...3, 6.5...7]
  h.canvas.drawing.strokes = [right, left]
  h.end()
  await wait(50)
  let pieces = h.items.first?.anchor?.strokes.map { [$0.points.first![0], $0.points.last![0]] } ?? []
  let expected: [[Double]] = [[0.1, 0.25], [0.4, 0.45], [0.5, 0.6]]
  check(pieces.count == 3 && zip(pieces, expected).allSatisfy { abs($0[0] - $1[0]) < 1e-9 && abs($0[1] - $1[1]) < 1e-9 },
        "sorted, merged pieces: \(pieces)")
}

// MARK: Canvas size (PencilKit drops committed strokes on a canvas of more than about 4096² pixels)

do {
  let screen = CGRect(x: 0, y: 0, width: 834, height: 1210)
  func pixels(_ r: CGRect, _ scale: CGFloat = 2) -> CGFloat { r.width * r.height * scale * scale }
  func fits(_ r: CGRect, _ scale: CGFloat = 2) -> Bool {
    pixels(r, scale) <= InkCanvas.pixelBudget * 1.0001 && max(r.width, r.height) * scale <= InkCanvas.pixelSide * 1.0001
  }
  // A sheet within the budget is covered whole.
  let sheet = CGRect(x: 0, y: 40, width: 834, height: 1179)
  check(InkCanvas.region(around: screen, within: sheet, pixelsPerPoint: 2) == .init(frame: sheet, scale: 1), "a fitted sheet is one canvas")
  // A board: the screen and an even margin around it, within the budget.
  let board = InkCanvas.region(around: screen, within: nil, pixelsPerPoint: 2)?.frame ?? .null
  check(board.contains(screen) && fits(board), "a board's canvas holds the screen within the budget: \(board)")
  check(abs(board.midX - screen.midX) < 0.01 && abs(board.midY - screen.midY) < 0.01, "around the screen")
  check(pixels(board) > InkCanvas.pixelBudget * 0.9 || max(board.width, board.height) * 2 > InkCanvas.pixelSide * 0.99, "uses the budget")
  // A Notebook at 4×: what is on screen of the sheet and a margin, on the sheet; moved inside it at its edge.
  let zoomed = CGRect(x: -100, y: -2000, width: 3336, height: 4716)
  let near = InkCanvas.region(around: screen, within: zoomed, pixelsPerPoint: 2)?.frame ?? .null
  check(near.contains(screen) && zoomed.contains(near) && fits(near), "a zoomed sheet's canvas: \(near)")
  let edge = CGRect(x: 0, y: 0, width: 3336, height: 4716)
  let corner = InkCanvas.region(around: screen, within: edge, pixelsPerPoint: 2)?.frame ?? .null
  check(corner.origin == .zero && corner.contains(screen) && fits(corner), "moved inside the sheet at its corner: \(corner)")
  // A deep PDF zoom: page points at 11 pixels each.
  let page = CGRect(x: 0, y: 0, width: 600, height: 780), seen = CGRect(x: 250, y: 300, width: 76, height: 110)
  let deep = InkCanvas.region(around: seen, within: page, pixelsPerPoint: 11)?.frame ?? .null
  check(deep.contains(seen) && page.contains(deep) && fits(deep, 11), "a deep zoom's canvas: \(deep)")
  // What is visible alone past the budget (a window on a large external display: 2,400 × 1,800 points at 2× is 17.28
  // million pixels) is covered whole, at the scale that brings it within the budget, rather than cut.
  let huge = CGRect(x: 0, y: 0, width: 2400, height: 1800)
  check(pixels(huge) == 17_280_000, "the reviewer's window")
  for content in [nil, CGRect(x: -500, y: -9000, width: 3400, height: 20000)] as [CGRect?] {
    let wide = InkCanvas.region(around: huge, within: content, pixelsPerPoint: 2)
    check(wide?.frame == huge, "all of what is visible: \(String(describing: wide))")
    let s = wide?.scale ?? 1
    check(s < 1 && fits(huge, 2 * s), "within the budget at \(s): \(pixels(huge, 2 * s)) pixels")
    check(pixels(huge, 2 * s) > InkCanvas.pixelBudget * 0.99 || max(huge.width, huge.height) * 2 * s > InkCanvas.pixelSide * 0.99,
          "as sharp as the budget allows")
  }
  // Long and thin: past the side limit only.
  let strip = CGRect(x: 0, y: 0, width: 2600, height: 300)
  let thin = InkCanvas.region(around: strip, within: nil, pixelsPerPoint: 2)
  check(thin?.frame == strip && abs((thin?.scale ?? 1) * 2600 * 2 - InkCanvas.pixelSide) < 0.01, "a long strip: \(String(describing: thin))")
  // Every region it gives, for any visible part, content and pixel density, covers what is visible within the budget.
  var random = SystemRandomNumberGenerator()
  for _ in 0..<2000 {
    func value(_ range: ClosedRange<CGFloat>) -> CGFloat { CGFloat.random(in: range, using: &random) }
    let visible = CGRect(x: value(-3000...3000), y: value(-3000...3000), width: value(1...4000), height: value(1...4000))
    let content: CGRect? = Bool.random(using: &random) ? nil
      : CGRect(x: value(-4000...2000), y: value(-4000...2000), width: value(1...9000), height: value(1...9000))
    let density = [1, 2, 3, 11, 16, value(0.5...24)].randomElement(using: &random)!
    guard let r = InkCanvas.region(around: visible, within: content, pixelsPerPoint: density) else {
      let seen = content.map { visible.intersection($0) } ?? visible
      check(seen.isNull || seen.width <= 0 || seen.height <= 0, "only nothing visible waits: \(visible) \(String(describing: content))")
      continue
    }
    let seen = content.map { visible.intersection($0) } ?? visible
    let covered = r.frame.insetBy(dx: -0.001, dy: -0.001).contains(seen)
    let inside = content.map { $0.insetBy(dx: -0.001, dy: -0.001).contains(r.frame) } ?? true
    check(covered && inside && r.scale > 0 && r.scale <= 1 && fits(r.frame, max(1, density) * r.scale),
          "within the budget: \(visible) in \(String(describing: content)) at \(density) → \(r)")
  }
  // A Letter page zoomed 8× on a 2× screen (16 pixels a point: 124 million for the page) scrolled off screen: no
  // canvas at all until some of the page is visible, rather than the whole page past the budget. A page within the
  // budget waits too; a page a sliver of which shows gets a canvas within the budget.
  let letter = CGRect(x: 0, y: 0, width: 612, height: 792)
  check(pixels(letter, 16) > 100_000_000, "the zoomed page is far past the budget")
  for offscreen in [CGRect(x: 0, y: 800, width: 104, height: 151), CGRect(x: -200, y: -300, width: 104, height: 151),
                    CGRect(x: 612, y: 0, width: 104, height: 151), CGRect(x: 0, y: 792, width: 104, height: 0), .null, .zero,
                    CGRect(x: 0, y: CGFloat.nan, width: 104, height: 151)] {
    check(InkCanvas.region(around: offscreen, within: letter, pixelsPerPoint: 16) == nil, "an off-screen page waits: \(offscreen)")
    let away = offscreen.isNull ? offscreen : offscreen.offsetBy(dx: 0, dy: offscreen.minY >= 792 ? 1179 : -1179)
    check(InkCanvas.region(around: away, within: sheet, pixelsPerPoint: 2) == nil, "an off-screen sheet waits: \(away)")
  }
  for sliver in [CGRect(x: 0, y: 791, width: 104, height: 151), CGRect(x: 611.5, y: 400, width: 104, height: 151),
                 CGRect(x: -100, y: -150, width: 101, height: 151)] {
    let region = InkCanvas.region(around: sliver, within: letter, pixelsPerPoint: 16)?.frame ?? .null
    check(!region.isNull && letter.contains(region) && region.contains(sliver.intersection(letter)) && fits(region, 16),
          "a sliver of the page gets a canvas within the budget: \(sliver) → \(region)")
  }
}

if failures == 0 { print("all checks passed") } else { exit(1) }
