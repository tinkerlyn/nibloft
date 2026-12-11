import Foundation
import UIKit

/// An archive lives outside the replica, under file protection, until the Files picker finishes.
final class OperatorBackup: @unchecked Sendable {
  static let idleTimeout: TimeInterval = 90
  static let totalTimeout: TimeInterval = 2 * 60 * 60
  private static let maximumBytes: UInt64 = 32 * 1024 * 1024 * 1024
  private static let reserveBytes: UInt64 = 256 * 1024 * 1024
  private static let staging = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-operator-exports", isDirectory: true)
  private let directory: URL
  let file: URL
  private var handle: FileHandle?
  private var header = Data()
  private var ownsFile = false
  private var limit: UInt64 = 0
  private var received: UInt64 = 0

  init?(id: String) {
    guard id.range(of: #"^[a-zA-Z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
    directory = Self.staging.appendingPathComponent(id, isDirectory: true)
    file = directory.appendingPathComponent("Nibloft-backup.zip")
  }

  static func discardPreviousExports() {
    try? FileManager.default.removeItem(at: staging)
  }

  func open(expectedLength: Int64) -> String? {
    let store = FileManager.default
    do {
      try store.createDirectory(at: Self.staging, withIntermediateDirectories: true)
      let attributes = try store.attributesOfFileSystem(forPath: Self.staging.path)
      guard let free = attributes[.systemFreeSize] as? NSNumber, free.uint64Value > Self.reserveBytes else { return "storage" }
      limit = min(Self.maximumBytes, free.uint64Value - Self.reserveBytes)
      if expectedLength >= 0 && UInt64(expectedLength) > limit { return "response_too_large" }
      try store.createDirectory(at: directory, withIntermediateDirectories: false)
      ownsFile = true
      guard store.createFile(atPath: file.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else { return "storage" }
      handle = try FileHandle(forUpdating: file)
      return nil
    } catch { return "storage" }
  }

  func append(_ chunk: Data) -> String? {
    guard let handle else { return "storage" }
    guard UInt64(chunk.count) <= limit - received else { return "response_too_large" }
    if header.count < 4 { header.append(chunk.prefix(4 - header.count)) }
    do {
      try handle.write(contentsOf: chunk)
      received += UInt64(chunk.count)
      return nil
    } catch { return "storage" }
  }

  var validZip: Bool {
    guard let handle, header == Data([0x50, 0x4b, 0x03, 0x04]) else { return false }
    return (try? BackupZipDirectory.isComplete(handle, size: received)) == true
  }

  func close(keep: Bool) {
    try? handle?.close()
    handle = nil
    if !keep && ownsFile { discard() }
  }

  func discard() {
    try? FileManager.default.removeItem(at: directory)
  }
}

final class OperatorBackupPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  let id: String
  private let complete: (String) -> Void
  private weak var activeController: UIDocumentPickerViewController?
  private var completed = false

  init(id: String, complete: @escaping (String) -> Void) {
    self.id = id
    self.complete = complete
  }

  func controller(for file: URL) -> UIDocumentPickerViewController {
    let controller = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
    controller.delegate = self
    controller.presentationController?.delegate = self
    activeController = controller
    return controller
  }

  func cancel() {
    activeController?.dismiss(animated: true)
    finish("cancelled")
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish("cancelled") }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish("cancelled") }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(urls.isEmpty ? "cancelled" : "saved")
  }

  private func finish(_ result: String) {
    guard !completed else { return }
    completed = true
    complete(result)
  }
}
