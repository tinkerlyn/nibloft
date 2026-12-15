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

  init(_ items: [InkItem], tool: InkToolState.Mode, space: InkSpace = camera) {
    self.items = items
    self.space = space
    canvas.rendersPortableInk = true
    canvas.currentTool = InkToolState(mode: tool)
    canvas.onError = { print("ink error", $0) }
    canvas.onEdit = { [unowned self] commit in
      self.commits.append(commit)
      self.items = try applyInkEdits(commit.edits, to: self.items)
    }
    canvas.onReproject = { [unowned self] in try? self.canvas.project(self.items, space: self.space) }
    try? canvas.project(items, space: space)
  }

  /// The view's camera moved: it projects its items again.
  func pan(to space: InkSpace) {
    self.space = space
    try? canvas.project(items, space: space)
  }

  var recognizer: UIGestureRecognizer { canvas.drawingGestureRecognizer }

  func begin() {
    recognizer.numberOfTouches = 1
    recognizer.state = .began
    canvas.delegate?.canvasViewDidBeginUsingTool(canvas)
  }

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

  /// PencilKit adds a finished stroke drawn at screen point (x, 100), as a new stroke has no transform.
  func addStroke(atScreenX x: CGFloat) {
    canvas.drawing.strokes.append(PKStroke(path: PKStrokePath(points: [PKStrokePoint(location: CGPoint(x: x, y: 100))], creationDate: Date())))
  }

  /// Where each captured stroke starts, in content units.
  var storedX: [Double] {
    commits.filter { $0.kind == .stroke }.flatMap(\.edits).flatMap(\.items).compactMap { item in
      item.payload.flatMap { try? InkCodec.decodeBase64($0.data).points.first?.x }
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
  var pending: (x: CGFloat, count: Int)?
  for n in 0..<300 {
    if n % 41 == 17 {
      // The view pans only a quiet canvas (StudySurfaceView.gestureRecognizerShouldBegin).
      if let stroke = pending { h.addStroke(atScreenX: stroke.x); pending = nil }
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
      h.addStroke(atScreenX: stroke.x)
    }
    h.end()
    pending = (x, h.canvas.drawing.strokes.count)
    if n % 7 == 3 { h.canvas.currentTool = InkToolState(color: n % 2 == 0 ? "#ff0000" : "#0000ff") }
    if n % 11 == 5 {
      // A touch PencilKit cancels.
      h.begin()
      h.cancelled()
    }
    if n % 3 == 0 { await wait(1) }
  }
  if let stroke = pending { h.addStroke(atScreenX: stroke.x) }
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
  h.canvas.drawing.strokes += try page.project(annotation("x", 0.1))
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
  check(h.canvas.tool == .eraser && h.canvas.drawing.strokes.count == 2, "the eraser is shown with the native projection")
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
  check(h.canvas.drawing.strokes.isEmpty, "the pen shows the portable ink, not the native projection")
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
  check(h.canvas.drawing.strokes.isEmpty, "the pen shows the portable ink")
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
  check(h.canvas.tool == .pen, "PencilKit has the selected pen at the next gesture, not the eraser (\(h.canvas.tool))")
  check(h.recognizer.cancellations == 0, "the pen gesture is not refused")
  if h.canvas.tool == .eraser { h.eraseFirst() } else { try h.addStroke() }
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
  check(h.canvas.tool == .pen, "PencilKit has the pen (\(h.canvas.tool))")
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
  check(h.canvas.tool == .eraser, "the eraser reaches PencilKit once the stroke arrived (\(h.canvas.tool))")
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
  canvas.rendersPortableInk = true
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

func ids(_ items: [InkItem]) -> [String] { items.map(\.id) }

if failures == 0 { print("all checks passed") } else { exit(1) }
