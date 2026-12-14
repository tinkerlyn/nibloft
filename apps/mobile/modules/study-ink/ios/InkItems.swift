import PencilKit
import UIKit

struct InkItem: Codable, Equatable {
  struct Payload: Codable, Equatable {
    var data: String
    var transform: [Double]? = nil

    var matrix: CGAffineTransform {
      guard let m = transform else { return .identity }
      return CGAffineTransform(a: m[0], b: m[1], c: m[2], d: m[3], tx: m[4], ty: m[5])
    }

    func validate() throws {
      if let transform {
        guard transform.count == 6, transform.allSatisfy(\.isFinite),
              matrix.a * matrix.d - matrix.b * matrix.c != 0 else { throw InkFailure("Invalid surface transform") }
      }
    }
  }

  var id: String
  var anchor: FileInkAnchor? = nil
  var color: String? = nil
  var payload: Payload? = nil

  static func newID() -> String { UUID().uuidString.lowercased() }
}

struct InkEdit: Codable {
  /// An omitted ID appends. An existing ID is replaced in-place by zero or more items.
  var replace: String? = nil
  var items: [InkItem]
}

struct InkCommit: Codable {
  enum Kind: String, Codable { case stroke, erase, undo }
  var id = InkItem.newID()
  var endedAtMs: Double
  var kind: Kind
  var edits: [InkEdit]
  var scripted = false
}

struct InkUpdate: Codable {
  var id: String
  var clear: Bool? = nil
  var edits: [InkEdit]
}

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
        } else if partial {
          for stroke in survivors[index] { strokes += InkMask.file(parent, ranges: stroke.maskedPathRanges) }
        }
      }
      if strokes.isEmpty { return InkEdit(replace: item.id, items: []) }
      anchor.strokes = strokes
      anchor.native = nil
      try anchor.validate()
      return InkEdit(replace: item.id, items: [InkItem(id: item.id, anchor: anchor, color: item.color)])
    case .surface:
      guard let payload = item.payload else { return nil }
      if !partial { return InkEdit(replace: item.id, items: []) }
      guard Self.isUniform(payload.matrix) else { return nil }
      let parent = try InkCodec.decodeBase64(payload.data)
      let fragments = survivors.flatMap { $0 }.flatMap { InkMask.packed(parent, ranges: $0.maskedPathRanges) }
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

func applyInkEdits(_ edits: [InkEdit], to items: [InkItem]) throws -> [InkItem] {
  var updated = items
  for edit in edits {
    if let id = edit.replace, let index = updated.firstIndex(where: { $0.id == id }) {
      updated.replaceSubrange(index...index, with: edit.items)
    } else {
      updated += edit.items
    }
  }
  guard Set(updated.map(\.id)).count == updated.count else { throw InkFailure("Duplicate ink item ID") }
  return updated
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
