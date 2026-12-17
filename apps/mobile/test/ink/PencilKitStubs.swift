// Stand-ins for the UIKit and PencilKit API that InkCanvas.swift and InkItems.swift use, so native.test.ts can compile
// those files unchanged on the Mac (their `import UIKit` and `import PencilKit` lines are replaced by Foundation and
// CoreGraphics). A test plays PencilKit: it sets the drawing, the gesture recognizer's touches and the delegate
// callbacks in the order PencilKit sends them.
import CoreGraphics
import Foundation

// MARK: UIKit

class UIWindow {}

final class UIColor {
  static let clear = UIColor()
}

enum UIUserInterfaceStyle { case unspecified, light, dark }

enum UIApplication {
  static let didBecomeActiveNotification = Notification.Name("stub.didBecomeActive")
  static let didEnterBackgroundNotification = Notification.Name("stub.didEnterBackground")
}

enum UIPencilInteraction {
  nonisolated(unsafe) static var prefersPencilOnlyDrawing = false
}

@MainActor class UIGestureRecognizer: NSObject {
  enum State { case possible, began, changed, ended, cancelled, failed }
  var state = State.possible
  var numberOfTouches = 0
  /// Disabling the recognizer cancels the gesture in progress, as UIKit does.
  var isEnabled = true {
    didSet { if oldValue && !isEnabled { cancellations += 1 } }
  }
  private(set) var cancellations = 0
  /// Held weakly, as UIKit holds them: a canvas owns its recognizer.
  private struct Target { weak var object: NSObject?; let action: Selector }
  private var targets = [Target]()
  /// Where the touch is, in the canvas.
  var location = CGPoint.zero
  func location(in view: Any?) -> CGPoint { location }

  func addTarget(_ target: Any, action: Selector) {
    if let target = target as? NSObject { targets.append(Target(object: target, action: action)) }
  }

  /// Sends the recognizer's action to its targets in `state`.
  func send(_ state: State) {
    self.state = state
    for entry in targets { _ = entry.object?.perform(entry.action, with: self) }
  }
}

/// The global clock InkCanvas reads.
func CACurrentMediaTime() -> Double { ProcessInfo.processInfo.systemUptime }

// MARK: PencilKit

struct PKStrokePoint: Equatable {
  var location: CGPoint
  var timeOffset: TimeInterval = 0
  var size = CGSize(width: 2, height: 2)
}

struct PKStrokePath: Sequence {
  var points: [PKStrokePoint]
  var creationDate: Date
  var count: Int { points.count }
  func makeIterator() -> IndexingIterator<[PKStrokePoint]> { points.makeIterator() }
  subscript(index: Int) -> PKStrokePoint { points[index] }
  /// PencilKit's curve; here the straight line between the points.
  func interpolatedLocation(at parameter: CGFloat) -> CGPoint {
    let index = Swift.min(points.count - 1, Swift.max(0, Int(parameter.rounded(.down))))
    guard index + 1 < points.count else { return points[index].location }
    let a = points[index].location, b = points[index + 1].location, t = parameter - CGFloat(index)
    return CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
  }
}

struct PKInk: Equatable {
  var color = "#000000ff"
  var inkType = "pen"
}

struct PKStrokeMask: Equatable { var cgPath: Int }

struct PKStroke {
  var ink = PKInk()
  var path: PKStrokePath
  var transform = CGAffineTransform.identity
  var mask: PKStrokeMask? = nil
  var maskedPathRanges = [ClosedRange<CGFloat>]()
  var randomSeed: UInt32 = 0
}

struct PKDrawing {
  var strokes: [PKStroke]
  init(strokes: [PKStroke] = []) { self.strokes = strokes }
}

enum PKCanvasViewDrawingPolicy { case `default`, anyInput, pencilOnly }

@MainActor protocol PKCanvasViewDelegate: AnyObject {
  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView)
  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView)
  func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView)
  func canvasViewDidFinishRendering(_ canvasView: PKCanvasView)
}

@MainActor class PKCanvasView: NSObject {
  weak var delegate: PKCanvasViewDelegate?
  /// PencilKit reports every change of the drawing, its own and a replaced one.
  var drawing = PKDrawing() {
    didSet {
      drawingsGiven.append(drawing.strokes.count)
      delegate?.canvasViewDrawingDidChange(self)
      if layoutsWhenDrawn { layoutSubviews() }
    }
  }
  /// The stroke count of each drawing set, its own changes included.
  var drawingsGiven = [Int]()
  /// PencilKit lays the canvas out as its drawing is set.
  var layoutsWhenDrawn = false
  /// The tool PencilKit draws with.
  var tool = InkToolState().pencilTool
  var isScrollEnabled = true
  var isOpaque = true
  var backgroundColor: UIColor?
  var overrideUserInterfaceStyle = UIUserInterfaceStyle.unspecified
  let drawingGestureRecognizer = UIGestureRecognizer()
  var drawingPolicy = PKCanvasViewDrawingPolicy.default
  var isDrawingEnabled = true
  var isFirstResponder = false
  var window: UIWindow?
  var bounds = CGRect(x: 0, y: 0, width: 1000, height: 1000)
  var undoManager: UndoManager? { nil }
  var canBecomeFirstResponder: Bool { false }

