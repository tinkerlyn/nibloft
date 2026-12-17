import PencilKit
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// The live bands of a tool whose stroke is stored with one width: a File highlighter (`InkToolState.drawsBand`).
/// PencilKit's pen follows the Pencil's force and a finger's speed, and the stored band does not: the band grew from 3 to
/// 22 points as the finger lifted (iPadOS 26.5 simulator, the picker's marker at fit width). PencilKit's own ink for such
/// a tool is invisible; the canvas draws the band instead, at the width and in the colour it is stored with.
///
/// Each drawing gesture has its own band, which `InkCanvas` keeps with the gesture:
/// - From the gesture's begin the band follows the touch PencilKit draws with (`InkTouchTrail`), from where it landed, in
///   the shape the stored stroke will have: those points (PencilKit's stroke has the touch's precise locations), clipped
///   to the page as a captured stroke is, through PencilKit's own curve of the stroke rebuilt from them
///   (`PencilInk.rebuildFile`). Nothing moves when PencilKit's drawing of the committed stroke takes its place.
/// - When the gesture ends the band stops following; when its stroke is saved it takes the saved stroke's shape (`save`)
///   and stays until the drawing holds the committed stroke (`handOff`) and PencilKit has drawn it (`rendered`), or a
///   second at most.
/// - A band whose gesture is cancelled, whose stroke never comes or cannot be saved goes at once (`remove`).
@MainActor final class InkLiveBands {
  final class Band {
    fileprivate let layer = CAShapeLayer()
    fileprivate let width: CGFloat
    fileprivate let space: PDFInkSpace?
    fileprivate let touch: ObjectIdentifier?
    fileprivate var following = true

    fileprivate init(width: CGFloat, space: PDFInkSpace?, touch: ObjectIdentifier?) {
      self.width = width
      self.space = space
      self.touch = touch
    }
  }

  private weak var view: UIView?
  private let trail = InkTouchTrail()
  /// Bands whose stroke has not been saved: following their touch, or ended.
  private var live = [Band]()
  /// Bands whose stroke is saved, until the drawing holds it.
  private var saved = [Band]()
  /// Bands whose stroke the drawing holds, until PencilKit has drawn it.
  private var handing = [Band]()
  private var handOffTimeout: DispatchWorkItem?
  private static let handOffWait = 1.0

  init(in view: UIView) {
    self.view = view
    view.addGestureRecognizer(trail)
    trail.onMove = { [weak self] in self?.follow() }
  }

  /// No band is shown.
  var isEmpty: Bool { live.isEmpty && saved.isEmpty && handing.isEmpty }

  /// A drawing gesture with a band tool began (`recognizer`, PencilKit's): its band, `width` canvas points wide, follows
  /// the touch PencilKit draws with from where it landed. Its shape is the stored stroke's on the page `space`.
  func begin(following recognizer: UIGestureRecognizer, tool: InkToolState, width: CGFloat, space: PDFInkSpace?) -> Band? {
    guard let view, width.isFinite, width > 0 else { return nil }
    let band = Band(width: width, space: space, touch: trail.touch(drawnBy: recognizer))
    band.layer.fillColor = nil
    band.layer.strokeColor = tool.displayColor.cgColor
    band.layer.lineWidth = width
    band.layer.lineCap = .round
    band.layer.lineJoin = .round
    // Above PencilKit's own views.
    band.layer.zPosition = 1
    Self.still { view.layer.addSublayer(band.layer) }
    live.append(band)
    draw(band)
    return band
  }

  /// The band's gesture ended: it keeps the shape it has.
  func end(_ band: Band) {
    guard band.following else { return }
    draw(band)
    band.following = false
  }

