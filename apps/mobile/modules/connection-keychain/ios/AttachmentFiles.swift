import AVFoundation
import Foundation
import ImageIO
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
      var file: [String: Any] = ["filename": name(filename), "contentType": contentType, "size": size, "hash": hash]
      if contentType.hasPrefix("image/"), let (width, height) = pictureSize(target) { file["width"] = width; file["height"] = height }
      return .copied(file)
    } catch ImportMultipart.Failure.tooLarge {
      return .tooLarge
    } catch {
      return CoverMultipart.diskFull(error) ? .diskFull : .failed
    }
  }

  /// How large a picture is shown, from the head of its file.
  static func pictureSize(_ url: URL) -> (Int, Int)? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0 else { return nil }
    // From 5 on it lies on its side.
    return (properties[kCGImagePropertyOrientation] as? Int ?? 1) >= 5 ? (height, width) : (width, height)
  }

  /// The name of a file that an item provider hands over, with the ending of its type.
  static func providedName(_ provider: NSItemProvider, _ url: URL, _ type: UTType) -> String {
    let ext = type.preferredFilenameExtension ?? url.pathExtension
    let base = provider.suggestedName ?? url.deletingPathExtension().lastPathComponent
    return ext.isEmpty || base.lowercased().hasSuffix("." + ext.lowercased()) ? base : base + "." + ext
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
      let filename = AttachmentCopy.providedName(provider, url, type)
      outcome = AttachmentCopy.copy(url, to: path, limit: self.limit, filename: filename, contentType: AttachmentCopy.contentType(url, type))
    }
    done.wait()
    return outcome
  }
}

/// Takes one photo with the system's camera and copies it, as JPEG, into the first stage.
final class AttachmentCamera: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIAdaptivePresentationControllerDelegate,
  @unchecked Sendable {
  private let path: String
  private let limit: Int
  private let complete: @Sendable ([String: Any]?) -> Void
  private var finished = false

  init(path: String, limit: Int, complete: @escaping @Sendable ([String: Any]?) -> Void) {
    self.path = path
    self.limit = limit
    self.complete = complete
  }

  static var available: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

  /// The person, or a restriction of this iPad, said no before: the system does not ask again.
  static var refused: Bool { [.denied, .restricted].contains(AVCaptureDevice.authorizationStatus(for: .video)) }

  static func controller(delegate: AttachmentCamera) -> UIImagePickerController {
    let controller = UIImagePickerController()
    controller.sourceType = .camera
    // Photos only: a film would also need the microphone.
    controller.mediaTypes = [UTType.image.identifier]
    controller.delegate = delegate
    controller.modalPresentationStyle = .fullScreen
    controller.presentationController?.delegate = delegate
    return controller
  }

  static func filename(_ date: Date = Date()) -> String {
    let format = DateFormatter()
    format.locale = Locale(identifier: "en_US_POSIX")
    format.dateFormat = "yyyyMMdd_HHmmss"
    return "IMG_" + format.string(from: date) + ".jpg"
  }

  private func finish(_ result: [String: Any]?) {
    guard !finished else { return }
    finished = true
    complete(result)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(nil) }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true)
    finish(nil)
  }

  func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    picker.dismiss(animated: true)
    guard !finished else { return }
    guard let image = info[.originalImage] as? UIImage else { finish(["error": "storage"]); return }
    finished = true
    DispatchQueue.global(qos: .userInitiated).async {
      let result = self.keep(image)
      DispatchQueue.main.async { self.complete(result) }
    }
  }

  func keep(_ image: UIImage) -> [String: Any]? {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent("camera-" + UUID().uuidString + ".jpg")
    defer { try? FileManager.default.removeItem(at: source) }
    do {
      guard let data = image.jpegData(compressionQuality: 0.9) else { return ["error": "storage"] }
      try data.write(to: source, options: .completeFileProtection)
    } catch {
      return AttachmentCopy.result([CoverMultipart.diskFull(error) ? .diskFull : .failed])
    }
    return AttachmentCopy.result([AttachmentCopy.copy(source, to: path, limit: limit, filename: Self.filename(), contentType: "image/jpeg")])
  }
}

/// Files dropped on the app from elsewhere. An item provider gives its file only for the drop, so the bytes are copied into a folder
/// of our own until the app adopts them into its stages. What nobody adopts goes when the app starts again.
enum DroppedFiles {
  static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-dropped-files", isDirectory: true)

  static func removeAll() { try? FileManager.default.removeItem(at: folder) }

  /// The representation to ask for: a file or a picture, and nothing for a folder, a link or text that was dragged.
  static func type(of provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap(UTType.init).filter { $0.conforms(to: .data) }
    // Every browser shows a JPEG, as with pictures chosen from Photos.
    if let picture = types.first(where: { $0.conforms(to: .jpeg) }) ?? types.first(where: { $0.conforms(to: .image) || $0.conforms(to: .movie) }) {
      return picture
    }
    let written = types.allSatisfy { $0.conforms(to: .text) || $0.conforms(to: .url) }
    return provider.suggestedName == nil && written ? nil : types.first { !$0.conforms(to: .url) }
  }

  /// Calls back on the main queue with the copies in their order, and with how many could not be read.
  static func receive(_ providers: [NSItemProvider], complete: @escaping @Sendable ([[String: String]], Int) -> Void) {
    let drop = folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let group = DispatchGroup()
    let copies = Copies()
    try? FileManager.default.createDirectory(at: drop, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    for (index, provider) in providers.enumerated() {
      guard let type = type(of: provider) else { continue }
      group.enter()
      provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
        defer { group.leave() }
        guard let url else { return }
        let copy = drop.appendingPathComponent(String(index))
        guard (try? FileManager.default.copyItem(at: url, to: copy)) != nil else { return }
        copies.add(index, [
          "path": copy.path,
          "filename": AttachmentCopy.name(AttachmentCopy.providedName(provider, url, type)),
          "contentType": AttachmentCopy.contentType(url, type)
        ])
      }
    }
    group.notify(queue: .main) {
      let files = copies.sorted
      complete(files, providers.count - files.count)
    }
  }

  private final class Copies: @unchecked Sendable {
    private let lock = NSLock()
    private var files: [Int: [String: String]] = [:]
    func add(_ index: Int, _ file: [String: String]) { lock.withLock { files[index] = file } }
    var sorted: [[String: String]] { lock.withLock { files.sorted { $0.key < $1.key }.map(\.value) } }
  }

  /// Moves dropped copies into the stages, one file per path. Takes nothing that is not in the folder above.
  static func adopt(_ files: [[String: String]], to paths: [String], limit: Int) -> [String: Any]? {
    let root = folder.standardizedFileURL.path + "/"
    let sources = files.compactMap { file -> (URL, String, String)? in
      guard let path = file["path"], let filename = file["filename"], let contentType = file["contentType"] else { return nil }
      let url = URL(fileURLWithPath: path).standardizedFileURL
      return url.path.hasPrefix(root) ? (url, filename, contentType) : nil
    }
    guard sources.count == files.count, sources.count <= paths.count else { return ["error": "invalid_request"] }
    defer { for (url, _, _) in sources { try? FileManager.default.removeItem(at: url) } }
    var outcomes: [AttachmentCopy.Outcome] = []
    for ((url, filename, contentType), path) in zip(sources, paths) {
      let outcome = AttachmentCopy.copy(url, to: path, limit: limit, filename: filename, contentType: contentType)
      outcomes.append(outcome)
      if case .copied = outcome { continue }
      break
    }
    return AttachmentCopy.result(outcomes)
  }
}
