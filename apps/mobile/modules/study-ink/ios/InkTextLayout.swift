import CoreGraphics
import Foundation

/// An item of a Notebook sheet or a Whiteboard as the page sends it (src/ink/objects/text.ts `NativeText`), in world
/// units: a sheet is 1,000 units wide with a top-left origin, a board has any origin and negative coordinates. Every
/// item carries a text's fields (a note's words inside its padding); a note adds its box and opaque fill, a shape its
/// geometry and stroke, and an item this iPad cannot draw (`other`) the box of its placeholder.
struct InkTextSpec: Decodable, Equatable {
  var id: String
  var rev: Int
  var x: Double
  var y: Double
  var text: String
  var size: Double
  /// `#rrggbbaa`, already resolved for the theme.
  var color: String
  var width: Double?
  var align: String?
  var pending: Bool
  /// "text" (when absent), "sticky", "shape" or "other".
  var kind: String? = nil
  /// A note's box, a rectangle's or an ellipse's: `[x, y, w, h]`.
  var rect: [Double]? = nil
  /// A note's opaque colour, a closed shape's fill, `#rrggbbaa`.
  var fill: String? = nil
  /// "rect", "ellipse", "line" or "arrow".
  var shape: String? = nil
  var from: [Double]? = nil
  var to: [Double]? = nil
  /// An arrow's heads: "end" or "both".
  var heads: String? = nil
  var strokeWidth: Double? = nil
  /// A placeholder's box: `[left, top, right, bottom]`.
  var bounds: [Double]? = nil

  var objectKind: InkObjectKind { InkObjectKind(rawValue: kind ?? "text") ?? .other }
}

enum InkObjectKind: String {
  case text, sticky, shape, other
}

/// What the page sends the text layer (`texts`): the items of the scope in drawing order, and the strings it shows.
struct InkTextsUpdate: Decodable {
  var version: Int
  var items: [InkTextSpec]
  /// The default style of a new text: `size` in ink units, `color` the stored value and `display` its colour now.
  var style: InkTextStyle
  var labels: [String: String]
}

struct InkTextStyle: Decodable, Equatable {
  var size: Double
  var color: String
  var display: String
  /// What a note being placed looks like until the board shows it.
  var sticky: InkStickyStyle? = nil
  /// What a shape being placed looks like until the board shows it.
  var shape: InkShapeStyle? = nil
  /// The colour of a note's shadow in this theme (draw.ts `drawSticky`).
  var noteShadow: String? = nil
}

struct InkStickyStyle: Decodable, Equatable {
  var size: Double
  /// The note's opaque colour, `#rrggbbaa`.
  var fill: String
  /// Its words' colour.
  var color: String
}

struct InkShapeStyle: Decodable, Equatable {
  var color: String
  var width: Double
  var fill: String? = nil
}

struct InkTextLine: Equatable {
  var text: String
  /// Advance width without the spaces hanging at the end.
  var width: Double
}

struct InkTextLayout: Equatable {
  var lines: [InkTextLine]
  /// The box: the wrapping width, or the longest line's when there is none.
  var width: Double
  var height: Double
  var size: Double
}

/// How a text box is set, the browser's rules (apps/web/src/surface/whiteboard/text.ts, docs/SURFACE_SYNC.md "Drawing
/// text"): lines 1.2 × size apart, LF starts a line, a TAB is four spaces, greedy wrapping at U+0020 with the spaces at
/// a line's end hanging outside it, and a word wider than the box broken between extended grapheme clusters. The
/// measuring function is injected: the app measures with Core Text, the checks with a fixed-width stand-in, and
/// test/ink/text-items.test.ts compares the result with the browser's own `layoutText`.
enum InkTextLayoutEngine {
  /// Backing pixels per ink unit for a text view: sharp at the camera's zoom while on screen, never more than
  /// `maxSide` pixels along its longer side, and 1 off screen (it is drawn again when it comes into view).
  static let maxPixelSide: CGFloat = 2048
  static func pixelScale(side: CGFloat, screenScale: CGFloat, cameraScale: CGFloat, visible: Bool) -> CGFloat {
    guard visible else { return 1 }
    return max(1, min(screenScale * cameraScale, maxPixelSide / max(1, side)))
  }

  typealias Measure = (String, Double) -> Double
  static let lineHeight = 1.2
  private static let space: Unicode.Scalar = " "

