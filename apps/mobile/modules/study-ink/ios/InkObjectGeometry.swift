import CoreGraphics
import Foundation

/// Where notes and shapes are, what a touch hits, how they are drawn and placed: the browser's rules
/// (apps/web/src/surface/whiteboard: geometry.ts `hitItem`, `shapeFromDrag`, `resizeBox`; draw.ts `drawShape`;
/// text.ts `stickyInner`, `stickyFitHeight`), in world units. Pure, so that test/ink/board-objects.test.ts compiles it
/// and compares it with the browser's own functions.
enum InkObjectGeometry {
  /// Arrowheads: three stroke widths long and two wide on each side (draw.ts `HEAD_LENGTH`, `HEAD_HALF_WIDTH`).
  static let headLength = 3.0
  static let headHalfWidth = 2.0
  /// A note's text sits this many times its size inside its edges (text.ts `STICKY_PADDING`).
  static let stickyPadding = 0.6
  static let stickyDefaultSide = 220.0
  static let stickyMinSide = 40.0
  /// A touch reaches this many points past an item (WhiteboardSurface.tsx `HIT_SLOP` for touch): a hairline is still
  /// picked up with a finger.
  static let touchSlop: Double = 12
  /// A shape made with a tap (WhiteboardSurface.tsx `SHAPE_DEFAULT`).
  static let shapeDefault = CGSize(width: 160, height: 100)

  static func point(_ p: [Double]?) -> CGPoint? {
    guard let p, p.count == 2 else { return nil }
    return CGPoint(x: p[0], y: p[1])
  }

  /// `[x, y, w, h]` as a box with a positive size (geometry.ts `rectBounds`).
  static func rect(_ r: [Double]?) -> CGRect? {
    guard let r, r.count == 4 else { return nil }
    return CGRect(x: min(r[0], r[0] + r[2]), y: min(r[1], r[1] + r[3]), width: abs(r[2]), height: abs(r[3]))
  }

  static func isLine(_ spec: InkTextSpec) -> Bool { spec.shape == "line" || spec.shape == "arrow" }
  static func strokeWidth(_ spec: InkTextSpec) -> Double { max(spec.strokeWidth ?? 1, 0.0001) }

