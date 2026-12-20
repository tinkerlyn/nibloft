import Foundation

// Lays out the cases in the JSON file named by INK_TEXT_CASES with InkTextLayout.swift and a fixed-width measure
// (a scalar is 0.6 × size wide), and prints the results as JSON. test/ink/text-items.test.ts lays the same cases out
// with the browser's own `layoutText` and the same measure, and compares. Also checks the handles and the input limit.

struct Case: Decodable {
  var text: String
  var size: Double
  var width: Double?
}

let measure: InkTextLayoutEngine.Measure = { text, size in Double(text.unicodeScalars.count) * size * 0.6 }

func check(_ condition: Bool, _ message: String) {
  if !condition {
    FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
    exit(1)
  }
}

// Handles: a corner keeps proportions and the opposite corner; a side keeps the other side.
let box = CGRect(x: -40, y: 10, width: 100, height: 50)
let corner = InkTextHandle.se.resize(box, to: CGPoint(x: 160, y: 60), min: 1)
check(abs(corner.width - 200) < 1e-9 && abs(corner.height - 100) < 1e-9 && corner.minX == -40 && corner.minY == 10, "se corner scales about nw")
let west = InkTextHandle.w.resize(box, to: CGPoint(x: 30, y: 999), min: 1)
check(west.minX == 30 && west.maxX == 60 && west.minY == 10 && west.height == 50, "w side keeps the east side")
let pinned = InkTextHandle.e.resize(box, to: CGPoint(x: -500, y: 0), min: 4)
check(pinned.width == 4, "a side never turns the box inside out")
let m = InkTextHandle.boxToBox(box, corner)
check(m == [2, 0, 0, 2, 40, -10], "boxToBox maps one box onto the other: \(m)")
check(InkTextLayoutEngine.placement(tap: CGPoint(x: 10.005, y: -100), size: 24) == CGPoint(x: 10.01, y: -114.4), "a tap is the middle of the first line")

// The editor's limit counts Unicode scalars, not UTF-16 units.
let emoji = String(repeating: "😀", count: 9_999)
check(InkTextIntent.fits(emoji, replacing: NSRange(location: 0, length: 0), with: "a"), "10,000 scalars fit")
check(!InkTextIntent.fits(emoji, replacing: NSRange(location: 0, length: 0), with: "ab"), "10,001 scalars do not")
check(InkTextIntent.fits(emoji + "a", replacing: NSRange(location: 0, length: 2), with: "b"), "a replacement counts what it removes")
check(!InkTextIntent.fits(emoji + "a", replacing: NSRange(location: 0, length: 2), with: "bc"), "and what it adds")

guard let path = ProcessInfo.processInfo.environment["INK_TEXT_CASES"],
      let data = FileManager.default.contents(atPath: path),
      let cases = try? JSONDecoder().decode([Case].self, from: data) else {
  FileHandle.standardError.write(Data("FAILED: no cases\n".utf8))
  exit(1)
}
var out: [[String: Any]] = []
for c in cases {
  let layout = InkTextLayoutEngine.layout(c.text, size: c.size, width: c.width, measure: measure)
  out.append([
    "lines": layout.lines.map { ["text": $0.text, "width": $0.width] },
    "width": layout.width,
    "height": layout.height,
    "offsets": ["left", "center", "right"].map { align in layout.lines.map { InkTextLayoutEngine.lineOffset($0, boxWidth: layout.width, align: align) } },
  ])
}
let json = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
print(String(data: json, encoding: .utf8)!)
