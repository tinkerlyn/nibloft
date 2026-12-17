import PencilKit
import UIKit

enum InkSpace {
  case pdf(page: Int, space: PDFInkSpace)
  case surface(scale: CGFloat, origin: CGPoint, dark: Bool = false)

  func project(_ item: InkItem) throws -> [PKStroke] {
    switch self {
    case .pdf(let page, let space):
      guard let anchor = item.anchor, anchor.pages.first?.page == page else { return [] }
      return anchor.strokes.enumerated().map { index, stroke in
        PencilInk.rebuildFile(stroke, space: space, seed: Self.projectionSeed(item.id, index: index))
      }
    case .surface(let scale, let origin, let dark):
      guard let payload = item.payload else { return [] }
      let decoded = try InkCodec.decodeBase64(payload.data)
      var transform = payload.matrix
      transform.tx = transform.tx * scale + origin.x
      transform.ty = transform.ty * scale + origin.y
      return [PencilInk.rebuildPacked(decoded, scale: scale, transform: transform, fallbackSeed: Self.projectionSeed(item.id, index: 0), dark: dark)]
    }
  }

  /// How canvas points of this camera move to `other`'s when strokes can follow by a transform instead of being projected
  /// again: the same page or appearance, and only zoom and position changed. Nil otherwise.
  func transform(to other: InkSpace) -> CGAffineTransform? {
    switch (self, other) {
    case let (.surface(scale, origin, dark), .surface(nextScale, nextOrigin, nextDark)):
      guard dark == nextDark, scale > 0, nextScale > 0 else { return nil }
      if scale == nextScale && origin == nextOrigin { return .identity }
      let k = nextScale / scale
      return CGAffineTransform(a: k, b: 0, c: 0, d: k, tx: nextOrigin.x - k * origin.x, ty: nextOrigin.y - k * origin.y)
    case let (.pdf(page, space), .pdf(nextPage, nextSpace)):
      guard page == nextPage else { return nil }
      if space.isClose(to: nextSpace) { return .identity }
      let move = space.canvasToNormalized.concatenating(nextSpace.normalizedToCanvas)
      return Self.isUniform(move) ? move : nil
    default:
      return nil
    }
  }

  /// Whether a captured stroke can keep standing for the items captured from it: one item whose points are the
  /// stroke's, one for one, so the path ranges of a bitmap erase on the stroke address the item's points, and (File)
  /// whose widths it paints: what was drawn is what is opened again.
  func fits(_ stroke: PKStroke, _ items: [InkItem]) -> Bool {
    guard stroke.mask == nil, items.count == 1 else { return false }
    switch self {
    case .pdf(_, let space):
      guard let strokes = items[0].anchor?.strokes, strokes.count == 1 else { return false }
      return PencilInk.paintsAsStored(stroke, strokes[0], space: space)
    case .surface:
      guard let payload = items[0].payload, let decoded = try? InkCodec.decodeBase64(payload.data) else { return false }
      return decoded.points.count == stroke.path.count
    }
  }

  func capture(_ stroke: PKStroke, tool: InkToolState) throws -> [InkItem] {
    switch self {
    case .pdf(let page, let space):
      let paths = try PencilInk.captureFile(stroke, space: space, tool: tool)
      guard !paths.isEmpty else { return [] }
      let anchor = FileInkAnchor(pages: [.init(page: page)], strokes: paths)
      try anchor.validate()
      return [InkItem(id: InkItem.newID(), anchor: anchor, color: tool.annotationColor)]
    case .surface(let scale, let origin, _):
      let m = stroke.transform
      // New PencilKit strokes normally start with the identity transform. Put
      // those points directly in board coordinates, including negative values.
      let transform = m.isIdentity ? nil : [Double(m.a), Double(m.b), Double(m.c), Double(m.d),
                                            (m.tx - origin.x) / scale, (m.ty - origin.y) / scale]
      let offset = m.isIdentity ? origin : .zero
      return try PencilInk.capturePacked(stroke, scale: scale, origin: offset, tool: tool).map { try Self.pack($0, transform: transform) }
    }
  }

  private static func pack(_ stroke: InkStroke, transform: [Double]?) throws -> InkItem {
    let data = try InkCodec.encode(stroke).base64EncodedString()
    return InkItem(id: InkItem.newID(), payload: .init(data: data, transform: transform))
  }

