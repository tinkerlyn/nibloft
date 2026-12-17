import Foundation
import UIKit

final class AuthoredFilePicker: NSObject, UIDocumentPickerDelegate, @unchecked Sendable {
  private let types: [String: String]
  private let path: String
  private let limit: Int
  private let complete: @Sendable ([String: Any]?) -> Void

  init(path: String, limit: Int, types: [String: String] = CoverMultipart.types, complete: @escaping @Sendable ([String: Any]?) -> Void) {
    self.types = types
    self.path = path
    self.limit = limit
    self.complete = complete
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { complete(nil) }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let url = urls.first else { complete(nil); return }
    DispatchQueue.global(qos: .userInitiated).async {
      let result = self.stage(url)
      DispatchQueue.main.async { self.complete(result) }
    }
  }

  private func stage(_ url: URL) -> [String: Any] {
    guard let type = types[url.pathExtension.lowercased()] else { return ["error": "invalid_request"] }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    var result: [String: Any] = ["error": "storage"]
    NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: nil) { file in
      do {
        let sizeHint = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize
        if let sizeHint, sizeHint > limit { throw ImportMultipart.Failure.tooLarge }
        if type == "application/pdf" {
          // The original and a later upload spool both need room. A provider can omit the
          // size; then reserve the limit once and rely on ENOSPC handling during the copy.
          let folder = URL(fileURLWithPath: path).deletingLastPathComponent()
          if let sizeHint { try CoverMultipart.checkPDFCapacity(folder, sizeHint, copies: 2) }
          else { try CoverMultipart.checkPDFCapacity(folder, limit, copies: 1) }
        }
        let source = try FileHandle(forReadingFrom: file)
        defer { try? source.close() }
        let target = try FileHandle(forWritingTo: URL(fileURLWithPath: path))
        defer { try? target.close() }
        let (size, hash) = try ImportMultipart.copy(source, to: target, limit: limit)
        guard size > 0 else { result = ["error": "invalid_request"]; return }
        try target.synchronize()
        result = ["filename": String(url.lastPathComponent.prefix(200)), "contentType": type, "size": size, "hash": hash]
      } catch ImportMultipart.Failure.tooLarge {
        result = ["error": "request_too_large"]
      } catch {
        result = ["error": type == "application/pdf" && CoverMultipart.diskFull(error) ? "pdf_disk_full" : "storage"]
      }
    }
    return result
  }
}

enum CoverMultipart {
  static let pdfLimit = 500 * 1024 * 1024
  static let limit = 50 * 1024 * 1024
  static let types = ["png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "avif": "image/avif"]

  // Allow for the protected original, upload spool and bounded multipart fields.
  static func checkPDFCapacity(_ folder: URL, _ bytes: Int, copies: Int64) throws {
    let capacity = try folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
    if let capacity, capacity < Int64(bytes) * copies + 5 * 65_536 + 4_096 { throw ImportMultipart.Failure.diskFull }
  }

  static func diskFull(_ error: Error) -> Bool {
    if case ImportMultipart.Failure.diskFull = error { return true }
    let failure = error as NSError
    return (failure.domain == NSPOSIXErrorDomain && failure.code == Int(ENOSPC)) ||
      (failure.domain == NSCocoaErrorDomain && failure.code == NSFileWriteOutOfSpaceError)
  }

  static func build(_ file: [String: String], pdfFields: [String: String]? = nil) throws -> (URL, String) {
    guard let path = file["path"], let directory = file["temporaryDirectory"],
      let name = file["filename"], let type = file["contentType"], pdfFields == nil ? types.values.contains(type) : type == "application/pdf",
      let length = file["size"].flatMap(Int.init), (1 ... (pdfFields == nil ? limit : pdfLimit)).contains(length),
      let hash = file["hash"], hash.count == 64
    else { throw ImportMultipart.Failure.changedCopy }
    let source = URL(fileURLWithPath: path)
    let folder = URL(fileURLWithPath: directory, isDirectory: true)
    guard (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) == length
    else { throw ImportMultipart.Failure.changedCopy }
    // The staged original already exists, so the spool needs room for one more copy.
    if pdfFields != nil { try checkPDFCapacity(folder, length, copies: 1) }
    let target = folder.appendingPathComponent((pdfFields == nil ? "cover-" : "pdf-") + UUID().uuidString.lowercased())
    do {
      let input = try FileHandle(forReadingFrom: source)
      defer { try? input.close() }
      let output = try ImportMultipart.create(target)
      defer { try? output.close() }
      let boundary = UUID().uuidString.lowercased()
      if let pdfFields {
        for (key, value) in pdfFields {
          guard ["workspaceId", "parentId", "databaseId", "title", "props", "localPageId"].contains(key), value.utf8.count <= 65536
          else { throw ImportMultipart.Failure.invalid }
          try output.write(contentsOf: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n".utf8))
        }
      }
      let safeName = name.components(separatedBy: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\"\\/"))).joined(separator: "_")
      try output.write(contentsOf: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\nContent-Type: \(type)\r\n\r\n".utf8))
      let (copied, verified) = try ImportMultipart.copy(input, to: output, limit: length)
      guard copied == length, verified == hash else { throw ImportMultipart.Failure.changedCopy }
      try output.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
      try output.synchronize()
      return (target, "multipart/form-data; boundary=\(boundary)")
    } catch {
      try? FileManager.default.removeItem(at: target)
      throw error
    }
  }
}