  static func trailingSpacesRemoved(_ text: String) -> String {
    var scalars = Array(text.unicodeScalars)
    while scalars.last == space { scalars.removeLast() }
    return String(String.UnicodeScalarView(scalars))
  }

  /// `/[^ ]+ *| +/g`: runs of other characters with the spaces after them, or a leading run of spaces.
  static func words(_ paragraph: String) -> [String] {
    var out: [String] = []
    var current = String.UnicodeScalarView()
    var inSpaces = false
    for scalar in paragraph.unicodeScalars {
      if scalar == space {
        current.append(scalar)
        inSpaces = true
      } else {
        if inSpaces || (current.isEmpty == false && current.last == space) {
          out.append(String(current))
          current = String.UnicodeScalarView()
        }
        inSpaces = false
        current.append(scalar)
      }
    }
    if !current.isEmpty { out.append(String(current)) }
    return out
  }

  private static func breakWord(_ word: String, size: Double, width: Double, measure: Measure) -> [String] {
    var out: [String] = []
    var line = ""
    for character in word {
      if !line.isEmpty && measure(line + String(character), size) > width {
        out.append(line)
        line = ""
      }
      line.append(character)
    }
    if !line.isEmpty { out.append(line) }
    return out
  }

  static func wrap(_ paragraph: String, size: Double, width: Double, measure: Measure) -> [String] {
    var words = words(paragraph)
    if words.isEmpty { words = [""] }
    var lines: [String] = []
    var line = ""
    for word in words {
      let visible = trailingSpacesRemoved(word)
      if !line.isEmpty && measure(line + visible, size) > width {
        lines.append(line)
        line = ""
      }
      if line.isEmpty && measure(visible, size) > width {
        let pieces = breakWord(visible, size: size, width: width, measure: measure)
        lines.append(contentsOf: pieces.dropLast())
        let suffix = String(String.UnicodeScalarView(word.unicodeScalars.dropFirst(visible.unicodeScalars.count)))
        line = (pieces.last ?? "") + suffix
        continue
      }
      line += word
    }
    lines.append(line)
    return lines
  }

  static func layout(_ text: String, size: Double, width: Double?, measure: Measure) -> InkTextLayout {
    var lines: [InkTextLine] = []
    var paragraph = String.UnicodeScalarView()
    var paragraphs: [String] = []
    for scalar in text.unicodeScalars {
      if scalar == "\n" { paragraphs.append(String(paragraph)); paragraph = String.UnicodeScalarView() } else { paragraph.append(scalar) }
    }
    paragraphs.append(String(paragraph))
    for raw in paragraphs {
      let expanded = raw.replacingOccurrences(of: "\t", with: "    ")
      let parts = (width.map { $0 > 0 } ?? false) ? wrap(expanded, size: size, width: width!, measure: measure) : [expanded]
      for part in parts { lines.append(InkTextLine(text: part, width: measure(trailingSpacesRemoved(part), size))) }
    }
    let longest = lines.reduce(0) { max($0, $1.width) }
    return InkTextLayout(lines: lines, width: width ?? longest, height: Double(lines.count) * size * lineHeight, size: size)
  }

  /// Where a line starts in its box for an alignment (`lineOffset`).
  static func lineOffset(_ line: InkTextLine, boxWidth: Double, align: String?) -> Double {
    switch align {
    case "center": (boxWidth - line.width) / 2
    case "right": boxWidth - line.width
    default: 0
    }
  }

  /// The box a text covers, never empty so that an empty box can still be hit (`textBox`).
  static func box(_ spec: InkTextSpec, layout: InkTextLayout) -> CGRect {
    CGRect(x: spec.x, y: spec.y, width: max(layout.width, spec.size * 0.5), height: max(layout.height, spec.size * lineHeight))
  }

  /// The top-left of a new text placed with a tap: the tap is the middle of its first line (WhiteboardSurface.tsx).
  static func placement(tap: CGPoint, size: Double) -> CGPoint {
    CGPoint(x: round2(tap.x), y: round2(tap.y - size * lineHeight / 2))
  }

  /// geometry.ts `round`: `Math.round(value × 100) / 100`, halves rounded up (-99.995 is -99.99), and never -0.
  static func round2(_ value: Double) -> Double { (value * 100 + 0.5).rounded(.down) / 100 + 0 }
}