  func erase(_ original: [InkItem], projection: [[PKStroke]], result: [PKStroke], partial: Bool) throws -> [InkEdit] {
    // PencilKit keeps the same path and transform when masking a bitmap-erased
    // stroke. Match paths in drawing order so equal duplicated paths stay ordered.
    var candidate = result.startIndex
    var edits = [InkEdit]()
    for (item, strokes) in zip(original, projection) where !strokes.isEmpty {
      var survivors = [[PKStroke]]()
      var changed = false
      for stroke in strokes {
        var matches = [PKStroke]()
        if candidate < result.endIndex && Self.samePath(stroke, result[candidate]) {
          matches.append(result[candidate])
          candidate += 1
          // A bitmap result can include several independently masked copies.
          if partial && matches[0].mask != nil {
            while candidate < result.endIndex, result[candidate].mask != nil, Self.samePath(stroke, result[candidate]) {
              matches.append(result[candidate]); candidate += 1
            }
          }
        }
        changed = changed || !Self.unchanged(stroke, survivors: matches)
        survivors.append(matches)
      }
      if changed, let edit = try erase(item, originals: strokes, survivors: survivors, partial: partial) { edits.append(edit) }
    }
    guard candidate == result.endIndex else { throw InkFailure("PencilKit returned an unrecognized erase result") }
    return edits
  }

  private func erase(_ item: InkItem, originals: [PKStroke], survivors: [[PKStroke]], partial: Bool) throws -> InkEdit? {
    switch self {
    case .pdf:
      guard var anchor = item.anchor else { return nil }
      var strokes = [FileInkStroke]()
      for index in survivors.indices {
        let parent = anchor.strokes[index]
        if Self.unchanged(originals[index], survivors: survivors[index]) {
          strokes.append(parent)
        } else if partial, !survivors[index].isEmpty, case .pdf(_, let space) = self {
          // What PencilKit kept of the stroke, or all of it when that cannot be read (`Corners.surviving`).
          if let ranges = Corners.surviving(survivors[index], copies: Corners.copies(parent, space: space)) {
            strokes += InkMask.file(parent, ranges: ranges)
          } else {
            strokes.append(parent)
          }
        }
      }
      if strokes == anchor.strokes { return nil }
      if strokes.isEmpty { return InkEdit(replace: item.id, items: [], base: item) }
      anchor.strokes = strokes
      anchor.native = nil
      try anchor.validate()
      return InkEdit(replace: item.id, items: [InkItem(id: item.id, anchor: anchor, color: item.color)], base: item)
    case .surface:
      guard let payload = item.payload else { return nil }
      if !partial { return InkEdit(replace: item.id, items: []) }
      guard Self.isUniform(payload.matrix) else { return nil }
      let parent = try InkCodec.decodeBase64(payload.data)
      let copies = Corners.copies(parent.points.map { ($0.x, $0.y, $0.w) })
      let kept = survivors.flatMap { $0 }
      if kept.isEmpty { return InkEdit(replace: item.id, items: []) }
      // What PencilKit kept of the stroke; all of it, unchanged, when that cannot be read (`Corners.surviving`).
      guard let ranges = Corners.surviving(kept, copies: copies) else { return nil }
      let fragments = InkMask.packed(parent, ranges: ranges)
      return InkEdit(replace: item.id, items: try fragments.map { try Self.pack($0, transform: payload.transform) })
    }
  }

  private static func projectionSeed(_ id: String, index: Int) -> UInt32 {
    id.utf8.reduce(2_166_136_261 ^ UInt32(index)) { ($0 ^ UInt32($1)) &* 16_777_619 }
  }

  static func isUniform(_ m: CGAffineTransform) -> Bool {
    let x = hypot(m.a, m.b), y = hypot(m.c, m.d)
    return x > 0 && y > 0 && abs(x - y) <= max(x, y) * 1e-8 && abs(m.a * m.c + m.b * m.d) <= x * y * 1e-8
  }

  private static func unchanged(_ original: PKStroke, survivors: [PKStroke]) -> Bool {
    survivors.count == 1 && original.mask?.cgPath == survivors[0].mask?.cgPath
  }

  private static func samePath(_ a: PKStroke, _ b: PKStroke) -> Bool {
    guard a.randomSeed == b.randomSeed, a.path.creationDate == b.path.creationDate, a.transform == b.transform,
          a.path.count == b.path.count else { return false }
    return zip(a.path, b.path).allSatisfy { $0.location == $1.location && $0.timeOffset == $1.timeOffset && $0.size == $1.size }
  }
}

