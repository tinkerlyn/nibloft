import Foundation

/// Check the ZIP directory envelope without expanding entries or loading the archive.
enum BackupZipDirectory {
  static func isComplete(_ file: FileHandle, size: UInt64) throws -> Bool {
    guard size >= 22 else { return false }
    let tailStart = size - min(size, 65_535 + 22)
    try file.seek(toOffset: tailStart)
    guard let tail = try file.read(upToCount: Int(size - tailStart)), tail.count == size - tailStart else { return false }
    for i in stride(from: tail.count - 22, through: 0, by: -1) {
      guard number(tail, i, 4) == 0x06054b50, number(tail, i + 20, 2) == UInt64(tail.count - i - 22) else { continue }
      guard number(tail, i + 4, 4) == 0, number(tail, i + 8, 2) == number(tail, i + 10, 2) else { return false }
      let end = tailStart + UInt64(i)
      let count = number(tail, i + 10, 2)
      let length = number(tail, i + 12, 4)
      let offset = number(tail, i + 16, 4)
      if count == 0xffff || length == 0xffffffff || offset == 0xffffffff {
        return try zip64(file, end: end)
      }
      return try directory(file, offset: offset, length: length, count: count, end: end)
    }
    return false
  }

  private static func zip64(_ file: FileHandle, end: UInt64) throws -> Bool {
    guard end >= 20 else { return false }
    let locatorOffset = end - 20
    try file.seek(toOffset: locatorOffset)
    guard let locator = try file.read(upToCount: 20), locator.count == 20,
          number(locator, 0, 4) == 0x07064b50, number(locator, 4, 4) == 0, number(locator, 16, 4) == 1 else { return false }
    let record = number(locator, 8, 8)
    guard record <= locatorOffset, locatorOffset - record >= 56 else { return false }
    try file.seek(toOffset: record)
    guard let info = try file.read(upToCount: 56), info.count == 56,
          number(info, 0, 4) == 0x06064b50, number(info, 4, 8) == locatorOffset - record - 12,
          number(info, 16, 8) == 0, number(info, 24, 8) == number(info, 32, 8) else { return false }
    return try directory(file, offset: number(info, 48, 8), length: number(info, 40, 8), count: number(info, 32, 8), end: record)
  }

  private static func directory(_ file: FileHandle, offset: UInt64, length: UInt64, count: UInt64, end: UInt64) throws -> Bool {
    // Every nonempty central-directory entry uses at least 46 bytes.
    guard offset >= 4, offset <= end, length == end - offset, count > 0, count <= length / 46 else { return false }
    try file.seek(toOffset: offset)
    guard let signature = try file.read(upToCount: 4) else { return false }
    return signature == Data([0x50, 0x4b, 0x01, 0x02])
  }

  private static func number(_ bytes: Data, _ start: Int, _ length: Int) -> UInt64 {
    var value: UInt64 = 0
    for i in 0..<length { value |= UInt64(bytes[start + i]) << (8 * i) }
    return value
  }
}
