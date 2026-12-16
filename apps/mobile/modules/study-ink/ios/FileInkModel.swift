import Foundation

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

  /// Match the reader's hasPressure and highlighter override, including for existing File strokes.
  var usesPressure: Bool {
    guard tool != .highlighter else { return false }
    var low = Double.infinity, high = -Double.infinity
    for point in points where point.count > 2 {
      low = min(low, point[2])
      high = max(high, point[2])
      if high - low > 0.05 { return true }
    }
    return false
  }

  func validate() throws {
    guard width > 0, width <= 0.2, (1...5_000).contains(points.count),
          Self.palette[color] != nil || color.range(of: "^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$", options: .regularExpression) != nil,
          points.allSatisfy({ (2...4).contains($0.count) && $0.prefix(3).allSatisfy { (0...1).contains($0) }
            && ($0.count < 4 || (0...86_400_000).contains($0[3])) }) else { throw InkFailure("Invalid File ink stroke") }
  }
}

/// Clipping captured File strokes to the page box, as plain Swift so it can be tested on the Mac
/// (test/ink/InkModelTests.swift).
enum FileInkClip {
  /// One File point. Pressure and time are optional per point, as stored: `[x, y, pressure?, time?]`.
  struct Sample: Equatable {
    var x: Double
    var y: Double
    var pressure: Double?
    var time: Double?

    /// Capture only, in screen points. Clamped pressure cannot recover a diameter outside the reader's range.
    var diameter: Double = 0

    // Keep clipping and deduplication based on the same four stored channels.
    func sameStoredPoint(as other: Self) -> Bool {
      x == other.x && y == other.y && pressure == other.pressure && time == other.time
    }

    /// A new boundary point between two samples. A channel only one of them has keeps that one's value.
    func interpolate(to end: Self, _ t: Double) -> Self {
      if t == 0 { return self }
      if t == 1 { return end }
      func mix(_ a: Double?, _ b: Double?) -> Double? {
        guard let a else { return b }
        guard let b else { return a }
        return a + (b - a) * t
      }
      return Self(x: x + (end.x - x) * t, y: y + (end.y - y) * t, pressure: mix(pressure, end.pressure),
                  time: mix(time, end.time), diameter: diameter + (end.diameter - diameter) * t)
    }
  }

  /// The parts of a polyline inside the unit square, with intersections interpolated instead of pinned to the edge.
  static func runs(_ points: [Sample]) -> [[Sample]] {
    if points.count == 1 {
      let point = points[0]
      return (0...1).contains(point.x) && (0...1).contains(point.y) ? [points] : []
    }
    var result = [[Sample]]()
    var run = [Sample]()
    func flush() {
      if !run.isEmpty { result.append(run); run = [] }
    }
    for (a, b) in zip(points, points.dropFirst()) {
      let dx = b.x - a.x, dy = b.y - a.y
      var low = 0.0, high = 1.0
      for (direction, distance) in [(-dx, a.x), (dx, 1 - a.x), (-dy, a.y), (dy, 1 - a.y)] {
        if direction == 0, distance < 0 { low = .infinity; break }
        if direction < 0 { low = max(low, distance / direction) }
        if direction > 0 { high = min(high, distance / direction) }
      }
      guard low <= high else { flush(); continue }
      let start = a.interpolate(to: b, low)
      if run.last?.sameStoredPoint(as: start) != true { flush(); run.append(start) }
      let end = a.interpolate(to: b, high)
      if !start.sameStoredPoint(as: end) { run.append(end) }
      if high < 1 { flush() }
    }
    flush()
    return result
  }
}
