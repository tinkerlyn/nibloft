import PencilKit
import UIKit

struct InkToolState: Equatable {
  enum Mode: String, Codable { case pen, highlighter, eraser, pixelEraser }
  var mode: Mode = .pen
  /// The PencilKit ink of the pen tool: pen or monoline (the inks whose painted width a round outline keeps).
  var ink = "pen"
  /// A palette token (`default`, `red`, `blue`, `green`, `yellow`) or `#rrggbb[aa]`. File highlighters use a study colour name.
  var color = "#2563eb"
  var annotationColor = "blue"
  /// Nominal width in content units: sheet units on a Notebook or Whiteboard, PDF points at 100 % on a File.
  var width: Double = 5
  /// Whether a finger draws. `nil` follows the tool picker's "Draw with Finger" and the system's
  /// "Only Draw with Apple Pencil".
  var fingerDrawing: Bool? = nil
  /// The system tool picker's eraser width, in screen points. Set by the picker, not by JSON.
  var eraserScreenWidth: Double? = nil
  /// The bitmap eraser the picker chose. Set by the picker, not by JSON.
  var bitmapEraser = PKEraserTool.EraserType.fixedWidthBitmap
  /// File ink: the reader's palette names instead of packed tokens. Set by the view, not by JSON.
  var fileColors = false
  /// Screen points per content unit when the gesture began. Set by the canvas, not by JSON.
  var scale: Double = 1
  /// Dark appearance resolves palette tokens to their dark variants. Set by the view, not by JSON.
  var dark = false

  var isErasing: Bool { mode == .eraser || mode == .pixelEraser }
  /// Pen and highlighter append strokes; the erasers edit the strokes already there.
  var isInking: Bool { mode == .pen || mode == .highlighter }
  var inkType: PKInk.InkType { mode == .highlighter ? .pen : PencilInk.nativeInk(ink) }
  /// A File highlighter is stored with one width while PencilKit's pen follows the input: the canvas draws its live band
  /// (`InkLiveBands`) and PencilKit's own ink for it is invisible.
  var drawsBand: Bool { mode == .highlighter && fileColors }
  /// Width on screen of the nib PencilKit is asked for, in points.
  var screenWidth: Double { width * scale }

  /// Stored colour of a new stroke: the token itself when the tool selected a token (INK_FORMAT.md).
  var storedColor: String {
    // File: a study colour name or #rrggbb, as the reader stores them; the highlighter's alpha is the reader's 40 %.
    if fileColors { return color }
    return PencilInk.isToken(color) ? color : PencilInk.rgba(PencilInk.color(color))
  }

  var displayColor: UIColor {
    if fileColors {
      let base = PencilInk.color(FileInkStroke.palette[storedColor] ?? storedColor)
      return mode == .highlighter ? base.withAlphaComponent(base.cgColor.alpha * 0.4) : base
    }
    return PencilInk.color(color, dark: dark)
  }

  var pencilTool: any PKTool {
    if mode == .eraser { return PKEraserTool(.vector) }
    if mode == .pixelEraser {
      let type = bitmapEraser
      let width = eraserScreenWidth ?? screenWidth
      return PKEraserTool(type, width: min(type.validWidthRange.upperBound, max(type.validWidthRange.lowerBound, width)))
    }
    let type = inkType
    let nib = InkNib.toolWidth(rendered: screenWidth, ink: type)
    let limitedWidth = min(type.validWidthRange.upperBound, max(type.validWidthRange.lowerBound, nib))
    return PKInkingTool(type, color: inkColor, width: limitedWidth)
  }

  /// The colour PencilKit draws a pen or highlighter stroke with: invisible for a band tool.
  private var inkColor: UIColor { drawsBand ? displayColor.withAlphaComponent(0) : displayColor }

  /// Whether PencilKit can have drawn a stroke with `ink` with this tool: it gives a stroke its tool's ink type and colour
  /// (iPadOS 26.5 simulator: the colour exactly, alpha too, a band tool's invisible one included).
  func paints(_ ink: PKInk) -> Bool {
    isInking && ink.inkType == inkType && PencilInk.rgba(ink.color) == PencilInk.rgba(inkColor)
  }
}

