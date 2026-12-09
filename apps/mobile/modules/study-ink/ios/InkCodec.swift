import Foundation

struct InkPoint: Codable, Equatable {
  var x: Double
  var y: Double
  var w: Double
  var dt: Int
  var force: UInt8? = nil
  var altitude: UInt8? = nil
  var azimuth: UInt8? = nil
}

struct InkStroke: Codable, Equatable {
  var ink: String
  var color: String
  var width: Double
  var blend: Blend
  var t0: Int
  var group: UInt32? = nil
  var seed: UInt32? = nil
  var points: [InkPoint]

  enum Blend: String, Codable {
    case normal, multiply
  }
}

struct InkFailure: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

enum InkCodec {
  static let maxBytes = 384_000
  static let maxPoints = 20_000
  static let maxTimestamp = 9_007_199_254_740_991
  static let maxElapsed = Int(UInt32.max)
  static let inks = ["pen", "monoline", "fountain", "pencil", "marker", "highlighter"]
  static let colors = ["default", "red", "blue", "green", "yellow"]
  private static let channels: [KeyPath<InkPoint, UInt8?>] = [\.force, \.altitude, \.azimuth]

  static func decodeBase64(_ string: String) throws -> InkStroke {
    guard string.utf8.count <= maxBytes / 3 * 4,
          let data = Data(base64Encoded: string), data.base64EncodedString() == string else {
      throw InkFailure("Invalid packed ink base64")
    }
    return try decode(data)
  }

  static func decode(_ data: Data) throws -> InkStroke {
    guard data.count <= maxBytes else { throw InkFailure("Packed ink byte limit") }
    var reader = Reader(bytes: Array(data))
    guard try reader.byte() == 0x4e, try reader.byte() == 0x49, try reader.byte() == 1 else {
      throw InkFailure("Unknown packed ink header")
    }
    let flags = try reader.byte()
    guard flags & 0x80 == 0 else { throw InkFailure("Reserved ink flags") }
    let code = try reader.byte()
    let ink: String
    if code == 0xff {
      let count = try reader.byte()
      guard (1...64).contains(count),
            let name = String(bytes: try reader.take(Int(count)), encoding: .utf8),
            knownCode(name, in: inks) == nil else { throw InkFailure("Invalid extended ink name") }
      ink = name
    } else {
      guard code < inks.count else { throw InkFailure("Reserved ink code") }
      ink = inks[Int(code)]
    }
    let palette = try reader.byte()
    let color: String
    if palette == 0 {
      color = "#" + (try reader.take(4)).map { String(format: "%02x", $0) }.joined()
    } else {
      guard palette <= colors.count else { throw InkFailure("Reserved ink color") }
      color = colors[Int(palette) - 1]
    }
    let width = try reader.integer(1...80_000)
    let group = flags & 8 == 0 ? nil : UInt32(try reader.integer(0...maxElapsed))
    let t0 = try reader.integer(0...maxTimestamp)
    let seed = flags & 16 == 0 ? nil : UInt32(try reader.integer(0...maxElapsed))
    let pointCount = try reader.integer(1...maxPoints)
    let constant = flags & 64 != 0
    var x = 0, y = 0, w = width, dt = 0
    var allNominal = true
    var points = [InkPoint]()
    points.reserveCapacity(pointCount)
    for _ in 0..<pointCount {
      x += try reader.delta(20_000_000)
      y += try reader.delta(20_000_000)
      if !constant { w += try reader.delta(79_999) }
      dt += try reader.integer(0...maxElapsed)
      guard abs(x) <= 10_000_000, abs(y) <= 10_000_000, (1...80_000).contains(w),
            dt <= min(maxElapsed, maxTimestamp - t0) else { throw InkFailure("Ink point out of range") }
      allNominal = allNominal && w == width
      points.append(try InkPoint(
        x: Double(x) / 10, y: Double(y) / 10, w: Double(w) / 20, dt: dt,
        force: flags & 1 == 0 ? nil : reader.byte(), altitude: flags & 2 == 0 ? nil : reader.byte(),
        azimuth: flags & 4 == 0 ? nil : reader.byte()
      ))
    }
    guard allNominal == constant, reader.finished else { throw InkFailure("Noncanonical packed ink") }
    return InkStroke(ink: ink, color: color, width: Double(width) / 20, blend: flags & 32 == 0 ? .normal : .multiply,
                     t0: t0, group: group, seed: seed, points: points)
  }

