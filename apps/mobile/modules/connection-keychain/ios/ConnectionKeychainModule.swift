import ExpoModulesCore
import Foundation
import Network

public final class ConnectionKeychainModule: Module {
  private static let queue = DispatchQueue(label: "dev.nibloft.connection.storage")
  private let storage = ConnectionKeychain()
  private let http = ConnectionHTTP()
  private let owner = UUID()
  private var monitor: NWPathMonitor?

  public func definition() -> ModuleDefinition {
    Name("ConnectionKeychain")
    Events("connectionPathChanged")
    OnStartObserving("connectionPathChanged") {
      Self.queue.async {
        guard self.monitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
          self?.sendEvent("connectionPathChanged", ["available": path.status == .satisfied])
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
    OnDestroy {
      self.stopMonitor()
      self.http.shutdown()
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

    AsyncFunction("cancelRequest") { (id: String) in self.http.cancel(id) }
  }

  private func stopMonitor() {
    Self.queue.async {
      self.monitor?.cancel()
      self.monitor = nil
    }
  }
}