extension InkToolState: Codable {
  private enum CodingKeys: String, CodingKey { case mode, ink, color, annotationColor, width, fingerDrawing }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.init()
    mode = try container.decodeIfPresent(Mode.self, forKey: .mode) ?? mode
    ink = try container.decodeIfPresent(String.self, forKey: .ink) ?? ink
    color = try container.decodeIfPresent(String.self, forKey: .color) ?? color
    annotationColor = try container.decodeIfPresent(String.self, forKey: .annotationColor) ?? annotationColor
    width = try container.decodeIfPresent(Double.self, forKey: .width) ?? width
    fingerDrawing = try container.decodeIfPresent(Bool.self, forKey: .fingerDrawing)
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(mode, forKey: .mode)
    try container.encode(ink, forKey: .ink)
    try container.encode(color, forKey: .color)
    try container.encode(annotationColor, forKey: .annotationColor)
    try container.encode(width, forKey: .width)
    try container.encodeIfPresent(fingerDrawing, forKey: .fingerDrawing)
  }
}

enum PencilInk {
  static let halfPi = Double.pi / 2
  static let turn = 2 * Double.pi
  /// packages/surface/src/model.ts `PALETTE`, [light, dark].
  private static let packedColors = ["default": ("#202124ff", "#eceef2ff"), "red": ("#b42318ff", "#ff8a80ff"),
                                     "blue": ("#175cd3ff", "#84adffff"), "green": ("#067647ff", "#75e0a7ff"),
                                     "yellow": ("#facc1566", "#facc1566")]

  static func isToken(_ raw: String) -> Bool { packedColors[raw] != nil }

  static func color(_ raw: String, dark: Bool = false) -> UIColor {
    let hex = packedColors[raw].map { dark ? $0.1 : $0.0 } ?? raw
    guard hex.first == "#", hex.count == 7 || hex.count == 9, let rgba = UInt32(hex.dropFirst(), radix: 16) else { return .black }
    let value = hex.count == 7 ? rgba << 8 | 255 : rgba
    return UIColor(red: Double(value >> 24) / 255, green: Double((value >> 16) & 255) / 255,
                   blue: Double((value >> 8) & 255) / 255, alpha: Double(value & 255) / 255)
  }

