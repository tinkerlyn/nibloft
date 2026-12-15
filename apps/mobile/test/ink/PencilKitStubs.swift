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
  private var targets = [(target: NSObject, action: Selector)]()

  func addTarget(_ target: Any, action: Selector) {
    if let target = target as? NSObject { targets.append((target, action)) }
  }

  /// Sends the recognizer's action to its targets in `state`.
  func send(_ state: State) {
    self.state = state
    for entry in targets { _ = entry.target.perform(entry.action, with: self) }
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
}

struct PKInk {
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
}

@MainActor class PKCanvasView: NSObject {
  weak var delegate: PKCanvasViewDelegate?
  /// PencilKit reports every change of the drawing, its own and a replaced one.
  var drawing = PKDrawing() {
    didSet { delegate?.canvasViewDrawingDidChange(self) }
  }
  /// The tool PencilKit draws with (its mode, for these checks).
  var tool = InkToolState.Mode.pen
  var isScrollEnabled = true
  var isOpaque = true
  var backgroundColor: UIColor?
  var overrideUserInterfaceStyle = UIUserInterfaceStyle.unspecified
  let drawingGestureRecognizer = UIGestureRecognizer()
  var drawingPolicy = PKCanvasViewDrawingPolicy.default
  var isDrawingEnabled = true
  var isFirstResponder = false
  var window: UIWindow?
  var undoManager: UndoManager? { nil }
  var canBecomeFirstResponder: Bool { false }

  init(frame: CGRect) { super.init() }
  required init?(coder: NSCoder) { nil }

  func layoutSubviews() {}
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
  var scale: Double = 1
  var dark = false

  var isErasing: Bool { mode == .eraser || mode == .pixelEraser }
  var isInking: Bool { mode == .pen || mode == .highlighter }
  var pencilTool: Mode { mode }
}

final class InkUndoManager: UndoManager {
  func discardNative() {}
  func announce() {}
}

struct PDFInkSpace: Equatable {
  var normalizedToCanvas = CGAffineTransform.identity
  var canvasToNormalized: CGAffineTransform { normalizedToCanvas.inverted() }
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

  static func rebuildPacked(_ stroke: InkStroke, scale: CGFloat, transform: CGAffineTransform, fallbackSeed: UInt32 = 0,
                            dark: Bool = false) -> PKStroke {
    let points = stroke.points.map { PKStrokePoint(location: CGPoint(x: $0.x * scale, y: $0.y * scale)) }
    return PKStroke(ink: PKInk(color: stroke.color), path: PKStrokePath(points: points, creationDate: Date(timeIntervalSince1970: Double(stroke.t0) / 1000)),
                    transform: transform, randomSeed: stroke.seed ?? fallbackSeed)
  }

  /// The sample stroke, starting where the PencilKit stroke starts in content units: the camera it is captured in counts.
  static func capturePacked(_ stroke: PKStroke, scale: CGFloat, origin: CGPoint = .zero, tool: InkToolState? = nil) throws -> [InkStroke] {
    var captured = try InkCodec.decodeBase64(sample)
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

  static func captureFile(_ stroke: PKStroke, space: PDFInkSpace, tool: InkToolState? = nil) throws -> [FileInkStroke] {
    let points = stroke.path.map { point -> [Double] in
      let location = point.location.applying(stroke.transform).applying(space.canvasToNormalized)
      return [location.x, location.y]
    }
    return [FileInkStroke(tool: .pen, color: tool?.color ?? "#2563eb", width: 0.004, points: points)]
  }

}
