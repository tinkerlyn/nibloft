import Foundation
import PDFKit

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