  static func rgba(_ color: UIColor) -> String {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 1
    let resolved = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))
    guard resolved.getRed(&r, green: &g, blue: &b, alpha: &a) else { return "#000000ff" }
    return String(format: "#%02x%02x%02x%02x", channel(r), channel(g), channel(b), channel(a))
  }

  static func channel(_ value: Double) -> UInt8 { UInt8((clamp(value) * 255).rounded(.toNearestOrAwayFromZero)) }
  static func clamp(_ value: Double) -> Double { min(1, max(0, value)) }

  static func nativeInk(_ ink: String) -> PKInk.InkType {
    switch ink {
    case "monoline": .monoline
    case "fountain": .fountainPen
    case "pencil": .pencil
    case "marker": .marker
    // The marker's chisel nib follows the Pencil's azimuth, which a round canonical outline cannot keep, so the
    // highlighter paints with the round pen nib and a translucent colour, live and when reopened.
    default: .pen
    }
  }

  private static func packedInk(_ ink: PKInk.InkType) -> String {
    switch ink {
    case .monoline: "monoline"
    case .fountainPen: "fountain"
    case .pencil: "pencil"
    case .marker: "marker"
    default: "pen"
    }
  }

  /// Native masks are in path coordinates. The visible ranges include fractional
  /// boundary parameters; sample each disjoint range as a separate stroke.
  static func visiblePoints(_ stroke: PKStroke) -> [[PKStrokePoint]] {
    let path = stroke.path
    guard !path.isEmpty else { return [] }
    guard stroke.mask != nil else { return [Array(path)] }
    return stroke.maskedPathRanges.map { range in
      let lower = range.lowerBound, upper = range.upperBound
      var result = [path.interpolatedPoint(at: lower)]
      let first = Int(lower.rounded(.up)), last = Int(upper.rounded(.down))
      if first <= last {
        for index in first...last where CGFloat(index) > lower && CGFloat(index) < upper {
          result.append(path.interpolatedPoint(at: CGFloat(index)))
        }
      }
      if upper > lower { result.append(path.interpolatedPoint(at: upper)) }
      return result
    }
  }

  static func capturePacked(_ stroke: PKStroke, scale: CGFloat, origin: CGPoint = .zero,
                            tool: InkToolState? = nil) throws -> [InkStroke] {
    guard scale.isFinite, scale > 0 else { throw InkFailure("Invalid PencilKit capture scale") }
    let kind = tool?.mode == .highlighter ? "highlighter" : packedInk(stroke.ink.inkType)
    let authored = tool?.storedColor ?? rgba(stroke.ink.color)
    let date = (stroke.path.creationDate.timeIntervalSince1970 * 1000).rounded(.toNearestOrAwayFromZero)
    guard date.isFinite, (0...Double(InkCodec.maxTimestamp)).contains(date) else { throw InkFailure("PencilKit timestamp out of range") }
    return try visiblePoints(stroke).map { visible in
      let samples = Corners.distinct(visible)
      var previousTime = 0.0
      var points = try samples.map { sample -> InkPoint in
        let offset = sample.timeOffset
        let dt = (offset * 1000).rounded(.toNearestOrAwayFromZero)
        guard offset.isFinite, offset >= previousTime, dt <= Double(InkCodec.maxElapsed) else {
          throw InkFailure("PencilKit sample time out of range")
        }
        previousTime = offset
        guard sample.force.isFinite, sample.altitude.isFinite, sample.azimuth.isFinite else {
          throw InkFailure("PencilKit sample channel is nonfinite")
        }
        let size = diameter(sample)
        guard sample.size.width > 0, sample.size.height > 0, size.isFinite, size > 0 else {
          throw InkFailure("Invalid PencilKit sample size")
        }
        // A valid taper can paint at zero, and zoom can shrink a fine nib below one v1 width tick.
        // Apply the minimum in ink units, after removing zoom, so the entire stroke remains encodable.
        let width = max(1.0 / 20, InkNib.renderedDiameter(size: size, ink: stroke.ink.inkType) / scale)
        let azimuth = sample.azimuth.truncatingRemainder(dividingBy: turn)
        let wrapped = azimuth < 0 ? azimuth + turn : azimuth
        let direction = UInt8(Int((wrapped / turn * 256).rounded(.toNearestOrAwayFromZero)) % 256)
        return InkPoint(x: (sample.location.x - origin.x) / scale, y: (sample.location.y - origin.y) / scale,
                        w: width, dt: Int(dt),
                        force: channel(sample.force), altitude: channel(sample.altitude / halfPi), azimuth: direction)
      }
      let nominal = tool?.width ?? points[points.count / 2].w
      // Keep all ordinary captures, including straight stretches with varying
      // pressure. RDP is reserved for point-limit recovery on exceptional gestures.
      if points.count > InkCodec.maxPoints { points = simplify(points, tolerance: 0.05) }
      let start = stroke.mask != nil ? points[0].dt : 0
      if start != 0 { for index in points.indices { points[index].dt -= start } }
      return InkStroke(ink: kind, color: authored, width: nominal, blend: kind == "highlighter" ? .multiply : .normal,
                       t0: Int(date) + start, seed: stroke.randomSeed, points: points)
    }
  }

  static func rebuildPacked(_ stroke: InkStroke, scale: CGFloat, transform: CGAffineTransform, fallbackSeed: UInt32 = 0,
                            dark: Bool = false) -> PKStroke {
    let inkType = nativeInk(stroke.ink)
    let copies = Corners.copies(stroke.points.map { ($0.x, $0.y, $0.w) })
    let points = Corners.repeated(stroke.points, copies).map { point in
      let force = point.force.map { Double($0) / 255 } ?? 1
      let altitude = point.altitude.map { Double($0) / 255 * halfPi } ?? halfPi
      let size = InkNib.nativeSize(rendered: point.w * scale, ink: inkType, force: force, altitude: altitude)
      return PKStrokePoint(location: CGPoint(x: point.x * scale, y: point.y * scale), timeOffset: Double(point.dt) / 1000,
                           size: CGSize(width: size, height: size), opacity: 1, force: force,
                           azimuth: point.azimuth.map { Double($0) / 256 * turn } ?? 0, altitude: altitude)
    }
    let path = PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: Double(stroke.t0) / 1000))
    let ink = PKInk(inkType, color: color(stroke.color, dark: dark))
    return PKStroke(ink: ink, path: path, transform: transform, randomSeed: stroke.seed ?? fallbackSeed)
  }

  static func captureFile(_ stroke: PKStroke, space: PDFInkSpace, tool: InkToolState? = nil) throws -> [FileInkStroke] {
    // A pencil's strokes are stored as pencil strokes, so the iPad draws them with the pencil again (the web draws both
    // like a pen); a monoline paints as the pen does.
    let kind: FileInkStroke.Tool = tool?.mode == .highlighter ? .highlighter : stroke.ink.inkType == .pencil ? .pencil : .pen
    let authored = tool.map { $0.fileColors ? $0.storedColor : (kind == .highlighter ? $0.annotationColor : $0.color) } ?? rgba(stroke.ink.color)
    let inkType = stroke.ink.inkType
    let matrix = stroke.transform
    let scale = sqrt(abs(matrix.a * matrix.d - matrix.b * matrix.c))
    let toStored = matrix.concatenating(space.canvasToNormalized)
    func pageFraction(_ diameter: Double) -> Double { min(0.2, max(0.0001, diameter / space.pageWidth)) }
    return try visiblePoints(stroke).flatMap { visible in
      let samples = Corners.distinct(visible)
      let painted = samples.map { InkNib.renderedDiameter($0, ink: inkType) * scale }
      var nativeWidth = tool.map { $0.screenWidth } ?? painted[painted.count / 2]
      if kind != .highlighter, let low = painted.min(), let high = painted.max() {
        // The pressure keeps half to one and a half times the width. Keep the tool's width if the stroke fits in it,
        // else the nearest one it fits in, or which keeps its widest points.
        nativeWidth = min(max(nativeWidth, high / 1.5), max(high / 1.5, 2 * low))
      }
      let width = pageFraction(nativeWidth)
      let start = samples[0].timeOffset
      let points = zip(samples, painted).map { sample, rendered in
        let location = sample.location.applying(toStored)
        let pressure = kind != .highlighter ? clamp(rendered / (width * space.pageWidth) - 0.5) : clamp(sample.force)
        return FileInkClip.Sample(x: location.x, y: location.y, pressure: pressure,
                                  time: max(0, (sample.timeOffset - start) * 1000), diameter: rendered)
      }
      // PDFKit clips the visible overlay. Store no points beyond the page box;
      // interpolate intersections instead of pinning outside runs to the edge.
      return FileInkClip.runs(points).map { run in
        let first = run[0].time ?? 0
        let tuples = run.map { sample in [clamp(sample.x), clamp(sample.y), sample.pressure ?? 0.5, ((sample.time ?? 0) - first).rounded()] }
        var path = FileInkStroke(tool: kind, color: authored, width: width, points: tuples)
        // Each clipped run renders independently. Both readers ignore nearly constant pressure,
        // so store the run's mean painted diameter directly. Highlighters keep the selected width.
        if kind != .highlighter && !path.usesPressure {
          let diameter = run.reduce(0) { $0 + $1.diameter } / Double(run.count)
          if diameter.isFinite && diameter > 0 { path.width = pageFraction(diameter) }
        }
        return path
      }
    }.map { stroke in
      try stroke.validate()
      return stroke
    }
  }

  /// Whether the File stroke captured from `stroke`, point for point, paints the widths PencilKit painted. A
  /// highlighter keeps one width and a pen half to one and a half times its width, while PencilKit's nib follows the
  /// Pencil's force (or stops at its widest).
  static func paintsAsStored(_ stroke: PKStroke, _ stored: FileInkStroke, space: PDFInkSpace) -> Bool {
    guard stroke.path.count == stored.points.count, rgba(fileColor(stored)) == rgba(stroke.ink.color) else { return false }
    let matrix = stroke.transform
    let scale = sqrt(abs(matrix.a * matrix.d - matrix.b * matrix.c))
    let width = stored.width * space.pageWidth
    let variable = stored.usesPressure
    return zip(stroke.path, stored.points).allSatisfy { native, point in
      let painted = InkNib.renderedDiameter(native, ink: stroke.ink.inkType) * scale
      let kept = variable ? width * (0.5 + (point.count > 2 ? point[2] : 0.5)) : width
      // Half a point (a pixel on the iPad's screen) or an eighth of the width.
      return abs(painted - kept) <= max(0.5, 0.12 * kept)
    }
  }

  static func rebuildFile(_ stroke: FileInkStroke, space: PDFInkSpace, seed: UInt32 = 0) -> PKStroke {
    let width = stroke.width * space.pageWidth
    let variableWidth = stroke.usesPressure
    let inkType = nativeInk(stroke.tool.rawValue)
    let points = Corners.repeated(stroke.points, Corners.copies(stroke, space: space)).map { sample in
      let location = CGPoint(x: sample[0], y: sample[1]).applying(space.normalizedToCanvas)
      let pressure = sample.count > 2 ? sample[2] : 0.5
      let rendered = variableWidth ? width * (0.5 + pressure) : width
      let diameter = InkNib.nativeSize(rendered: rendered, ink: inkType, force: pressure, altitude: halfPi)
      return PKStrokePoint(location: location, timeOffset: sample.count > 3 ? sample[3] / 1000 : 0,
                           size: CGSize(width: diameter, height: diameter), opacity: 1,
                           force: pressure, azimuth: 0, altitude: halfPi)
    }
    let path = PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: 0))
    return PKStroke(ink: PKInk(nativeInk(stroke.tool.rawValue), color: fileColor(stroke)), path: path, randomSeed: seed)
  }

  /// A File stroke's colour on the page: the reader's highlighter alpha is 40 %.
  static func fileColor(_ stroke: FileInkStroke) -> UIColor {
    let base = color(FileInkStroke.palette[stroke.color] ?? stroke.color)
    return stroke.tool == .highlighter ? base.withAlphaComponent(base.cgColor.alpha * 0.4) : base
  }

  static func diameter(_ point: PKStrokePoint) -> Double { sqrt(point.size.width * point.size.height) }

  /// A stroke PencilKit paints as nothing: one transparent point.
  static var blank: PKStroke {
    let point = PKStrokePoint(location: .zero, timeOffset: 0, size: CGSize(width: 1, height: 1), opacity: 0, force: 0,
                              azimuth: 0, altitude: halfPi)
    return PKStroke(ink: PKInk(.pen, color: .clear), path: PKStrokePath(controlPoints: [point], creationDate: Date(timeIntervalSince1970: 0)))
  }

  /// The same bounded-depth Ramer–Douglas–Peucker pass as surface/simplify.ts.
  static func simplify(_ points: [InkPoint], tolerance: Double) -> [InkPoint] {
    guard points.count > 2, tolerance > 0 else { return points }
    let last = points.count - 1
    let maxDepth = 2 * Int(ceil(log2(Double(points.count))))
    var keep = [Bool](repeating: false, count: points.count)
    keep[0] = true
    keep[last] = true
    var pending = [(0, last, 0)]
    while let (first, last, depth) = pending.popLast() {
      let a = points[first], b = points[last]
      let dx = b.x - a.x, dy = b.y - a.y
      let length = dx * dx + dy * dy
      var furthest: Int?
      var distance = tolerance * tolerance
      for index in (first + 1)..<last {
        let x = points[index].x - a.x, y = points[index].y - a.y
        let t = length == 0 ? 0 : clamp((x * dx + y * dy) / length)
        let sx = x - dx * t, sy = y - dy * t
        let candidate = sx * sx + sy * sy
        if candidate > distance { furthest = index; distance = candidate }
      }
      if let furthest {
        let split = depth < maxDepth ? furthest : (first + last) / 2
        keep[split] = true
        pending.append((first, split, depth + 1))
        pending.append((split, last, depth + 1))
      }
    }
    return points.indices.compactMap { keep[$0] ? points[$0] : nil }
  }
}

