import Foundation
import UIKit

final class CoverImagePicker: NSObject, UIDocumentPickerDelegate, @unchecked Sendable {
  private let path: String
  private let limit: Int
  private let complete: @Sendable ([String: Any]?) -> Void

  init(path: String, limit: Int, complete: @escaping @Sendable ([String: Any]?) -> Void) {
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
    guard let type = CoverMultipart.types[url.pathExtension.lowercased()] else { return ["error": "invalid_request"] }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    var result: [String: Any] = ["error": "storage"]
    NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: nil) { file in
      do {
        if let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > limit {
          throw ImportMultipart.Failure.tooLarge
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
        result = ["error": "storage"]
      }
    }
    return result
  }
}

enum CoverMultipart {
  static let limit = 50 * 1024 * 1024
  static let types = ["png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "avif": "image/avif"]

  static func build(_ file: [String: String]) throws -> (URL, String) {
    guard let path = file["path"], let directory = file["temporaryDirectory"],
      let name = file["filename"], let type = file["contentType"], types.values.contains(type),
      let length = file["size"].flatMap(Int.init), (1 ... limit).contains(length),
      let hash = file["hash"], hash.count == 64
    else { throw ImportMultipart.Failure.changedCopy }
    let source = URL(fileURLWithPath: path)
    let folder = URL(fileURLWithPath: directory, isDirectory: true)
    guard (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) == length
    else { throw ImportMultipart.Failure.changedCopy }
    let target = folder.appendingPathComponent("cover-" + UUID().uuidString.lowercased())
    do {
      let input = try FileHandle(forReadingFrom: source)
      defer { try? input.close() }
      let output = try ImportMultipart.create(target)
      defer { try? output.close() }
      let boundary = UUID().uuidString.lowercased()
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