/// The selection handles of an item and what dragging one does, as the browser's (geometry.ts `resizeBox`,
/// `boxToBox`; WhiteboardSurface.tsx `TEXT_HANDLES`): on a text a corner scales it with its size and a side sets its
/// wrapping width; a note, a rectangle and an ellipse have all eight and resize freely. There is no rotation.
enum InkTextHandle: String, CaseIterable {
  case nw, ne, se, sw, e, w, n, s

  /// A text's six handles (WhiteboardSurface.tsx `TEXT_HANDLES`).
  static let text: [InkTextHandle] = [.nw, .ne, .se, .sw, .e, .w]

  var isCorner: Bool { rawValue.count == 2 }

  func point(in box: CGRect) -> CGPoint {
    let x = rawValue.contains("w") ? box.minX : rawValue.contains("e") ? box.maxX : box.midX
    let y = rawValue.contains("n") ? box.minY : rawValue.contains("s") ? box.maxY : box.midY
    return CGPoint(x: x, y: y)
  }

  /// The box after dragging this handle to `p`: the opposite side or corner stays, the box keeps at least `min` and a
  /// corner keeps its proportions where `keepAspect` (a text's corners: the default).
  func resize(_ box: CGRect, to p: CGPoint, min minimum: Double, keepAspect: Bool? = nil) -> CGRect {
    var x0 = box.minX, y0 = box.minY, x1 = box.maxX, y1 = box.maxY
    let h = rawValue
    if h.contains("w") { x0 = Swift.min(p.x, x1 - minimum) }
    if h.contains("e") { x1 = Swift.max(p.x, x0 + minimum) }
    if h.contains("n") { y0 = Swift.min(p.y, y1 - minimum) }
    if h.contains("s") { y1 = Swift.max(p.y, y0 + minimum) }
    if keepAspect ?? isCorner, isCorner {
      let w0 = box.width, h0 = box.height
      let k = Swift.max((x1 - x0) / Swift.max(1e-9, w0), (y1 - y0) / Swift.max(1e-9, h0), minimum / Swift.max(1e-9, Swift.min(w0, h0)))
      let w = w0 * k, hh = h0 * k
      if h.contains("w") { x0 = x1 - w } else { x1 = x0 + w }
      if h.contains("n") { y0 = y1 - hh } else { y1 = y0 + hh }
    }
    return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
  }

  /// The scale and translation mapping one box onto another, `[a, b, c, d, tx, ty]`.
  static func boxToBox(_ from: CGRect, _ to: CGRect) -> [Double] {
    let sx = from.width == 0 ? 1 : to.width / from.width
    let sy = from.height == 0 ? 1 : to.height / from.height
    return [sx, 0, 0, sy, to.minX - sx * from.minX, to.minY - sy * from.minY]
  }
}

/// The intents the text layer sends the page (src/ink/objects/text.ts `TextIntent`), as JSON.
enum InkTextIntent {
  static func json(_ object: [String: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(object), let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// Whether the commit made as the app goes to the background waits for the editing to end: an emptied existing
  /// text, whose commit is a delete while its editor is still open. A new empty text is never made anyway, and an
  /// emptied note is kept, so both commit as usual.
  static func defersBackgroundCommit(kind: InkObjectKind, isNew: Bool, text: String) -> Bool {
    kind == .text && !isNew && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  /// At most this many Unicode scalars in a text (docs/SURFACE_SYNC.md "Limits"): the editor refuses typing or pasting more.
  static let maxScalars = 10_000

  /// Whether replacing `range` of `text` (UTF-16) with `replacement` keeps the text within `maxScalars`.
  static func fits(_ text: String, replacing range: NSRange, with replacement: String) -> Bool {
    let current = text as NSString
    guard range.location != NSNotFound, range.location + range.length <= current.length else { return false }
    let removed = current.substring(with: range).unicodeScalars.count
    return text.unicodeScalars.count - removed + replacement.unicodeScalars.count <= maxScalars
  }
}

/// Who may change texts on a surface view: never a read-only page, and only where texts are editable at all (a
/// Whiteboard; a Notebook sheet shows its texts read-only for now).
enum InkTextAccess {
  static func editable(readOnly: Bool, textsEditable: Bool) -> Bool { !readOnly && textsEditable }
  static func mode(textMode: Bool, readOnly: Bool, textsEditable: Bool) -> Bool { textMode && editable(readOnly: readOnly, textsEditable: textsEditable) }
}
