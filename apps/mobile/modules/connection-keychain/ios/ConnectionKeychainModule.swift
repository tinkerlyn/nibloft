import ExpoModulesCore
import Foundation
import Network
import UIKit
import UniformTypeIdentifiers

public final class ConnectionKeychainModule: Module {
  private static let queue = DispatchQueue(label: "dev.nibloft.connection.storage")
  private let storage = ConnectionKeychain()
  private let http = ConnectionHTTP()
  private let owner = UUID()
  private var picker: (any UIDocumentPickerDelegate)?
  private var importPicker: ImportFilePicker?
  private var backupPicker: OperatorBackupPicker?
  private var monitor: NWPathMonitor?

  private static func downloadPath(_ path: NWPath?) -> [String: Bool] {
    guard let path, path.status == .satisfied else { return ["available": false, "wifi": false] }
    let unmetered = (path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet))
      && !path.isExpensive && !path.isConstrained
    return ["available": true, "wifi": unmetered]
  }

  public func definition() -> ModuleDefinition {
    Name("ConnectionKeychain")
    View(OperatorTokenShieldView.self) {}
    Events("connectionPathChanged", "importUploadProgress")
    View(ImportSheetBar.self) {
      Events("onClose", "onPrimary")
      Prop("title") { (view: ImportSheetBar, value: String) in view.setTitle(value) }
      Prop("closeLabel") { (view: ImportSheetBar, value: String) in view.setClose(value) }
      Prop("primaryLabel") { (view: ImportSheetBar, value: String) in view.setPrimary(value) }
      Prop("primaryEnabled") { (view: ImportSheetBar, value: Bool) in view.setPrimaryEnabled(value) }
    }

    OnStartObserving("connectionPathChanged") {
      Self.queue.async {
        guard self.monitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
          self?.sendEvent("connectionPathChanged", Self.downloadPath(path))
        }
        self.monitor = monitor
        monitor.start(queue: Self.queue)
      }
    }
    OnStopObserving("connectionPathChanged") { self.stopMonitor() }

    AsyncFunction("loadCatalog") { () -> String? in try self.storage.loadCatalog() }.runOnQueue(Self.queue)
    AsyncFunction("saveCatalog") { (catalog: String) in try self.storage.saveCatalog(catalog) }.runOnQueue(Self.queue)
    AsyncFunction("loadCatalogBackup") { () -> String? in try self.storage.loadCatalogBackup() }.runOnQueue(Self.queue)
    AsyncFunction("restoreCatalog") { (catalog: String) in try self.storage.restoreCatalog(catalog) }.runOnQueue(Self.queue)
    AsyncFunction("readCredential") { (key: String) -> String? in try self.storage.read(key) }.runOnQueue(Self.queue)
    AsyncFunction("writeCredential") { (key: String, value: String) in try self.storage.write(key, value) }.runOnQueue(Self.queue)
    AsyncFunction("removeCredential") { (key: String) in try self.storage.remove(key) }.runOnQueue(Self.queue)
    Function("preferredLanguages") { Locale.preferredLanguages }
    Function("downloadNetwork") {
      Self.queue.sync { Self.downloadPath(self.monitor?.currentPath) }
    }
    Function("downloadFreeBytes") { () -> Double in
      let path = URL(fileURLWithPath: NSHomeDirectory())
      let values = try? path.resourceValues(forKeys: [.volumeAvailableCapacityKey])
      return Double(values?.volumeAvailableCapacity ?? 0)
    }
    Function("clock") { ConnectionClock.read() }
#if targetEnvironment(simulator)
    Function("checkInput") { () -> String? in
      let prefix = "--nibloft-connection-check="
      return ProcessInfo.processInfo.arguments.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
    }