  /// The band's stroke is saved as `strokes` (one per run inside the page) on the page `space`: the band takes their shape
  /// and stays until PencilKit has drawn them. With nothing saved it goes.
  func save(_ band: Band, strokes: [FileInkStroke], space: PDFInkSpace) {
    guard let index = live.firstIndex(where: { $0 === band }) else { return }
    live.remove(at: index)
    band.following = false
    guard let first = strokes.first else { Self.still { band.layer.removeFromSuperlayer() }; return }
    let shape = Self.shape(of: strokes, space: space)
    Self.still {
      band.layer.lineWidth = first.width * space.pageWidth
      band.layer.path = shape
    }
    saved.append(band)
  }

  /// The drawing now holds the saved strokes: their bands go once PencilKit has drawn it (`rendered`).
  func handOff() {
    guard !saved.isEmpty else { return }
    handing += saved
    saved = []
    handOffTimeout?.cancel()
    let timeout = DispatchWorkItem { [weak self] in self?.rendered() }
    handOffTimeout = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.handOffWait, execute: timeout)
  }

  /// PencilKit has drawn what is visible.
  func rendered() {
    handOffTimeout?.cancel()
    handOffTimeout = nil
    let gone = handing
    handing = []
    Self.still { for band in gone { band.layer.removeFromSuperlayer() } }
  }

  /// Removes a band at once.
  func remove(_ band: Band) {
    live.removeAll { $0 === band }
    saved.removeAll { $0 === band }
    handing.removeAll { $0 === band }
    Self.still { band.layer.removeFromSuperlayer() }
  }

  /// Removes every band.
  func clear() {
    let gone = live + saved + handing
    live = []
    saved = []
    handing = []
    handOffTimeout?.cancel()
    handOffTimeout = nil
    Self.still { for band in gone { band.layer.removeFromSuperlayer() } }
  }

  /// Removes the bands of unsaved strokes other than `bands`.
  func retain(_ bands: [Band]) {
    for band in live where !bands.contains(where: { $0 === band }) { remove(band) }
  }

  private func follow() {
    for band in live where band.following { draw(band) }
  }

  private func draw(_ band: Band) {
    let points = trail.points(of: band.touch)
    guard !points.isEmpty else { return }
    let shape = band.space.map { Self.shape(of: points, width: band.width, space: $0) } ?? Self.midpoints(points)
    Self.still { band.layer.path = shape }
  }

  /// Canvas points as the stored stroke they become: on the page, clipped to it (`FileInkClip`), each run through
  /// PencilKit's curve of the stroke rebuilt from it.
  static func shape(of points: [CGPoint], width: CGFloat, space: PDFInkSpace) -> CGPath {
    let toPage = space.canvasToNormalized
    let samples = points.map { point -> FileInkClip.Sample in
      let page = point.applying(toPage)
      return FileInkClip.Sample(x: page.x, y: page.y, pressure: 0.5, time: 0)
    }
    let fraction = min(0.2, max(0.0001, width / space.pageWidth))
    let strokes = FileInkClip.runs(samples).map { run in
      FileInkStroke(tool: .highlighter, color: "#000000", width: fraction,
                    points: run.map { [PencilInk.clamp($0.x), PencilInk.clamp($0.y), 0.5, 0] })
    }
    return shape(of: strokes, space: space)
  }

  /// Stored strokes as PencilKit draws them rebuilt: the centre line of each, through PencilKit's curve.
  static func shape(of strokes: [FileInkStroke], space: PDFInkSpace) -> CGPath {
    let path = CGMutablePath()
    for stroke in strokes {
      let curve = PencilInk.rebuildFile(stroke, space: space).path
      guard curve.count > 0 else { continue }
      let start = curve.interpolatedLocation(at: 0)
      path.move(to: start)
      for sample in curve.interpolatedPoints(by: .distance(1)) { path.addLine(to: sample.location) }
      path.addLine(to: curve.count > 1 ? curve.interpolatedLocation(at: CGFloat(curve.count - 1)) : start)
    }
    return path
  }

  /// Without a page: round-capped curves through the middles of the segments, as the web draws a line.
  private static func midpoints(_ points: [CGPoint]) -> CGPath {
    let path = CGMutablePath()
    guard let first = points.first, let last = points.last else { return path }
    path.move(to: first)
    if points.count == 1 {
      path.addLine(to: first)
    } else {
      for index in 1..<(points.count - 1) {
        let control = points[index], next = points[index + 1]
        path.addQuadCurve(to: CGPoint(x: (control.x + next.x) / 2, y: (control.y + next.y) / 2), control: control)
      }
      path.addLine(to: last)
    }
    return path
  }

  /// Changes layers without Core Animation's implicit fades.
  private static func still(_ change: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    change()
    CATransaction.commit()
  }
}