  init(frame: CGRect) { super.init() }
  required init?(coder: NSCoder) { nil }

  func layoutSubviews() {}
  /// How often the canvas asked for a layout pass.
  var layoutRequests = 0
  func setNeedsLayout() { layoutRequests += 1 }
  func layoutIfNeeded() { layoutSubviews() }
  func didMoveToWindow() {}
  func willMove(toWindow newWindow: UIWindow?) {}
  @discardableResult func becomeFirstResponder() -> Bool { isFirstResponder = true; return true }
}

// MARK: The module's UIKit-bound helpers

/// The tool state (PencilInk.swift) without its UIKit colours and PencilKit tools.
struct InkToolState: Equatable {
  enum Mode: String { case pen, highlighter, eraser, pixelEraser }
  var mode: Mode = .pen
  var color = "#2563eb"
  var annotationColor = "blue"
  var width: Double = 5
  var fingerDrawing: Bool? = nil
  var fileColors = false
  var scale: Double = 1
  var dark = false

  var isErasing: Bool { mode == .eraser || mode == .pixelEraser }
  var isInking: Bool { mode == .pen || mode == .highlighter }
  var drawsBand: Bool { mode == .highlighter && fileColors }
  var screenWidth: Double { width * scale }
  var pencilTool: PencilTool { PencilTool(mode: mode, ink: PKInk(color: drawsBand ? color + "/invisible" : color, inkType: mode.rawValue)) }
  /// As PencilKit gives a stroke its tool's ink (a band tool's is invisible).
  func paints(_ ink: PKInk) -> Bool { isInking && ink == pencilTool.ink }
}

/// The tool PencilKit draws with: its mode, and the ink of its strokes.
struct PencilTool: Equatable {
  var mode: InkToolState.Mode
  var ink: PKInk
}

/// The live bands (InkLiveBands.swift) without their layers or touches: every band begun is kept in `made`, with the
/// points of `touch` (the touch it follows, as InkTouchTrail records it) and whether it is still shown.
@MainActor final class InkLiveBands {
  final class Band {
    var points: [CGPoint]
    let width: CGFloat
    let color: String
    /// Where the drawing gesture was as it began.
    let began: CGPoint
    var following = true
    /// The stored strokes it took the shape of.
    var saved: [FileInkStroke]?
    /// The drawing holds its stroke; it goes once PencilKit has drawn it.
    var handedOff = false
    var shown = true
    init(points: [CGPoint], width: CGFloat, color: String, began: CGPoint) {
      self.points = points; self.width = width; self.color = color; self.began = began
    }
  }
  static var made = [Band]()
  static var touch = [CGPoint]()
  private var live = [Band](), saved = [Band](), handing = [Band]()

  init(in view: AnyObject) {}
  var isEmpty: Bool { live.isEmpty && saved.isEmpty && handing.isEmpty }
  func begin(following recognizer: UIGestureRecognizer, tool: InkToolState, width: CGFloat, space: PDFInkSpace?) -> Band? {
    let band = Band(points: Self.touch, width: width, color: tool.color, began: recognizer.location)
    Self.made.append(band)
    live.append(band)
    return band
  }
  func end(_ band: Band) {
    guard band.following else { return }
    band.points = Self.touch
    band.following = false
  }
  func save(_ band: Band, strokes: [FileInkStroke], space: PDFInkSpace) {
    guard let index = live.firstIndex(where: { $0 === band }) else { return }
    live.remove(at: index)
    band.following = false
    guard !strokes.isEmpty else { band.shown = false; return }
    band.saved = strokes
    saved.append(band)
  }
  func handOff() {
    for band in saved { band.handedOff = true }
    handing += saved
    saved = []
  }
  func rendered() {
    for band in handing { band.shown = false }
    handing = []
  }
  func remove(_ band: Band) {
    live.removeAll { $0 === band }
    saved.removeAll { $0 === band }
    handing.removeAll { $0 === band }
    band.shown = false
  }
  func clear() {
    for band in live + saved + handing { band.shown = false }
    live = []; saved = []; handing = []
  }
  func retain(_ bands: [Band]) {
    for band in live where !bands.contains(where: { $0 === band }) { remove(band) }
  }
}