/// Apply PencilKit's visible path intervals to the original portable samples.
/// Preserve unchanged metadata and interpolate only the new cut endpoints.
enum InkMask {
  static func packed(_ parent: InkStroke, ranges: [ClosedRange<CGFloat>]) -> [InkStroke] {
    slice(parent.points, ranges: ranges) { a, b, t in
      let force = interpolate(a.force, b.force, t)
      let altitude = interpolate(a.altitude, b.altitude, t)
      let azimuth: UInt8?
      if let first = a.azimuth, let last = b.azimuth {
        let delta = (Int(last) - Int(first) + 384) % 256 - 128
        azimuth = UInt8((Int((Double(first) + Double(delta) * t).rounded(.toNearestOrAwayFromZero)) + 256) % 256)
      } else { azimuth = nil }
      return InkPoint(x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), w: mix(a.w, b.w, t),
                      dt: Int(mix(Double(a.dt), Double(b.dt), t).rounded(.toNearestOrAwayFromZero)),
                      force: force, altitude: altitude, azimuth: azimuth)
    }.map { samples in
      let offset = samples[0].dt
      var child = parent
      child.t0 += offset
      child.points = samples.map { sample in
        var point = sample
        point.dt -= offset
        return point
      }
      return child
    }
  }

  static func file(_ parent: FileInkStroke, ranges: [ClosedRange<CGFloat>]) -> [FileInkStroke] {
    slice(parent.points, ranges: ranges) { a, b, t in
      zip(a, b).map { mix($0, $1, t) }
    }.map { samples in
      var child = parent
      let offset = samples[0].count == 4 ? samples[0][3] : 0
      child.points = samples.map { source in
        var point = source
        if point.count == 4 { point[3] = max(0, point[3] - offset) }
        return point
      }
      return child
    }
  }

  private static func slice<Point>(_ points: [Point], ranges: [ClosedRange<CGFloat>],
                                   interpolate: (Point, Point, Double) -> Point) -> [[Point]] {
    guard let last = points.indices.last else { return [] }
    func at(_ parameter: Double) -> Point {
      let before = Int(parameter.rounded(.down))
      let fraction = parameter - Double(before)
      return fraction == 0 ? points[before] : interpolate(points[before], points[before + 1], fraction)
    }
    return ranges.map { range in
      let lower = max(0, min(Double(last), Double(range.lowerBound)))
      let upper = max(lower, min(Double(last), Double(range.upperBound)))
      var samples = [at(lower)]
      let from = Int(lower.rounded(.down)) + 1
      let to = Int(upper.rounded(.up))
      if from < to { samples.append(contentsOf: points[from..<to]) }
      if upper > lower { samples.append(at(upper)) }
      return samples
    }
  }

  private static func mix(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }

  private static func interpolate(_ a: UInt8?, _ b: UInt8?, _ t: Double) -> UInt8? {
    guard let a, let b else { return nil }
    return UInt8(mix(Double(a), Double(b), t).rounded(.toNearestOrAwayFromZero))
  }
}