/// The swept-disk union used by the web renderer. Fill one nonzero path so a
/// self-overlapping highlighter composites once. Tangent quads join the disks
/// without requiring the web's polygonal approximation of round arcs.
enum SurfaceOutline {
  static func path(_ stroke: InkStroke) -> CGPath {
    let path = CGMutablePath()
    for sample in stroke.points {
      let radius = sample.w / 2
      let center = CGPoint(x: sample.x, y: sample.y)
      path.move(to: CGPoint(x: sample.x + radius, y: sample.y))
      path.addArc(center: center, radius: radius, startAngle: 0, endAngle: 2 * .pi, clockwise: false)
      path.closeSubpath()
    }
    for (a, b) in zip(stroke.points, stroke.points.dropFirst()) {
      let dx = b.x - a.x, dy = b.y - a.y
      let distance = hypot(dx, dy), radiusDifference = (a.w - b.w) / 2
      guard distance > abs(radiusDifference) else { continue }
      let axis = atan2(dy, dx), separation = acos(radiusDifference / distance)
      let lower = axis - separation, upper = axis + separation
      path.move(to: tangent(a, lower))
      path.addLine(to: tangent(b, lower))
      path.addLine(to: tangent(b, upper))
      path.addLine(to: tangent(a, upper))
      path.closeSubpath()
    }
    return path
  }

  private static func tangent(_ point: InkPoint, _ angle: Double) -> CGPoint {
    CGPoint(x: point.x + cos(angle) * point.w / 2, y: point.y + sin(angle) * point.w / 2)
  }
}