final class InkUndoManager: UndoManager {
  func discardNative() {}
  func announce() {}
}

struct PDFInkSpace: Equatable {
  var normalizedToCanvas = CGAffineTransform.identity
  var canvasToNormalized: CGAffineTransform { normalizedToCanvas.inverted() }
  var pageWidth: CGFloat { hypot(normalizedToCanvas.a, normalizedToCanvas.b) }

  func isClose(to other: PDFInkSpace) -> Bool {
    let a = normalizedToCanvas, b = other.normalizedToCanvas
    return max(abs(a.a - b.a), abs(a.b - b.b), abs(a.c - b.c), abs(a.d - b.d), abs(a.tx - b.tx), abs(a.ty - b.ty)) < 0.001
  }
}

enum InkPickerTools {
  static func components(_ color: String) -> (UInt8, UInt8, UInt8) { (0, 0, 0) }
  static func hex(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> String { String(format: "#%02x%02x%02x", r, g, b) }
  static func nearestAnnotation(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> String { "gray" }
}

/// Conversions between portable ink and PencilKit strokes: the packed stroke's points at the camera's scale, under the
/// item's transform; a captured stroke is the sample stroke.
enum PencilInk {
  static let sample = "TkkBQAABKAABAAAA"

  static func rgba(_ color: String) -> String { color }
  static var blank: PKStroke {
    PKStroke(ink: PKInk(color: "#00000000"), path: PKStrokePath(points: [PKStrokePoint(location: .zero)], creationDate: Date(timeIntervalSince1970: 0)))
  }

  static func rebuildPacked(_ stroke: InkStroke, scale: CGFloat, transform: CGAffineTransform, fallbackSeed: UInt32 = 0,
                            dark: Bool = false) -> PKStroke {
    let points = stroke.points.map { PKStrokePoint(location: CGPoint(x: $0.x * scale, y: $0.y * scale)) }
    return PKStroke(ink: PKInk(color: stroke.color), path: PKStrokePath(points: points, creationDate: Date(timeIntervalSince1970: Double(stroke.t0) / 1000)),
                    transform: transform, randomSeed: stroke.seed ?? fallbackSeed)
  }

  /// The sample stroke, starting where the PencilKit stroke starts in content units: the camera it is captured in counts,
  /// and the tool its ink and colour.
  static func capturePacked(_ stroke: PKStroke, scale: CGFloat, origin: CGPoint = .zero, tool: InkToolState? = nil) throws -> [InkStroke] {
    var captured = try InkCodec.decodeBase64(sample)
    if let tool {
      captured.ink = tool.mode == .highlighter ? "highlighter" : "pen"
      captured.color = tool.color.count == 7 ? tool.color + "ff" : tool.color
    }
    if let location = stroke.path.points.first?.location, !captured.points.isEmpty {
      captured.points[0].x = (location.x - origin.x) / scale
      captured.points[0].y = (location.y - origin.y) / scale
    }
    return [captured]
  }

  static func rebuildFile(_ stroke: FileInkStroke, space: PDFInkSpace, seed: UInt32 = 0) -> PKStroke {
    let points = stroke.points.map { PKStrokePoint(location: CGPoint(x: $0[0], y: $0[1]).applying(space.normalizedToCanvas)) }
    return PKStroke(ink: PKInk(color: stroke.color), path: PKStrokePath(points: points, creationDate: Date(timeIntervalSince1970: 0)), randomSeed: seed)
  }

  /// The stand-ins carry no widths: a capture paints as stored when it has the stroke's points, and was not drawn
  /// invisibly (a band tool's stroke, `InkToolState.drawsBand`).
  static func paintsAsStored(_ stroke: PKStroke, _ stored: FileInkStroke, space: PDFInkSpace) -> Bool {
    stroke.path.count == stored.points.count && !stroke.ink.color.hasSuffix("/invisible")
  }

  static func captureFile(_ stroke: PKStroke, space: PDFInkSpace, tool: InkToolState? = nil) throws -> [FileInkStroke] {
    let points = stroke.path.map { point -> [Double] in
      let location = point.location.applying(stroke.transform).applying(space.canvasToNormalized)
      return [location.x, location.y]
    }
    return [FileInkStroke(tool: tool?.mode == .highlighter ? .highlighter : .pen, color: tool?.color ?? "#2563eb",
                          width: (tool?.width ?? 4) / 1000, points: points)]
  }

}