/// Stored points lie on the stroke: the web draws straight lines between them (docs/INK_FORMAT.md, "Rendering").
/// PencilKit draws a B-spline that only approaches its control points: at control point i it passes
/// (P[i-1] − 2·P[i] + P[i+1]) / 6 away. That cuts the corners of a sparse stroke drawn on the web (the corner of a check
/// mark by several points). A point where the spline would stray by more than a quarter of the stroke's width there is
/// given to PencilKit three times: the spline then runs straight into the point and out of it, as the web draws it.
/// Dense Pencil strokes stray by far less and are rebuilt one control point per stored point, as before.
///
/// A rebuilt stroke's path ranges (a bitmap erase) are read back in stored points with `storedRanges`.
enum Corners {
  /// How many control points each stored point (x, y and painted width in one isotropic unit) becomes: 1 or 3.
  static func copies(_ points: [(x: Double, y: Double, w: Double)]) -> [Int] {
    guard points.count > 2 else { return Array(repeating: 1, count: points.count) }
    return points.indices.map { index in
      guard index > 0, index < points.count - 1 else { return 1 }
      let a = points[index - 1], b = points[index], c = points[index + 1]
      let stray = hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y) / 6
      return stray > 0.25 * b.w ? 3 : 1
    }
  }

  /// The copies of a File stroke's points, measured on the page in its own width (normalized points are fractions of
  /// the page's width and height).
  static func copies(_ stroke: FileInkStroke, space: PDFInkSpace) -> [Int] {
    let width = max(1e-9, space.pageWidth)
    let aspect = hypot(space.normalizedToCanvas.c, space.normalizedToCanvas.d) / width
    let diameter = stroke.width
    let pressure = stroke.usesPressure
    return copies(stroke.points.map { sample in
      let painted = pressure ? diameter * (0.5 + (sample.count > 2 ? sample[2] : 0.5)) : diameter
      return (sample[0], sample[1] * aspect, painted)
    })
  }

  static func repeated<Point>(_ points: [Point], _ copies: [Int]) -> [Point] {
    guard copies.contains(where: { $0 != 1 }) else { return points }
    return zip(points, copies).flatMap { point, count in Array(repeating: point, count: count) }
  }

  /// The samples without exact repeats (a rebuilt corner): capturing a rebuilt stroke gives back its stored points.
  static func distinct(_ samples: [PKStrokePoint]) -> [PKStrokePoint] {
    var result = [PKStrokePoint]()
    for sample in samples {
      if let last = result.last, last.location == sample.location, last.timeOffset == sample.timeOffset, last.size == sample.size {
        continue
      }
      result.append(sample)
    }
    return result
  }

  /// What a bitmap erase left of one stroke, in stored points: the union of the path ranges of the masked copies PencilKit
  /// kept of it (`masked`, all with the stroke's path), or nil when they cannot be read and the stroke is kept whole:
  /// - a bound that is not a number, or a range whose ends are reversed;
  /// - no range at all, though PencilKit kept a copy because some of it still shows. PencilKit gives no range for a dot
  ///   or a tap it erased only in part, nor for one just beside the eraser (iPadOS 26.5 simulator, a 30-point bitmap
  ///   eraser and a 12-point dot: through its middle the dot was removed; over its lower half, and 3 points clear of
  ///   it, it was kept masked with no range; and macOS PencilKit gave none for a dot inside the mask).
  /// The stroke's ranges are sorted and merged first: copies may overlap, and PencilKit's order is not relied on.
  static func surviving(_ masked: [PKStroke], copies: [Int]) -> [ClosedRange<CGFloat>]? {
    guard let path = masked.first?.path, let ranges = storedRanges(masked.flatMap(\.maskedPathRanges), path: path, copies: copies),
          !ranges.isEmpty else { return nil }
    return ranges
  }

  /// A stroke's path ranges (a bitmap erase) in stored points, or nil if one cannot be read (`surviving`). The stroke has
  /// one control point per stored point (a captured stroke), or three for each corner (`copies`, a rebuilt one).
  static func storedRanges(_ stroke: PKStroke, copies: [Int]) -> [ClosedRange<CGFloat>]? {
    storedRanges(stroke.maskedPathRanges, path: stroke.path, copies: copies)
  }

  /// Path ranges in control points, read in stored points through one map that never decreases, so a range's two ends
  /// keep their order, ranges keep theirs, and none grows past the stroke's ends. A stroke with one control point per
  /// stored point maps one for one: its path parameter is the stored one. A rebuilt corner's copies run along the
  /// straight lines into and out of the corner (PencilKit draws those, as the web does); there a parameter maps to where
  /// the curve is, measured along that line, read from samples of the curve and never moving back. Measuring each end of
  /// a range on its own could swap them where the curve turns back (a tight reversal), and the swapped range trapped.
  ///
  /// The ranges are checked before anything is mapped: nil for a bound that is not a number or a range whose ends are
  /// reversed. An infinite bound is the stroke's end on its side (2...∞ runs from point 2 to the end). Ranges are sorted
  /// and merged where they overlap or meet, before and after the map.
  static func storedRanges(_ ranges: [ClosedRange<CGFloat>], path: PKStrokePath, copies: [Int]) -> [ClosedRange<CGFloat>]? {
    guard let parameters = checked(ranges, last: CGFloat(max(0, path.count - 1))) else { return nil }
    let last = CGFloat(max(0, copies.count - 1))
    guard path.count > 1, path.count != copies.count, copies.reduce(0, +) == path.count, copies.first == 1, copies.last == 1,
          copies.allSatisfy({ $0 == 1 || $0 == 3 }) else {
      // One control point per stored point, or a path that is not this stroke's: its parameters, within the stroke.
      let end = path.count == copies.count ? last : CGFloat(max(0, path.count - 1))
      return merged(parameters.map { min(end, $0.lowerBound)...min(end, $0.upperBound) })
    }
    var owners = [Int](), starts = [Int]()
    owners.reserveCapacity(path.count)
    for (point, count) in copies.enumerated() {
      starts.append(owners.count)
      owners += repeatElement(point, count: count)
    }
    /// How far the curve at parameter `t` is from stored point `from` towards the next one, from 0 to 1.
    func along(_ t: CGFloat, from: Int) -> CGFloat {
      let a = path[starts[from]].location, b = path[starts[from + 1]].location, here = path.interpolatedLocation(at: t)
      let dx = b.x - a.x, dy = b.y - a.y
      let length = dx * dx + dy * dy
      let fraction = ((here.x - a.x) * dx + (here.y - a.y) * dy) / length
      return length > 0 && fraction.isFinite ? min(1, max(0, fraction)) : 0
    }
    /// The stored segment that control segment k...k + 1 runs along: into a corner from the point before, or out of it.
    func segment(_ k: Int) -> Int {
      let owner = owners[k]
      if owners[k + 1] != owner { return owner }
      return k == starts[owner] ? owner - 1 : owner
    }
    // Each control point's place among the stored points: its own point, or a corner copy's place on its line.
    var places = [CGFloat]()
    places.reserveCapacity(path.count)
    for k in 0..<path.count {
      let owner = owners[k]
      var place = CGFloat(owner)
      if copies[owner] > 1 {
        if k == starts[owner] { place = CGFloat(owner - 1) + along(CGFloat(k), from: owner - 1) }
        if k == starts[owner] + copies[owner] - 1 { place = CGFloat(owner) + along(CGFloat(k), from: owner) }
      }
      places.append(max(places.last ?? 0, place))
    }
    let steps = 32
    func stored(_ parameter: CGFloat) -> CGFloat {
      // `checked` keeps every bound a number within the path.
      let t = min(CGFloat(path.count - 1), max(0, parameter))
      let k = min(path.count - 2, Int(t.rounded(.down)))
      let low = places[k], high = places[k + 1], u = t - CGFloat(k)
      if copies[owners[k]] == 1 && copies[owners[k + 1]] == 1 { return min(high, low + u * (high - low)) }
      let from = segment(k)
      var previous = low
      for step in 1...steps {
        let end = CGFloat(step) / CGFloat(steps)
        let next = step == steps ? high : min(high, max(previous, CGFloat(from) + along(CGFloat(k) + end, from: from)))
        let start = CGFloat(step - 1) / CGFloat(steps)
        if u <= end { return min(next, previous + (u - start) * CGFloat(steps) * (next - previous)) }
        previous = next
      }
      return high
    }
    return merged(parameters.map { range in
      // The map never decreases; `max` only absorbs rounding.
      let low = min(last, max(0, stored(range.lowerBound)))
      return low...min(last, max(low, stored(range.upperBound)))
    })
  }

  /// `ranges` within 0...last, an infinite bound taken as the end on its side, sorted and merged; nil if a bound is not a
  /// number or a range's ends are reversed. Reads the bounds before building any range from them.
  static func checked(_ ranges: [ClosedRange<CGFloat>], last: CGFloat) -> [ClosedRange<CGFloat>]? {
    var result = [ClosedRange<CGFloat>]()
    result.reserveCapacity(ranges.count)
    for range in ranges {
      let lower = range.lowerBound, upper = range.upperBound
      guard !lower.isNaN, !upper.isNaN, lower <= upper else { return nil }
      let low = min(last, max(0, lower)), high = min(last, max(0, upper))
      result.append(low...max(low, high))
    }
    return merged(result)
  }

  /// Sorted by their start, with ranges that overlap or meet joined.
  private static func merged(_ ranges: [ClosedRange<CGFloat>]) -> [ClosedRange<CGFloat>] {
    var result = [ClosedRange<CGFloat>]()
    for range in ranges.sorted(by: { ($0.lowerBound, $0.upperBound) < ($1.lowerBound, $1.upperBound) }) {
      if let previous = result.last, range.lowerBound <= previous.upperBound {
        result[result.count - 1] = previous.lowerBound...max(previous.upperBound, range.upperBound)
      } else {
        result.append(range)
      }
    }
    return result
  }
}
