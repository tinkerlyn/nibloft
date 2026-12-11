import CryptoKit
import Foundation
import UIKit
import UniformTypeIdentifiers

final class ImportFilePicker: NSObject, UIDocumentPickerDelegate, @unchecked Sendable {
  private let directory: String
  private let limit: Int
  private let maxFiles: Int
  private let extensions: Set<String>
  private let complete: @Sendable ([String: Any]?) -> Void

  init(directory: String, limit: Int, maxFiles: Int, extensions: [String], complete: @escaping @Sendable ([String: Any]?) -> Void) {
    self.directory = directory
    self.limit = limit
    self.maxFiles = maxFiles
    self.extensions = Set(extensions)
    self.complete = complete
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { complete(nil) }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    DispatchQueue.global(qos: .userInitiated).async {
      let result = self.stage(urls)
      DispatchQueue.main.async { self.complete(result) }
    }
  }

  private func stage(_ urls: [URL]) -> [String: Any]? {
    if urls.isEmpty { return nil }
    guard urls.count <= maxFiles else { return ["error": "tooManyFiles"] }
    var files: [[String: Any]] = []
    var remaining = limit
    for (index, url) in urls.enumerated() {
      let ext = url.pathExtension.lowercased()
      let kind = UTType(filenameExtension: ext)
      guard extensions.contains(ext) || (maxFiles > 1 && kind?.conforms(to: .image) == true) else {
        return ["error": "unsupportedFile", "name": url.lastPathComponent]
      }
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      var fileResult: Result<(Int, String), Error>?
      var coordinationError: NSError?
      NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { source in
        fileResult = Result {
          let output = URL(fileURLWithPath: directory).appendingPathComponent(String(index))
          let input = try FileHandle(forReadingFrom: source)
          defer { try? input.close() }
          let target = try ImportMultipart.create(output)
          defer { try? target.close() }
          let size = try ImportMultipart.copy(input, to: target, limit: remaining)
          try target.synchronize()
          return size
        }
      }
      if coordinationError != nil { return ["error": "pickFailed"] }
      switch fileResult {
      case .success(let (size, hash)):
        files.append(["name": String(url.lastPathComponent.prefix(255)), "size": size, "hash": hash])
        remaining -= size
      case .failure(ImportMultipart.Failure.tooLarge):
        return ["error": "uploadTooLarge", "name": url.lastPathComponent]
      default:
        return ["error": "pickFailed"]
      }
    }
    return ["files": files]
  }
}

enum ImportMultipart {
  enum Failure: Error { case tooLarge, invalid, changedCopy, diskFull }

  static func create(_ url: URL) throws -> FileHandle {
    try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
    var protected = url
    var attributes = URLResourceValues()
    attributes.isExcludedFromBackup = true
    try protected.setResourceValues(attributes)
    return try FileHandle(forWritingTo: url)
  }

  static func hex(_ digest: SHA256.Digest) -> String {
    digest.map { String(format: "%02x", $0) }.joined()
  }

  static func copy(_ input: FileHandle, to output: FileHandle, limit: Int) throws -> (Int, String) {
    var copied = 0
    var hash = SHA256()
    while let bytes = try input.read(upToCount: min(256 * 1024, limit - copied + 1)), !bytes.isEmpty {
      guard bytes.count <= limit - copied else { throw Failure.tooLarge }
      hash.update(data: bytes)
      try output.write(contentsOf: bytes)
      copied += bytes.count
    }
    return (copied, hex(hash.finalize()))
  }

  static func readCsv(directory: String, limit: Int, size: Int, hash: String) throws -> String {
    guard (1 ... 5 * 1024 * 1024).contains(limit), (0 ... limit).contains(size), hash.count == 64 else { throw Failure.changedCopy }
    let url = URL(fileURLWithPath: directory).appendingPathComponent("0")
    guard let handle = try? FileHandle(forReadingFrom: url) else { throw Failure.changedCopy }
    defer { try? handle.close() }
    let data = try handle.read(upToCount: size + 1) ?? Data()
    guard data.count == size, hex(SHA256.hash(data: data)) == hash else { throw Failure.changedCopy }
    return String(decoding: data, as: UTF8.self)
  }

  static func build(directory: String, workspace: String, parent: String?, files: [[String: String]], limit: Int) throws -> (URL, String) {
    guard !files.isEmpty, files.count <= 1000, (1 ... 500 * 1024 * 1024).contains(limit),
      !workspace.isEmpty, [workspace, parent ?? ""].allSatisfy({ $0.utf8.count <= 200 && !$0.contains(where: \.isNewline) })
    else { throw Failure.invalid }
    let folder = URL(fileURLWithPath: directory, isDirectory: true)
    var total = 0
    let parts = try files.enumerated().map { index, file -> (URL, String, Int, String) in
      let source = folder.appendingPathComponent(String(index))
      guard let name = file["name"], let hash = file["hash"], hash.count == 64,
        let size = file["size"].flatMap(Int.init), (0 ... limit - total).contains(size),
        (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) == size
      else { throw Failure.changedCopy }
      total += size
      return (source, name, size, hash)
    }
    let capacity = try folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
    // Include a bound for part headers and the final boundary. Reserve space
    // before spooling and still handle a concurrent disk fill during the write.
    let required = Int64(total) + Int64(parts.count * 2_048 + 4_096)
    if let capacity, capacity < required { throw Failure.diskFull }
    let target = folder.appendingPathComponent("upload-" + UUID().uuidString.lowercased())
    do {
      let output = try create(target)
      defer { try? output.close() }
      let boundary = UUID().uuidString
      func write(_ value: String) throws { try output.write(contentsOf: Data(value.utf8)) }
      func field(_ name: String, _ value: String) throws {
        try write("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n")
      }
      try field("workspaceId", workspace)
      if let parent { try field("parentId", parent) }
      for (source, name, size, expectedHash) in parts {
        let safeName = name.components(separatedBy: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\"\\/"))).joined(separator: "_")
        try write("--\(boundary)\r\nContent-Disposition: form-data; name=\"files\"; filename=\"\(safeName)\"\r\nContent-Type: application/octet-stream\r\n\r\n")
        guard let input = try? FileHandle(forReadingFrom: source) else { throw Failure.changedCopy }
        defer { try? input.close() }
        let verified: (Int, String)
        do {
          verified = try copy(input, to: output, limit: size)
        } catch Failure.tooLarge {
          throw Failure.changedCopy
        }
        guard verified.0 == size, verified.1 == expectedHash else { throw Failure.changedCopy }
        try write("\r\n")
      }
      try write("--\(boundary)--\r\n")
      return (target, "multipart/form-data; boundary=\(boundary)")
    } catch {
      try? FileManager.default.removeItem(at: target)
      let failure = error as NSError
      if (failure.domain == NSPOSIXErrorDomain && failure.code == Int(ENOSPC)) ||
          (failure.domain == NSCocoaErrorDomain && failure.code == NSFileWriteOutOfSpaceError) {
        throw Failure.diskFull
      }
      throw error
    }
  }
}