  static func encode(_ stroke: InkStroke) throws -> Data {
    let points = stroke.points
    guard (1...maxPoints).contains(points.count), (0...maxTimestamp).contains(stroke.t0) else {
      throw InkFailure("Ink point count or timestamp out of range")
    }
    let width = try ticks(stroke.width, limit: 4000, scale: 20, positive: true)
    let widths = try points.map { try ticks($0.w, limit: 4000, scale: 20, positive: true) }
    let constant = widths.allSatisfy { $0 == width }
    var flags: UInt8 = constant ? 64 : 0
    if stroke.blend == .multiply { flags |= 32 }
    if stroke.group != nil { flags |= 8 }
    if stroke.seed != nil { flags |= 16 }
    for (bit, field) in channels.enumerated() {
      let present = points[0][keyPath: field] != nil
      guard points.allSatisfy({ ($0[keyPath: field] != nil) == present }) else { throw InkFailure("Mixed ink channels") }
      if present { flags |= 1 << bit }
    }
    var writer = Writer(bytes: [0x4e, 0x49, 1, flags])
    if let code = knownCode(stroke.ink, in: inks) {
      writer.bytes.append(UInt8(code))
    } else {
      let name = stroke.ink.utf8
      guard (1...64).contains(name.count) else { throw InkFailure("Invalid ink name") }
      writer.bytes += [0xff, UInt8(name.count)]
      writer.bytes.append(contentsOf: name)
    }
    if let code = knownCode(stroke.color, in: colors) {
      writer.bytes.append(UInt8(code + 1))
    } else {
      let raw = Array(stroke.color.utf8)
      guard raw.count == 9, raw[0] == 35 else { throw InkFailure("Invalid ink color") }
      writer.bytes.append(0)
      writer.bytes += try (1..<9).filter { $0 % 2 == 1 }.map { index in
        guard let high = hexDigit(raw[index]), let low = hexDigit(raw[index + 1]) else { throw InkFailure("Invalid ink color") }
        return high * 16 + low
      }
    }
    writer.integer(width)
    if let group = stroke.group { writer.integer(Int(group)) }
    writer.integer(stroke.t0)
    if let seed = stroke.seed { writer.integer(Int(seed)) }
    writer.integer(points.count)
    var x = 0, y = 0, w = width, dt = 0
    let timeLimit = min(maxElapsed, maxTimestamp - stroke.t0)
    for (index, point) in points.enumerated() {
      let nextX = try ticks(point.x, limit: 1_000_000, scale: 10)
      let nextY = try ticks(point.y, limit: 1_000_000, scale: 10)
      let nextWidth = widths[index]
      guard point.dt >= dt, point.dt <= timeLimit else { throw InkFailure("Ink time out of range") }
      writer.delta(nextX - x)
      writer.delta(nextY - y)
      if !constant { writer.delta(nextWidth - w) }
      writer.integer(point.dt - dt)
      for channel in channels {
        if let value = point[keyPath: channel] { writer.bytes.append(value) }
      }
      (x, y, w, dt) = (nextX, nextY, nextWidth, point.dt)
    }
    return Data(writer.bytes)
  }

  private static func knownCode(_ value: String, in names: [String]) -> Int? {
    names.firstIndex { $0.utf8.elementsEqual(value.utf8) }
  }

  private static func hexDigit(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 48...57: byte - 48
    case 65...70: byte - 55
    case 97...102: byte - 87
    default: nil
    }
  }

  private static func ticks(_ value: Double, limit: Double, scale: Double, positive: Bool = false) throws -> Int {
    guard value.isFinite, abs(value) <= limit else { throw InkFailure("Ink geometry out of range") }
    let result = Int((value * scale).rounded(.toNearestOrAwayFromZero))
    guard !positive || result > 0 else { throw InkFailure("Ink width must round to a positive tick") }
    return result
  }

  private struct Reader {
    let bytes: [UInt8]
    var index = 0
    var finished: Bool { index == bytes.count }

    mutating func take(_ count: Int) throws -> ArraySlice<UInt8> {
      guard count <= bytes.count - index else { throw InkFailure("Truncated packed ink") }
      defer { index += count }
      return bytes[index..<(index + count)]
    }

    mutating func byte() throws -> UInt8 {
      guard index < bytes.count else { throw InkFailure("Truncated packed ink") }
      defer { index += 1 }
      return bytes[index]
    }

    mutating func integer(_ range: ClosedRange<Int>) throws -> Int {
      var value = 0
      for digit in 0..<8 {
        let next = try byte()
        let group = Int(next & 127)
        value |= group << (7 * digit)
        if next < 128 {
          guard digit == 0 || group != 0, range.contains(value) else { throw InkFailure("Invalid ink integer") }
          return value
        }
      }
      throw InkFailure("Ink varint exceeds eight bytes")
    }

    mutating func delta(_ limit: Int) throws -> Int {
      let value = try integer(0...(2 * limit))
      return value % 2 == 0 ? value / 2 : -(value / 2) - 1
    }
  }

  private struct Writer {
    var bytes: [UInt8]
    mutating func integer(_ value: Int) {
      var rest = value
      while rest >= 128 {
        bytes.append(UInt8(rest & 127) | 128)
        rest >>= 7
      }
      bytes.append(UInt8(rest))
    }

    mutating func delta(_ value: Int) { integer(value >= 0 ? 2 * value : -2 * value - 1) }
  }
}
