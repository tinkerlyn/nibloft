import Foundation

// Runs the cases in the JSON file named by INK_OBJECT_CASES through InkObjectGeometry.swift (hit testing, drag
// geometry, a note's fit height, placing, resizing) with a fixed-width measure (a scalar is 0.6 × size wide), and
// prints the answers as JSON. test/ink/board-objects.test.ts answers the same cases with the browser's own functions
// and compares. Also checks the handles and when a background commit waits.

struct HitCase: Decodable {
  var spec: InkTextSpec
  var x: Double
  var y: Double
  var tolerance: Double
}

struct DragCase: Decodable {
  var kind: String
  var a: [Double]
  var b: [Double]
}

struct FitCase: Decodable {
  var text: String
  var size: Double
  var rect: [Double]
}

struct PlaceCase: Decodable {
  var tool: String
  var start: [Double]
  var end: [Double]
  var moved: Bool
}

struct ResizeCase: Decodable {
  var box: [Double]
  var handle: String
  var to: [Double]
  var min: Double
  var keepAspect: Bool
}

struct Cases: Decodable {
  var hits: [HitCase]
  var drags: [DragCase]
  var fits: [FitCase]
  var places: [PlaceCase]
  var resizes: [ResizeCase]
}

let measure: InkTextLayoutEngine.Measure = { text, size in Double(text.unicodeScalars.count) * size * 0.6 }
let empty = InkTextLayout(lines: [], width: 0, height: 0, size: 0)

func check(_ condition: Bool, _ message: String) {
  if !condition {
    FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
    exit(1)
  }
}

func spec(_ kind: String) -> InkTextSpec {
  var spec = InkTextSpec(id: "a", rev: 1, x: 0, y: 0, text: "", size: 20, color: "#000000ff", width: nil, align: nil, pending: false)
  spec.kind = kind
  return spec
}

// Handles: a text keeps its six, notes and closed shapes have eight, a line's ends are dragged instead, a placeholder
// has none.
check(InkObjectGeometry.handles(spec("text")) == InkTextHandle.text, "a text has six handles")
check(InkObjectGeometry.handles(spec("sticky")).count == 8, "a note has eight handles")
var line = spec("shape")
line.shape = "line"
check(InkObjectGeometry.handles(line).isEmpty, "a line has its ends instead")
var rect = spec("shape")
rect.shape = "rect"
check(InkObjectGeometry.handles(rect).count == 8, "a rectangle has eight handles")
check(InkObjectGeometry.handles(spec("other")).isEmpty, "a placeholder has none")
check(InkObjectGeometry.handles(spec("future")).isEmpty, "an unknown kind is a placeholder")

// The background commit: an emptied text waits for the editing to end (it would delete the text with its editor still
// open); a new empty text, an emptied note and anything with words commit as usual.
check(InkTextIntent.defersBackgroundCommit(kind: .text, isNew: false, text: " \n"), "an emptied text waits")
check(!InkTextIntent.defersBackgroundCommit(kind: .text, isNew: false, text: "a"), "a text with words commits")
check(!InkTextIntent.defersBackgroundCommit(kind: .text, isNew: true, text: ""), "a new empty text is never made anyway")
check(!InkTextIntent.defersBackgroundCommit(kind: .sticky, isNew: false, text: ""), "an emptied note is kept, so it commits")

// A finger picks a hairline from 12 points away at any zoom, and never picks a placeholder, even dead centre.
var hairline = spec("shape")
hairline.shape = "line"
hairline.from = [0, 0]
hairline.to = [100, 0]
hairline.strokeWidth = 0.1
for zoom in [0.5, 1, 4.0] {
  let tolerance = InkObjectGeometry.touchSlop / zoom
  check(InkObjectGeometry.hit(hairline, layout: empty, x: 50, y: 11.9 / zoom, tolerance: tolerance), "a hairline is hit 11.9 points away at zoom \(zoom)")
  check(!InkObjectGeometry.hit(hairline, layout: empty, x: 50, y: 12.5 / zoom, tolerance: tolerance), "and missed 12.5 points away at zoom \(zoom)")
}
var placeholder = spec("other")
placeholder.bounds = [0, 0, 100, 100]
check(!InkObjectGeometry.hit(placeholder, layout: empty, x: 50, y: 50, tolerance: 12), "a placeholder is never picked")

