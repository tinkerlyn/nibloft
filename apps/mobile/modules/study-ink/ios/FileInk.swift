import Foundation
import PDFKit

struct FileInkAnchor: Codable, Equatable {
  struct Page: Codable, Equatable { var page: Int }
  struct Native: Codable, Equatable { var format: String; var data: String }
  var v = 1
  var pages: [Page]
  var strokes: [FileInkStroke]
  var native: Native? = nil

  func validate() throws {
    guard v == 1, pages.count == 1, (0...100_000).contains(pages[0].page), (1...2_000).contains(strokes.count),
          strokes.reduce(0, { $0 + $1.points.count }) <= 100_000 else { throw InkFailure("Invalid File ink anchor") }
    for stroke in strokes { try stroke.validate() }
    if let native {
      guard native.format.range(of: "^[a-z0-9][a-z0-9._-]{0,39}$", options: .regularExpression) != nil,
            native.data.utf8.count <= 2_000_000, let bytes = Data(base64Encoded: native.data),
            bytes.base64EncodedString() == native.data else { throw InkFailure("Invalid File native ink data") }
    }
  }
}

struct FileInkStroke: Codable, Equatable {
  enum Tool: String, Codable { case pen, pencil, marker, highlighter }
  var tool: Tool
  var color: String
  var width: Double
  var points: [[Double]]

  static let palette = ["yellow": "#facc15", "green": "#4ade80", "blue": "#60a5fa", "pink": "#f472b6",
                        "purple": "#c084fc", "orange": "#fb923c", "red": "#f87171", "gray": "#a3a3a3"]

  func validate() throws {
    guard width > 0, width <= 0.2, (1...5_000).contains(points.count),
          Self.palette[color] != nil || color.range(of: "^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$", options: .regularExpression) != nil,
          points.allSatisfy({ (2...4).contains($0.count) && $0.prefix(3).allSatisfy { (0...1).contains($0) }
            && ($0.count < 4 || (0...86_400_000).contains($0[3])) }) else { throw InkFailure("Invalid File ink stroke") }
  }
}

/// The stored PDF.js page box is the intersection of CropBox and MediaBox,
/// with a top-left origin before rotation. PDFKit's page conversion includes
/// rotation, viewport offsets, PDF user units and zoom.
struct PDFInkSpace: Equatable {
  let normalizedToCanvas: CGAffineTransform
  var canvasToNormalized: CGAffineTransform { normalizedToCanvas.inverted() }
  var pageWidth: CGFloat { hypot(normalizedToCanvas.a, normalizedToCanvas.b) }

  init?(box: CGRect, project: (CGPoint) -> CGPoint) {
    let top = project(CGPoint(x: box.minX, y: box.maxY))
    let right = project(CGPoint(x: box.maxX, y: box.maxY))
    let bottom = project(CGPoint(x: box.minX, y: box.minY))
    normalizedToCanvas = CGAffineTransform(a: right.x - top.x, b: right.y - top.y,
                                           c: bottom.x - top.x, d: bottom.y - top.y, tx: top.x, ty: top.y)
    let matrix = normalizedToCanvas
    guard [matrix.a, matrix.b, matrix.c, matrix.d, matrix.tx, matrix.ty].allSatisfy(\.isFinite),
          abs(matrix.a * matrix.d - matrix.b * matrix.c) > 0.01 else { return nil }
  }

  @MainActor init?(page: PDFPage, viewer: PDFView, canvas: UIView) {
    self.init(box: page.bounds(for: .cropBox)) { point in
      canvas.convert(viewer.convert(point, from: page), from: viewer)
    }
  }

  func isClose(to other: PDFInkSpace) -> Bool {
    let a = normalizedToCanvas, b = other.normalizedToCanvas
    return max(abs(a.a - b.a), abs(a.b - b.b), abs(a.c - b.c), abs(a.d - b.d), abs(a.tx - b.tx), abs(a.ty - b.ty)) < 0.001
  }
}

/// The PDF reader's round-capped center path or its pressure outline. Keep the
/// geometry independent of PencilKit's tool-dependent nib rendering.
enum FileInkOutline {
  static func path(_ stroke: FileInkStroke, space: PDFInkSpace) -> CGPath {
    let centers = stroke.points.map { CGPoint(x: $0[0], y: $0[1]).applying(space.normalizedToCanvas) }
    let width = stroke.width * space.pageWidth
    guard let first = centers.first else { return CGMutablePath() }
    if centers.count == 1 {
      let dot = CGMutablePath()
      dot.addEllipse(in: CGRect(x: first.x - width / 2, y: first.y - width / 2, width: width, height: width))
      return dot
    }
    let pressure = stroke.points.map { $0.count > 2 ? $0[2] : nil }
    let available = pressure.compactMap { $0 }
    let usePressure = stroke.tool != .highlighter && (available.max() ?? 0) - (available.min() ?? 0) > 0.05
    let path = CGMutablePath()
    if !usePressure {
      path.move(to: first)
      appendSide(centers, to: path)
      return path.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 10)
    }

    var left = [CGPoint](), right = [CGPoint](), radii = [Double]()
    for (index, center) in centers.enumerated() {
      let a = centers[max(0, index - 1)], b = centers[min(centers.count - 1, index + 1)]
      let x = a.y - b.y, y = b.x - a.x
      let length = hypot(x, y)
      let radius = width * (0.5 + (pressure[index] ?? 0.5)) / 2
      let offset = length > 0 ? CGPoint(x: x / length * radius, y: y / length * radius) : .zero
      left.append(CGPoint(x: center.x + offset.x, y: center.y + offset.y))
      right.append(CGPoint(x: center.x - offset.x, y: center.y - offset.y))
      radii.append(radius)
    }
    let last = centers.count - 1
    path.move(to: left[0])
    appendSide(left, to: path)
    roundEnd(path, center: centers[last], from: left[last], to: right[last], radius: radii[last])
    appendSide(Array(right.reversed()), to: path)
    roundEnd(path, center: centers[0], from: right[0], to: left[0], radius: radii[0])
    path.closeSubpath()
    return path
  }

  private static func appendSide(_ points: [CGPoint], to path: CGMutablePath) {
    let last = points.count - 1
    for index in 1..<last {
      let a = points[index], b = points[index + 1]
      path.addQuadCurve(to: CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2), control: a)
    }
    path.addLine(to: points[last])
  }

  private static func roundEnd(_ path: CGMutablePath, center: CGPoint, from start: CGPoint, to end: CGPoint, radius: Double) {
    let dx = start.x - center.x, dy = start.y - center.y
    guard dx != 0 || dy != 0 else { path.addLine(to: end); return }
    let angle = atan2(dy, dx)
    path.addArc(center: center, radius: radius, startAngle: angle, endAngle: angle - .pi, clockwise: true)
  }
}