#endif

    AsyncFunction("acquireLock") { (key: String, promise: Promise) in
      ConnectionGate.shared.acquire(key, owner: self.owner, promise: promise)
    }
    AsyncFunction("releaseLock") { (key: String, id: String) in
      ConnectionGate.shared.release(key, owner: self.owner, id: id)
    }
    OnCreate { OperatorBackup.discardPreviousExports() }
    OnDestroy {
      self.stopMonitor()
      self.http.shutdown()
      DispatchQueue.main.async { self.backupPicker?.cancel() }
      ConnectionGate.shared.close(owner: self.owner)
    }

    AsyncFunction("request") { (id: String, url: String, method: String, headers: [String: String], body: String?, timeoutMs: Double, sizeLimit: Int?, promise: Promise) in
      let limit = sizeLimit ?? 8 * 1024 * 1024
      guard (1 ... 120_000).contains(timeoutMs), (1 ... 32 * 1024 * 1024).contains(limit) else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      guard let request = ConnectionHTTP.request(url, method: method, headers: headers, body: body, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_url"])
        return
      }
      self.http.start(id: id, request: request, limit: limit) { promise.resolve($0) }
    }

    AsyncFunction("requestBackup") { (id: String, url: String, headers: [String: String], archiveId: String, timeoutMs: Double, promise: Promise) in
      guard (1 ... OperatorBackup.totalTimeout * 1000).contains(timeoutMs), let archive = OperatorBackup(id: archiveId),
        let request = ConnectionHTTP.request(url, method: "GET", headers: headers, body: nil, timeoutMs: timeoutMs),
        request.url?.path.hasSuffix("/api/admin/backup") == true, request.url?.query == nil else {
        promise.resolve(["error": "invalid_request", "delivery": "unsent"])
        return
      }
      self.http.start(id: id, request: request, limit: 256 * 1024, archive: archive) { promise.resolve($0) }
    }

    AsyncFunction("exportBackup") { (id: String, promise: Promise) in
      guard self.backupPicker == nil, let archive = OperatorBackup(id: id),
        FileManager.default.fileExists(atPath: archive.file.path),
        let presenter = self.appContext?.utilities?.currentViewController(),
        presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
        promise.resolve("unavailable")
        return
      }
      let picker = OperatorBackupPicker(id: id) { [weak self] result in
        self?.backupPicker = nil
        archive.discard()
        promise.resolve(result)
      }
      self.backupPicker = picker
      let controller = picker.controller(for: archive.file)
      presenter.present(controller, animated: true)
      controller.presentationController?.delegate = picker
    }.runOnQueue(.main)

    AsyncFunction("discardBackup") { (id: String) in
      if self.backupPicker?.id == id { self.backupPicker?.cancel() }
      OperatorBackup(id: id)?.discard()
    }.runOnQueue(.main)

    AsyncFunction("requestBinary") { (id: String, url: String, headers: [String: String], timeoutMs: Double, promise: Promise) in
      guard (1 ... 120_000).contains(timeoutMs) else { promise.resolve(["error": "invalid_request"]); return }
      guard let request = ConnectionHTTP.request(url, method: "GET", headers: headers, body: nil, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_url"])
        return
      }
      self.http.start(id: id, request: request, limit: ConnectionHTTP.accountAssetLimit, binary: true) { promise.resolve($0) }
    }

    AsyncFunction("requestMultipart") { (id: String, url: String, headers: [String: String], file: [String: String],
                                         fields: [String: String], timeoutMs: Double, promise: Promise) in
      self.sendMultipart(id: id, url: url, headers: headers, file: file, fields: fields,
                         timeoutMs: timeoutMs, limit: ConnectionHTTP.accountAssetLimit, promise: promise)
    }

    AsyncFunction("prepareFilePage") { (file: [String: String], fields: [String: String]) -> [String: String] in
      do {
        let (upload, contentType) = try CoverMultipart.build(file, pdfFields: fields)
        return ["path": upload.path, "contentType": contentType]
      } catch ImportMultipart.Failure.changedCopy {
        return ["error": "pdf_copy_changed"]
      } catch {
        return ["error": CoverMultipart.diskFull(error) ? "pdf_disk_full" : "pdf_stage_failed"]
      }
    }

    AsyncFunction("prepareCoverMultipart") { (file: [String: String]) -> [String: String] in
      do {
        let (upload, contentType) = try CoverMultipart.build(file)
        return ["path": upload.path, "contentType": contentType]
      } catch ImportMultipart.Failure.changedCopy {
        return ["error": "cover_local_missing"]
      } catch {
        return ["error": "cover_stage_failed"]
      }
    }

    AsyncFunction("requestCoverMultipart") { (id: String, url: String, headers: [String: String], path: String, contentType: String,
                                              timeoutMs: Double, promise: Promise) in
      guard (1 ... 900_000).contains(timeoutMs),
        var request = ConnectionHTTP.request(url, method: "POST", headers: headers, body: nil, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_request", "delivery": "unsent"])
        return
      }
      request.setValue(contentType, forHTTPHeaderField: "Content-Type")
      let upload = URL(fileURLWithPath: path)
      self.http.start(id: id, request: request, limit: ConnectionHTTP.accountAssetLimit, upload: upload) { result in
        try? FileManager.default.removeItem(at: upload)
        promise.resolve(result)
      }
    }

    AsyncFunction("pickAccountFile") { (mimeTypes: [String], promise: Promise) in
      let types = mimeTypes.compactMap { UTType(mimeType: $0) }
      guard !types.isEmpty, self.picker == nil, self.importPicker == nil, let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      let picker = AccountFilePicker { [weak self] result in
        self?.picker = nil
        promise.resolve(result)
      }
      self.picker = picker
      let controller = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
      controller.delegate = picker
      presenter.present(controller, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("pickPagePDF") { (path: String, promise: Promise) in
      guard self.picker == nil, self.importPicker == nil, let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      let picker = AuthoredFilePicker(path: path, limit: CoverMultipart.pdfLimit, types: ["pdf": "application/pdf"]) { [weak self] result in
        self?.picker = nil
        promise.resolve(result)
      }
      self.picker = picker
      let controller = UIDocumentPickerViewController(forOpeningContentTypes: [.pdf], asCopy: false)
      controller.delegate = picker
      presenter.present(controller, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("pickCoverImage") { (path: String, limit: Int, promise: Promise) in
      let types = CoverMultipart.types.keys.compactMap { UTType(filenameExtension: $0) }
      guard (1 ... CoverMultipart.limit).contains(limit), !types.isEmpty, self.picker == nil, self.importPicker == nil,
        let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      let picker = AuthoredFilePicker(path: path, limit: limit) { [weak self] result in
        self?.picker = nil
        promise.resolve(result)
      }
      self.picker = picker
      let controller = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
      controller.delegate = picker
      presenter.present(controller, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("pickImportFiles") { (directory: String, extensions: [String], maxFiles: Int, limit: Int, promise: Promise) in
      var types = extensions.compactMap { UTType(filenameExtension: $0) }
      if maxFiles > 1 { types.append(.image) }
      else { types.append(.plainText) }
      guard !types.isEmpty, self.importPicker == nil, self.picker == nil,
        let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.resolve(["error": "pickFailed"])
        return
      }
      let picker = ImportFilePicker(directory: directory, limit: limit, maxFiles: maxFiles, extensions: extensions) { [weak self] result in
        self?.importPicker = nil
        promise.resolve(result)
      }
      self.importPicker = picker
      let controller = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
      controller.allowsMultipleSelection = maxFiles > 1
      controller.delegate = picker
      presenter.present(controller, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("readImportCsv") { (directory: String, limit: Int, size: Int, hash: String) -> [String: String] in
      do { return ["csv": try ImportMultipart.readCsv(directory: directory, limit: limit, size: size, hash: hash)] }
      catch { return ["error": "import_copy_changed"] }
    }

    AsyncFunction("prepareImport") { (directory: String, workspace: String, parent: String?, files: [[String: String]], limit: Int) -> [String: String] in
      do {
        let (upload, contentType) = try ImportMultipart.build(directory: directory, workspace: workspace, parent: parent, files: files, limit: limit)
        return ["path": upload.path, "contentType": contentType]
      } catch ImportMultipart.Failure.changedCopy {
        return ["error": "import_copy_changed"]
      } catch ImportMultipart.Failure.diskFull {
        return ["error": "import_disk_full"]
      } catch {
        return ["error": "import_stage_failed"]
      }
    }

    AsyncFunction("requestImport") { (id: String, url: String, headers: [String: String], path: String, contentType: String,
                                      timeoutMs: Double, promise: Promise) in
      guard (1 ... 900_000).contains(timeoutMs),
        var request = ConnectionHTTP.request(url, method: "POST", headers: headers, body: nil, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_request", "delivery": "unsent"])
        return
      }
      request.setValue(contentType, forHTTPHeaderField: "Content-Type")
      let upload = URL(fileURLWithPath: path)
      self.http.start(id: id, request: request, limit: 8 * 1024 * 1024, upload: upload, progress: { [weak self] percent in
        self?.sendEvent("importUploadProgress", ["id": id, "percent": percent])
      }) { result in
        try? FileManager.default.removeItem(at: upload)
        promise.resolve(result)
      }
    }

    AsyncFunction("cancelRequest") { (id: String) in self.http.cancel(id) }
  }

  private func sendMultipart(id: String, url: String, headers: [String: String], file: [String: String],
                             fields: [String: String], timeoutMs: Double, limit: Int, promise: Promise) {
    guard (1 ... 120_000).contains(timeoutMs) else { promise.resolve(["error": "invalid_request"]); return }
    guard var request = ConnectionHTTP.request(url, method: "POST", headers: headers, body: nil, timeoutMs: timeoutMs) else {
      promise.resolve(["error": "invalid_url"])
      return
    }
    guard let part = ConnectionHTTP.multipart(file, fields: fields, limit: limit) else {
      promise.resolve(["error": "invalid_request", "delivery": "unsent"])
      return
    }
    request.setValue(part.contentType, forHTTPHeaderField: "Content-Type")
    request.httpBody = part.body
    http.start(id: id, request: request, limit: ConnectionHTTP.accountAssetLimit) { promise.resolve($0) }
  }

  private func stopMonitor() {
    Self.queue.async {
      self.monitor?.cancel()
      self.monitor = nil
    }
  }
}


private final class AccountFilePicker: NSObject, UIDocumentPickerDelegate, @unchecked Sendable {
  private let complete: @Sendable ([String: String]?) -> Void

  init(complete: @escaping @Sendable ([String: String]?) -> Void) {
    self.complete = complete
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { complete(nil) }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let url = urls.first else { complete(nil); return }
    DispatchQueue.global(qos: .userInitiated).async {
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      var result = ["error": "invalid_request"]
      NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: nil) { file in
        guard let mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType,
          let handle = try? FileHandle(forReadingFrom: file) else { return }
        defer { try? handle.close() }
        let limit = ConnectionHTTP.accountAssetLimit
        var bytes = Data()
        while bytes.count <= limit {
          let chunk: Data?
          do { chunk = try handle.read(upToCount: limit + 1 - bytes.count) } catch { return }
          guard let chunk, !chunk.isEmpty else { break }
          bytes.append(chunk)
        }
        if bytes.count > limit { result = ["error": "request_too_large"]; return }
        // The server identifies the content independently. Only the extension is needed in the upload name.
        result = ["filename": "avatar." + file.pathExtension.lowercased(), "contentType": mime, "base64": bytes.base64EncodedString()]
      }
      DispatchQueue.main.async { [result] in self.complete(result) }
    }
  }
}
