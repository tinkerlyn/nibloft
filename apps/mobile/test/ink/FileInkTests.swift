import AppKit
import PencilKit

typealias UIView = NSView
typealias UIColor = NSColor
struct UITraitCollection {
  enum Style { case light }
  let userInterfaceStyle: Style
}
extension NSColor {
  func resolvedColor(with _: UITraitCollection) -> NSColor { self }
  func getRed(_ r: inout CGFloat, green g: inout CGFloat, blue b: inout CGFloat, alpha a: inout CGFloat) -> Bool {
    r = redComponent; g = greenComponent; b = blueComponent; a = alphaComponent
    return true
  }
}

// Real PencilKit paths on macOS, with only the UIKit view and colour APIs adapted above.
func page(_ zoom: Double) -> PDFInkSpace {
  PDFInkSpace(box: CGRect(x: 0, y: 0, width: 1000, height: 1000)) { CGPoint(x: $0.x * zoom, y: $0.y * zoom) }!
}
func line(_ sizes: [Double], ink: PKInk.InkType = .pen, xs: [Double] = [], scale: Double = 1) -> PKStroke {
  let points = sizes.enumerated().map { i, size in
    PKStrokePoint(location: CGPoint(x: xs.isEmpty ? Double(100 + i * 50) : xs[i], y: 100), timeOffset: Double(i) / 100,
                  size: CGSize(width: size, height: size), opacity: 1, force: i.isMultiple(of: 2) ? 0.1 : 0.9,
                  azimuth: 0, altitude: .pi / 2)
  }
  return PKStroke(ink: PKInk(ink), path: PKStrokePath(controlPoints: points, creationDate: Date()),
                  transform: CGAffineTransform(scaleX: scale, y: scale))
}

var failures = 0
func near(_ actual: Double, _ expected: Double, line: Int = #line) {
  if abs(actual - expected) < 0.0001 { return }
  failures += 1
  print("FAIL line \(line): got \(actual), expected \(expected)")
}
let space = page(1)
let pen = InkToolState(width: 2)
func even(_ stroke: FileInkStroke, _ diameter: Double, in space: PDFInkSpace) {
  near(stroke.width * space.pageWidth, diameter)
  near(FileInkOutline.path(stroke, space: space).boundingBoxOfPath.height, diameter)
  let projection = PencilInk.rebuildFile(stroke, space: space)
  for point in projection.path { near(InkNib.renderedDiameter(point, ink: projection.ink.inkType), diameter) }
}

// A pen point of size 3.4 paints 2.8 points. Nominal width 2 used to survive lift instead.
for (ink, size, diameter) in [(PKInk.InkType.pen, 3.4, 2.8), (.monoline, 2.5, 1.0), (.pencil, 2, 3.19), (.marker, 8, 3.8)] {
  let captured = try PencilInk.captureFile(line([size, size], ink: ink), space: space, tool: pen)
  precondition(captured.count == 1 && captured[0].points.count == 2)
  even(captured[0], diameter, in: space)
  even(captured[0], diameter * 2, in: page(2))
}
even(try PencilInk.captureFile(line([3.4], scale: 2), space: space, tool: pen)[0], 5.6, in: space)
even(try PencilInk.captureFile(line([3.4, 3.44]), space: space, tool: pen)[0], 2.84, in: space)
// A 0.08 range becomes 0.04 when clipped. The new boundary contributes its interpolated diameter.
even(try PencilInk.captureFile(line([3.4, 3.48], xs: [500, 1500]), space: space, tool: pen)[0], 2.84, in: space)

// Interpolate the already clamped pressure at the boundary, retaining variable width and timing.
let variable = try PencilInk.captureFile(line([3, 4], xs: [500, 1500]), space: space, tool: pen)[0]
precondition(variable.points == [[0.5, 0.9, 0.5, 0], [1, 0.9, 0.75, 5]])
near(variable.width * space.pageWidth, 2)
near(InkNib.renderedDiameter(PencilInk.rebuildFile(variable, space: space).path[1], ink: .pen), 2.5)

// The stroke varies, but each of its two visible pieces is even. Keep both in one annotation.
let input = line([3.4, 3.4, 2.6, 2.6], xs: [500, 1500, 1500, 500])
let items = try InkSpace.pdf(page: 0, space: space).capture(input, tool: pen)
let runs = items[0].anchor!.strokes
precondition(items.count == 1 && runs.count == 2 && runs.allSatisfy { $0.points.map { $0[3] } == [0, 5] })
even(runs[0], 2.8, in: space)
even(runs[1], 1.2, in: space)

// A legacy even line still renders at its authored width. Replaying a snapshot keeps each item once.
let legacy = FileInkStroke(tool: .pen, color: "blue", width: 0.002, points: [[0.1, 0.1, 0.9], [0.2, 0.1, 0.9]])
even(legacy, 2, in: space)
let old = InkItem(id: "old", anchor: FileInkAnchor(pages: [.init(page: 0)], strokes: [legacy]))
let commit = InkCommit(endedAtMs: 1, kind: .stroke, edits: [InkEdit(items: items)])
for snapshot in [[old], [old] + items] {
  let update = InkUpdate(id: "remote", clear: true, edits: [InkEdit(items: snapshot)])
  let next = try InkViewState.applying(update, to: [old] + items, unconfirmed: [commit])
  precondition(next.items == [old] + items)
}

// The marker picker selects a constant-width round highlighter, even if its live pen nib hits a limit.
for zoom in [0.55, 1, 2.4] {
  for width in [7.5, 10, 12, 16, 24, 60] {
    let tool = InkToolState(mode: .highlighter, annotationColor: "yellow", width: width, scale: zoom)
    let nib = tool.pencilTool as! PKInkingTool
    let stroke = try PencilInk.captureFile(line([nib.width, nib.width], ink: nib.inkType), space: page(zoom), tool: tool)[0]
    precondition(stroke.tool == .highlighter && stroke.color == "yellow")
    even(stroke, width * zoom, in: page(zoom))
    even(stroke, width, in: space)
  }
}
if failures == 0 { print("all checks passed") }