/// Every precise location of each touch on a canvas, coalesced ones included, from the moment it lands. PencilKit's
/// drawing gesture begins only once it has told a stroke from a scroll (a finger had moved about 160 points on a PDF page,
/// iPadOS 26.5 simulator) and then draws the stroke from where its touch landed, through the touch's precise locations; a
/// band drawn from the gesture alone missed that first part until the finger lifted. Never recognizes and never holds
/// touches back from other gestures.
@MainActor final class InkTouchTrail: UIGestureRecognizer, UIGestureRecognizerDelegate {
  /// A touch moved or lifted: a trail grew.
  var onMove: (() -> Void)?
  private var trails = [ObjectIdentifier: [CGPoint]]()
  private var types = [ObjectIdentifier: UITouch.TouchType]()
  private var down = Set<ObjectIdentifier>()

  init() {
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    delegate = self
  }

  func points(of touch: ObjectIdentifier?) -> [CGPoint] { touch.flatMap { trails[$0] } ?? [] }

  /// The touch PencilKit's drawing gesture draws with: of the touches that are down and that it takes (its allowed touch
  /// types: the Pencil only when fingers do not draw), a Pencil if one is down (a palm resting beside it never), the one
  /// nearest a touch the gesture tracks.
  func touch(drawnBy recognizer: UIGestureRecognizer) -> ObjectIdentifier? {
    let allowed = Set(recognizer.allowedTouchTypes.map(\.intValue))
    var pool = down.filter { key in types[key].map { allowed.isEmpty || allowed.contains($0.rawValue) } ?? false }
    if pool.isEmpty { pool = down }
    let pencils = pool.filter { types[$0] == .pencil }
    if !pencils.isEmpty { pool = pencils }
    let tracked = (0..<recognizer.numberOfTouches).map { recognizer.location(ofTouch: $0, in: view) } + [recognizer.location(in: view)]
    func distance(_ key: ObjectIdentifier) -> CGFloat {
      guard let last = trails[key]?.last else { return .infinity }
      return tracked.map { hypot($0.x - last.x, $0.y - last.y) }.min() ?? .infinity
    }
    return pool.min { distance($0) < distance($1) }
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    // The trails of touches that lifted are no longer needed: their bands ended.
    trails = trails.filter { down.contains($0.key) }
    types = types.filter { down.contains($0.key) }
    for touch in touches {
      let key = ObjectIdentifier(touch)
      down.insert(key)
      types[key] = touch.type
      trails[key] = [touch.preciseLocation(in: view)]
    }
    onMove?()
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    record(touches, event)
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    record(touches, event)
    lift(touches)
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    lift(touches)
  }

  private func record(_ touches: Set<UITouch>, _ event: UIEvent) {
    for touch in touches {
      let key = ObjectIdentifier(touch)
      guard var trail = trails[key] else { continue }
      for sample in event.coalescedTouches(for: touch) ?? [touch] {
        let point = sample.preciseLocation(in: view)
        if point.x.isFinite, point.y.isFinite, point != trail.last { trail.append(point) }
      }
      trails[key] = trail
    }
    onMove?()
  }

  /// Lifted touches keep their trails until the next touch lands: the band of a gesture that just ended still reads it.
  private func lift(_ touches: Set<UITouch>) {
    for touch in touches { down.remove(ObjectIdentifier(touch)) }
    if down.isEmpty { state = .failed }
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