// Moving keeps every part of the geometry together.
var arrow = spec("shape")
arrow.shape = "arrow"
arrow.from = [0, 0]
arrow.to = [10, 5]
let moved = InkObjectGeometry.translated(arrow, dx: 3, dy: -2)
check(moved.from == [3, -2] && moved.to == [13, 3], "a line moves with both ends")
var note = spec("sticky")
note = InkObjectGeometry.withRect(note, [10, 20, 200, 100])
check(note.x == 22 && note.y == 32 && note.width == 176, "a note's words sit inside its padding")
let grown = InkObjectGeometry.mapped(note, from: CGRect(x: 10, y: 20, width: 200, height: 100), to: CGRect(x: 10, y: 20, width: 400, height: 50))
check(grown.rect == [10, 20, 400, 50] && grown.size == 20, "a note resized keeps its text size")

guard let path = ProcessInfo.processInfo.environment["INK_OBJECT_CASES"],
      let data = FileManager.default.contents(atPath: path) else {
  FileHandle.standardError.write(Data("FAILED: no cases\n".utf8))
  exit(1)
}
let cases: Cases
do { cases = try JSONDecoder().decode(Cases.self, from: data) } catch {
  FileHandle.standardError.write(Data("FAILED: \(error)\n".utf8))
  exit(1)
}

let point = { (p: [Double]) in CGPoint(x: p[0], y: p[1]) }
let hits = cases.hits.map { InkObjectGeometry.hit($0.spec, layout: empty, x: $0.x, y: $0.y, tolerance: $0.tolerance) }
let drags: [[String: Any]] = cases.drags.map {
  let g = InkObjectGeometry.shapeFromDrag($0.kind, point($0.a), point($0.b))
  if let r = g.rect { return ["rect": r] }
  return ["from": g.from ?? [], "to": g.to ?? []]
}
let fits = cases.fits.map {
  InkObjectGeometry.stickyFitHeight(text: $0.text, size: $0.size, rect: InkObjectGeometry.rect($0.rect)!, measure: measure)
}
let places: [[String: Any]] = cases.places.map {
  var base = spec($0.tool == "sticky" ? "sticky" : "shape")
  base.fill = "#ffffffff"
  let placed = InkObjectGeometry.placed(base, tool: $0.tool, start: point($0.start), end: point($0.end), moved: $0.moved)
  var out: [String: Any] = [:]
  if let r = placed.rect { out["rect"] = r }
  if let f = placed.from { out["from"] = f }
  if let t = placed.to { out["to"] = t }
  out["filled"] = placed.fill != nil
  return out
}
let resizes: [[Double]] = cases.resizes.map {
  let box = CGRect(x: $0.box[0], y: $0.box[1], width: $0.box[2] - $0.box[0], height: $0.box[3] - $0.box[1])
  let next = InkTextHandle(rawValue: $0.handle)!.resize(box, to: point($0.to), min: $0.min, keepAspect: $0.keepAspect)
  return [next.minX, next.minY, next.maxX, next.maxY]
}
// The sizes whose fit heights go with a selected note (what Style grows it to), each the fit height at that size.
let sized = InkObjectGeometry.fits(text: "a few words that wrap across the note", rect: CGRect(x: 0, y: 0, width: 120, height: 40), measure: measure)
let sizeFits = InkObjectGeometry.stickySizes.map { sized[$0]! }
let output: [String: Any] = ["hits": hits, "drags": drags, "fits": fits, "places": places, "resizes": resizes,
                             "stickySizes": InkObjectGeometry.stickySizes, "sizeFits": sizeFits]
let json = try! JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])
print(String(data: json, encoding: .utf8)!)
