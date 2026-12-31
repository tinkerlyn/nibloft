import ExpoModulesCore
import Foundation
import Network
import UIKit
import UniformTypeIdentifiers

public final class ConnectionKeychainModule: Module {
  private static let queue = DispatchQueue(label: "dev.nibloft.connection.storage")
  private let storage = ConnectionKeychain()
  private let http = ConnectionHTTP()
  private let sockets = ConnectionSocket()
  private let owner = UUID()
  private var picker: (any UIDocumentPickerDelegate)?
  private var importPicker: ImportFilePicker?
  private var photoPicker: AttachmentPhotoPicker?
  private var camera: AttachmentCamera?
  private var monitor: NWPathMonitor?

  private static func downloadPath(_ path: NWPath?) -> [String: Bool] {
    ["available": path?.status != .unsatisfied]
  }

  public func definition() -> ModuleDefinition {
    Name("ConnectionKeychain")
    Events("connectionPathChanged", "importUploadProgress", "socketOpened", "socketMessage", "socketClosed")
    View(ImportSheetBar.self) {
      Events("onClose", "onPrimary")
      Prop("title") { (view: ImportSheetBar, value: String) in view.setTitle(value) }
      Prop("closeLabel") { (view: ImportSheetBar, value: String) in view.setClose(value) }
      Prop("primaryLabel") { (view: ImportSheetBar, value: String) in view.setPrimary(value) }
      Prop("primaryEnabled") { (view: ImportSheetBar, value: Bool) in view.setPrimaryEnabled(value) }
    }

    View(FileDropView.self) {
      Events("onFiles")
      Prop("enabled") { (view: FileDropView, value: Bool) in view.enabled = value }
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
    OnCreate {
      // Remove any temporary archive left by an interrupted export on an older app version.
      let staging = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-operator-exports", isDirectory: true)
      try? FileManager.default.removeItem(at: staging)
      DroppedFiles.removeAll()
    }
    OnDestroy {
      self.stopMonitor()
      self.http.shutdown()
      self.sockets.shutdown()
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

    // Synchronous, so that frames leave in the order they were sent; each only hands its work to the socket's queue.
    Function("openSocket") { (id: String, url: String) -> Bool in
      guard let request = ConnectionSocket.request(url) else { return false }
      self.sockets.open(id: id, request: request) { [weak self] event in
        switch event {
        case .opened: self?.sendEvent("socketOpened", ["id": id])
        case let .message(data): self?.sendEvent("socketMessage", ["id": id, "base64": data.base64EncodedString()])
        case let .closed(code, reason, error):
          self?.sendEvent("socketClosed", ["id": id, "code": code, "reason": reason, "error": error as Any])
        }
      }
      return true
    }
    Function("sendSocket") { (id: String, base64: String) in
      guard let data = Data(base64Encoded: base64) else { return }
      self.sockets.send(id: id, data: data)
    }
    Function("closeSocket") { (id: String) in self.sockets.close(id: id) }

    AsyncFunction("requestCardImage") { (id: String, url: String, host: String, timeoutMs: Double, kind: String, promise: Promise) in
      guard let profile = CardImage.Profile(rawValue: kind),
        let request = CardImage.request(url, host: host, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_url"])
        return
      }
      let slots = profile == .document ? CardImage.documentSlots : nil
      if slots?.wait(timeout: .now()) == .timedOut {
        promise.resolve(["error": "throttled"])
        return
      }
      self.http.start(id: id, request: request, limit: profile.byteLimit, responseBody: .nativeImage) { response in
        guard let image = CardImage(response) else {
          slots?.signal()
          let failure = response["status"] as? Int == 200 ? "malformed" : "server_error"
          promise.resolve(["error": response["error"] as? String ?? failure])
          return
        }
        CardImage.decoding.async {
          defer { slots?.signal() }
          guard let display = image.display(profile) else {
            promise.resolve(["error": "malformed"])
            return
          }
          promise.resolve(["base64": display.base64, "mime": display.mime, "width": display.width, "height": display.height] as [String: Any])
        }
      }
    }

    AsyncFunction("requestBinary") { (id: String, url: String, headers: [String: String], timeoutMs: Double, promise: Promise) in
      guard (1 ... 120_000).contains(timeoutMs) else { promise.resolve(["error": "invalid_request"]); return }
      guard let request = ConnectionHTTP.request(url, method: "GET", headers: headers, body: nil, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_url"])
        return
      }
      self.http.start(id: id, request: request, limit: ConnectionHTTP.accountAssetLimit, responseBody: .base64) { promise.resolve($0) }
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

    AsyncFunction("requestUploadChunk") { (id: String, url: String, headers: [String: String], path: String, offset: Int, length: Int,
                                           timeoutMs: Double, promise: Promise) in
      guard (1 ... 120_000).contains(timeoutMs),
        var request = ConnectionHTTP.request(url, method: "PATCH", headers: headers, body: nil, timeoutMs: timeoutMs) else {
        promise.resolve(["error": "invalid_request", "delivery": "unsent"])
        return
      }
      guard let body = AttachmentCopy.slice(path, offset: offset, length: length) else {
        promise.resolve(["copyChanged": true])
        return
      }
      request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
      request.httpBody = body
      self.http.start(id: id, request: request, limit: ConnectionHTTP.accountAssetLimit) { promise.resolve($0) }
    }

    AsyncFunction("pickAttachments") { (source: String, paths: [String], limit: Int, promise: Promise) in
      guard (1 ... 10).contains(paths.count), (1 ... AttachmentCopy.limit).contains(limit), ["files", "photos", "camera"].contains(source),
        self.picker == nil, self.importPicker == nil, self.photoPicker == nil, self.camera == nil,
        let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      if source == "camera" {
        guard AttachmentCamera.available, !AttachmentCamera.refused else {
          promise.resolve(["error": "camera_unavailable"])
          return
        }
        let camera = AttachmentCamera(path: paths[0], limit: limit) { [weak self] result in
          self?.camera = nil
          promise.resolve(result)
        }
        self.camera = camera
        presenter.present(AttachmentCamera.controller(delegate: camera), animated: true)
        return
      }
      if source == "photos" {
        let picker = AttachmentPhotoPicker(paths: paths, limit: limit) { [weak self] result in
          self?.photoPicker = nil
          promise.resolve(result)
        }
        self.photoPicker = picker
        presenter.present(AttachmentPhotoPicker.controller(selectionLimit: paths.count, delegate: picker), animated: true)
        return
      }
      let picker = AttachmentFilePicker(paths: paths, limit: limit) { [weak self] result in
        self?.picker = nil
        promise.resolve(result)
      }
      self.picker = picker
      presenter.present(AttachmentFilePicker.controller(multiple: paths.count > 1, delegate: picker), animated: true)
    }.runOnQueue(.main)

    Function("cameraAvailable") { AttachmentCamera.available }

    AsyncFunction("adoptDroppedFiles") { (files: [[String: String]], paths: [String], limit: Int, promise: Promise) in
      guard (1 ... 10).contains(files.count), (1 ... AttachmentCopy.limit).contains(limit) else {
        promise.resolve(["error": "invalid_request"])
        return
      }
      DispatchQueue.global(qos: .userInitiated).async { promise.resolve(DroppedFiles.adopt(files, to: paths, limit: limit)) }
    }

    AsyncFunction("pastedFiles") { (promise: Promise) in
      DroppedFiles.receive(UIPasteboard.general.itemProviders) { files, failed in promise.resolve(["files": files, "failed": failed]) }
    }.runOnQueue(.main)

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
