import Foundation
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Copies files chosen for a database file cell into the replica's protected stages: one file per stage path, in
/// order. The app publishes each copy with its digest, so a copy that changed or stopped halfway is never attached.
enum AttachmentCopy {
  static let limit = 500 * 1024 * 1024
  private static let mediaType = #"^[\w!#$&^.+-]+/[\w!#$&^.+-]+$"#

  static func contentType(_ url: URL, _ declared: UTType? = nil) -> String {
    let type = declared ?? UTType(filenameExtension: url.pathExtension.lowercased())
    if let mime = type?.preferredMIMEType, mime.count <= 127, mime.range(of: mediaType, options: .regularExpression) != nil { return mime }
    return "application/octet-stream"
  }

  static func name(_ value: String) -> String {
    let clean = value.components(separatedBy: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\"))).joined(separator: "_")
      .trimmingCharacters(in: .whitespaces)
    return String((clean.isEmpty ? "file" : clean).prefix(200))
  }

  enum Outcome {
    case copied([String: Any])
    case tooLarge, diskFull, failed
  }

  /// Copies a readable file into an existing, empty stage file.
  static func copy(_ source: URL, to path: String, limit: Int, filename: String, contentType: String) -> Outcome {
    do {
      let target = URL(fileURLWithPath: path)
      if let sizeHint = try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize {
        if sizeHint > limit { return .tooLarge }
        let folder = target.deletingLastPathComponent()
        let capacity = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
        if let capacity, capacity < Int64(sizeHint) + 65_536 { return .diskFull }
      }
      let input = try FileHandle(forReadingFrom: source)
      defer { try? input.close() }
      let output = try FileHandle(forWritingTo: target)
      defer { try? output.close() }
      try output.truncate(atOffset: 0)
      let (size, hash) = try ImportMultipart.copy(input, to: output, limit: limit)
      guard size > 0 else { return .failed }
      try output.synchronize()
      return .copied(["filename": name(filename), "contentType": contentType, "size": size, "hash": hash])
    } catch ImportMultipart.Failure.tooLarge {
      return .tooLarge
    } catch {
      return CoverMultipart.diskFull(error) ? .diskFull : .failed
    }
  }

  static func result(_ outcomes: [Outcome]) -> [String: Any]? {
    if outcomes.isEmpty { return nil }
    var files: [[String: Any]] = []
    for outcome in outcomes {
      switch outcome {
      case .copied(let file): files.append(file)
      case .tooLarge: return ["error": "request_too_large"]
      case .diskFull: return ["error": "attachment_disk_full"]
      case .failed: return ["error": "storage"]
      }
    }
    return ["files": files]
  }

  /// Reads bytes [offset, offset + length) of a file for one upload request.
  static func slice(_ path: String, offset: Int, length: Int) -> Data? {
    guard offset >= 0, (1 ... 1_048_576).contains(length), let handle = FileHandle(forReadingAtPath: path) else { return nil }
    defer { try? handle.close() }
    do {
      try handle.seek(toOffset: UInt64(offset))
      guard let data = try handle.read(upToCount: length), data.count == length else { return nil }
      return data
    } catch {
      return nil
    }
  }
}

final class AttachmentFilePicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate, @unchecked Sendable {
  private let paths: [String]
  private let limit: Int
  private let complete: @Sendable ([String: Any]?) -> Void
  private var finished = false

  init(paths: [String], limit: Int, complete: @escaping @Sendable ([String: Any]?) -> Void) {
    self.paths = paths
    self.limit = limit
    self.complete = complete
  }

  static func controller(multiple: Bool, delegate: AttachmentFilePicker) -> UIDocumentPickerViewController {
    let controller = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
    controller.allowsMultipleSelection = multiple
    controller.delegate = delegate
    // Like the Photos picker: a sheet dismissed some other way must still settle the request.
    controller.presentationController?.delegate = delegate
    return controller
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(nil) }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(nil) }

  private func finish(_ result: [String: Any]?) {
    guard !finished else { return }
    finished = true
    complete(result)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard !finished else { return }
    finished = true
    DispatchQueue.global(qos: .userInitiated).async {
      var outcomes: [AttachmentCopy.Outcome] = []
      for (url, path) in zip(urls.prefix(self.paths.count), self.paths) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var outcome = AttachmentCopy.Outcome.failed
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { file in
          outcome = AttachmentCopy.copy(file, to: path, limit: self.limit, filename: url.lastPathComponent, contentType: AttachmentCopy.contentType(url))
        }
        outcomes.append(outcome)
        if case .copied = outcome { continue }
        break
      }
      let result = AttachmentCopy.result(outcomes)
      DispatchQueue.main.async { self.complete(result) }
    }
  }
}

final class AttachmentPhotoPicker: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate, @unchecked Sendable {
  private let paths: [String]
  private let limit: Int
  private let complete: @Sendable ([String: Any]?) -> Void
  private var finished = false

  init(paths: [String], limit: Int, complete: @escaping @Sendable ([String: Any]?) -> Void) {
    self.paths = paths
    self.limit = limit
    self.complete = complete
  }

  static func controller(selectionLimit: Int, delegate: AttachmentPhotoPicker) -> PHPickerViewController {
    var configuration = PHPickerConfiguration()
    configuration.filter = .any(of: [.images, .videos])
    configuration.selectionLimit = selectionLimit
    configuration.selection = .ordered
    // HEIC and HEVC become JPEG and H.264 like a browser upload from Photos, so every browser can show them.
    configuration.preferredAssetRepresentationMode = .compatible
    let controller = PHPickerViewController(configuration: configuration)
    controller.delegate = delegate
    // On iPad a tap outside the sheet dismisses it without didFinishPicking; without this the promise never settled
    // and the Add buttons stayed disabled until the app was relaunched.
    controller.presentationController?.delegate = delegate
    return controller
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    guard !finished else { return }
    finished = true
    complete(nil)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    guard !finished else { return }
    finished = true
    if results.isEmpty { complete(nil); return }
    DispatchQueue.global(qos: .userInitiated).async {
      var outcomes: [AttachmentCopy.Outcome] = []
      for (result, path) in zip(results.prefix(self.paths.count), self.paths) {
        let outcome = self.copy(result.itemProvider, to: path)
        outcomes.append(outcome)
        if case .copied = outcome { continue }
        break
      }
      let result = AttachmentCopy.result(outcomes)
      DispatchQueue.main.async { self.complete(result) }
    }
  }

  private func copy(_ provider: NSItemProvider, to path: String) -> AttachmentCopy.Outcome {
    let types = provider.registeredTypeIdentifiers.compactMap(UTType.init)
    guard let type = types.first(where: { $0.conforms(to: .movie) || $0.conforms(to: .image) }) else { return .failed }
    let done = DispatchSemaphore(value: 0)
    var outcome = AttachmentCopy.Outcome.failed
    provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
      defer { done.signal() }
      // The file exists only until this handler returns.
      guard let url else { return }
      let ext = type.preferredFilenameExtension ?? url.pathExtension
      let base = provider.suggestedName ?? url.deletingPathExtension().lastPathComponent
      let filename = ext.isEmpty || base.lowercased().hasSuffix("." + ext.lowercased()) ? base : base + "." + ext
      outcome = AttachmentCopy.copy(url, to: path, limit: self.limit, filename: filename, contentType: AttachmentCopy.contentType(url, type))
    }
    done.wait()
    return outcome
  }
}