  /// The box an item covers: a text's laid-out box, a note's or closed shape's rectangle, a line's two ends, a
  /// placeholder's box.
  static func box(_ spec: InkTextSpec, layout: InkTextLayout) -> CGRect {
    switch spec.objectKind {
    case .text:
      return InkTextLayoutEngine.box(spec, layout: layout)
    case .sticky:
      return rect(spec.rect) ?? .zero
    case .shape:
      if isLine(spec), let a = point(spec.from), let b = point(spec.to) {
        return CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(b.x - a.x), height: abs(b.y - a.y))
      }
      return rect(spec.rect) ?? .zero
    case .other:
      guard let b = spec.bounds, b.count == 4 else { return .zero }
      return CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1])
    }
  }

  /// geometry.ts `containsPoint`.
  static func contains(_ r: CGRect, _ x: Double, _ y: Double, _ tolerance: Double) -> Bool {
    x >= r.minX - tolerance && x <= r.maxX + tolerance && y >= r.minY - tolerance && y <= r.maxY + tolerance
  }

  /// geometry.ts `segmentDistance`.
  static func segmentDistance(_ px: Double, _ py: Double, _ a: CGPoint, _ b: CGPoint) -> Double {
    let dx = b.x - a.x, dy = b.y - a.y
    let length2 = dx * dx + dy * dy
    let t = length2 > 0 ? min(1, max(0, ((px - a.x) * dx + (py - a.y) * dy) / length2)) : 0
    return hypot(px - (a.x + t * dx), py - (a.y + t * dy))
  }

  /// Whether a point touches an item within `tolerance` (geometry.ts `hitItem`): a line or an arrow near its segment,
  /// an unfilled rectangle or ellipse near its outline only (a filled one inside too), a text or a note inside its box.
  /// A finger's tolerance is `touchSlop` points. An item this iPad cannot draw is never picked (the browser picks its
  /// placeholder): it is kept exactly as it is.
  static func hit(_ spec: InkTextSpec, layout: InkTextLayout, x: Double, y: Double, tolerance: Double) -> Bool {
    switch spec.objectKind {
    case .other:
      return false
    case .text, .sticky:
      return contains(box(spec, layout: layout), x, y, tolerance)
    case .shape:
      let reach = strokeWidth(spec) / 2 + tolerance
      if isLine(spec) {
        guard let a = point(spec.from), let b = point(spec.to) else { return false }
        return segmentDistance(x, y, a, b) <= (spec.shape == "arrow" ? max(reach, tolerance) : reach)
      }
      guard let r = rect(spec.rect) else { return false }
      let filled = spec.fill != nil
      if spec.shape == "rect" {
        if !contains(r, x, y, reach) { return false }
        if filled { return true }
        let inside = x > r.minX + reach && x < r.maxX - reach && y > r.minY + reach && y < r.maxY - reach
        return !inside
      }
      let cx = r.midX, cy = r.midY
      let rx = max(1e-6, r.width / 2), ry = max(1e-6, r.height / 2)
      let k = hypot((x - cx) / rx, (y - cy) / ry)
      if filled && k <= 1 { return true }
      if k < 1e-9 { return min(rx, ry) <= reach }
      let distance = abs(k - 1) * hypot(x - cx, y - cy) / max(k, 1e-6)
      return distance <= reach
    }
  }

  /// A line's drawn segment and its arrowheads' triangles (draw.ts `drawShape`): heads three widths long, never longer
  /// than the line (half of it with two), and the line stopping inside each head so its round end never shows.
  static func arrow(_ spec: InkTextSpec) -> (from: CGPoint, to: CGPoint, heads: [[CGPoint]]) {
    guard var a = point(spec.from), var b = point(spec.to) else { return (.zero, .zero, []) }
    let width = strokeWidth(spec)
    let length = hypot(b.x - a.x, b.y - a.y)
    let both = spec.shape == "arrow" && spec.heads == "both"
    let head = min(width * headLength, length / (both ? 2 : 1))
    var tips: [(CGPoint, Double, Double)] = []
    if spec.shape == "arrow" && length > 0 {
      let ux = (b.x - a.x) / length, uy = (b.y - a.y) / length
      tips.append((b, ux, uy))
      if both { tips.append((a, -ux, -uy)) }
      b = CGPoint(x: b.x - ux * head * 0.8, y: b.y - uy * head * 0.8)
      if both { a = CGPoint(x: a.x + ux * head * 0.8, y: a.y + uy * head * 0.8) }
    }
    let half = width * headHalfWidth * (head / (width * headLength))
    let heads = tips.map { tip, ux, uy in
      [tip,
       CGPoint(x: tip.x - ux * head - uy * half, y: tip.y - uy * head + ux * half),
       CGPoint(x: tip.x - ux * head + uy * half, y: tip.y - uy * head - ux * half)]
    }
    return (a, b, heads)
  }

  /// The geometry a drag from `a` to `b` makes (geometry.ts `shapeFromDrag` without Shift): a line's two rounded ends,
  /// or a rounded box at least 1 × 1.
  static func shapeFromDrag(_ kind: String, _ a: CGPoint, _ b: CGPoint) -> (rect: [Double]?, from: [Double]?, to: [Double]?) {
    let r2 = InkTextLayoutEngine.round2
    if kind == "line" || kind == "arrow" { return (nil, [r2(a.x), r2(a.y)], [r2(b.x), r2(b.y)]) }
    let x0 = min(a.x, b.x), y0 = min(a.y, b.y), x1 = max(a.x, b.x), y1 = max(a.y, b.y)
    return ([r2(x0), r2(y0), max(1, r2(x1 - x0)), max(1, r2(y1 - y0))], nil, nil)
  }

  /// What a note or a shape placed with a tap (`moved` false) or a drag looks like before the board shows it: the
  /// browser's creation gesture (WhiteboardSurface.tsx, gesture `create`); src/ink/objects/kinds.ts `placedPayload`
  /// makes the payload the same way.
  static func placed(_ spec: InkTextSpec, tool: String, start: CGPoint, end: CGPoint, moved: Bool) -> InkTextSpec {
    var spec = spec
    if tool == "sticky" {
      let side = stickyDefaultSide
      var r = moved ? shapeFromDrag("rect", start, end).rect! : [InkTextLayoutEngine.round2(start.x - side / 2), InkTextLayoutEngine.round2(start.y - side / 2), side, side]
      r[2] = max(r[2], stickyMinSide)
      r[3] = max(r[3], stickyMinSide)
      return withRect(spec, r)
    }
    let kind = String(tool.dropFirst("shape:".count))
    let w = shapeDefault.width, h = shapeDefault.height
    let line = kind == "line" || kind == "arrow"
    let to = moved ? end : line ? CGPoint(x: start.x + w, y: start.y) : CGPoint(x: start.x + w / 2, y: start.y + h / 2)
    let from = moved || line ? start : CGPoint(x: start.x - w / 2, y: start.y - h / 2)
    let geometry = shapeFromDrag(kind, from, to)
    spec.shape = kind
    spec.rect = geometry.rect
    spec.from = geometry.from
    spec.to = geometry.to
    if line { spec.fill = nil }
    return spec
  }

  /// A note's text box: its rectangle less the padding (text.ts `stickyInner`).
  static func stickyInner(_ r: CGRect, size: Double) -> CGRect {
    let pad = size * stickyPadding
    return CGRect(x: r.minX + pad, y: r.minY + pad, width: max(0, r.width - 2 * pad), height: max(0, r.height - 2 * pad))
  }

  /// The height a note needs for its text (at least its own height; text.ts `stickyFitHeight`).
  static func stickyFitHeight(text: String, size: Double, rect r: CGRect, measure: InkTextLayoutEngine.Measure) -> Double {
    let inner = stickyInner(r, size: size)
    let layout = InkTextLayoutEngine.layout(text, size: size, width: max(1, inner.width), measure: measure)
    return min(100_000, max(r.height, layout.height + 2 * size * stickyPadding))
  }

  /// The sizes Style offers for a note (style.ts `STICKY_SIZES`).
  static let stickySizes: [Double] = [14, 20, 28, 40]

  /// The height a note needs at each of `stickySizes`: what a size picked in Style grows it to.
  static func fits(text: String, rect r: CGRect, measure: InkTextLayoutEngine.Measure) -> [Double: Double] {
    Dictionary(uniqueKeysWithValues: stickySizes.map { ($0, stickyFitHeight(text: text, size: $0, rect: r, measure: measure)) })
  }

  /// A note or a closed shape with another box; a note's words follow into the new padding.
  static func withRect(_ spec: InkTextSpec, _ r: [Double]) -> InkTextSpec {
    var spec = spec
    spec.rect = r
    if spec.objectKind == .sticky, let box = rect(r) {
      let inner = stickyInner(box, size: spec.size)
      spec.x = inner.minX
      spec.y = inner.minY
      spec.width = max(1, inner.width)
    }
    return spec
  }

  /// An item moved by `dx`, `dy` (any kind).
  static func translated(_ spec: InkTextSpec, dx: Double, dy: Double) -> InkTextSpec {
    var spec = spec
    spec.x += dx
    spec.y += dy
    if let r = spec.rect, r.count == 4 { spec.rect = [r[0] + dx, r[1] + dy, r[2], r[3]] }
    if let p = spec.from, p.count == 2 { spec.from = [p[0] + dx, p[1] + dy] }
    if let p = spec.to, p.count == 2 { spec.to = [p[0] + dx, p[1] + dy] }
    if let b = spec.bounds, b.count == 4 { spec.bounds = [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy] }
    return spec
  }

  /// A note or a closed shape mapped from one box onto another (a handle drag: geometry.ts `mapRect`, minimum 1 for a
  /// note and 0 for a shape).
  static func mapped(_ spec: InkTextSpec, from: CGRect, to: CGRect) -> InkTextSpec {
    guard let r = spec.rect, r.count == 4 else { return spec }
    let m = InkTextHandle.boxToBox(from, to)
    let x0 = m[0] * r[0] + m[4], y0 = m[3] * r[1] + m[5]
    let w = m[0] * r[2], h = m[3] * r[3]
    let minimum = spec.objectKind == .sticky ? 1.0 : 0
    return withRect(spec, [min(x0, x0 + w), min(y0, y0 + h), max(minimum, abs(w)), max(minimum, abs(h))])
  }

  /// The handles of an item: a text's six, eight on a note, a rectangle and an ellipse; a line's ends are dragged
  /// instead, and a placeholder has none.
  static func handles(_ spec: InkTextSpec) -> [InkTextHandle] {
    switch spec.objectKind {
    case .text: InkTextHandle.text
    case .sticky: InkTextHandle.allCases
    case .shape: isLine(spec) ? [] : InkTextHandle.allCases
    case .other: []
    }
  }
}
