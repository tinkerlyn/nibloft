import ExpoModulesCore
import Foundation

/// Every Expo module instance in this process uses the same keyed gate.
final class ConnectionGate: @unchecked Sendable {
  static let shared = ConnectionGate()
  private let queue = DispatchQueue(label: "dev.nibloft.connection.gate")
  private var active: [String: Lease] = [:]
  private var waiting: [String: [Lease]] = [:]

  private struct Lease {
    let owner: UUID
    let id = UUID().uuidString
    let promise: Promise
  }

  func acquire(_ key: String, owner: UUID, promise: Promise) {
    queue.async {
      let lease = Lease(owner: owner, promise: promise)
      if self.active[key] == nil {
        self.active[key] = lease
        promise.resolve(lease.id)
      } else {
        self.waiting[key, default: []].append(lease)
      }
    }
  }

  func release(_ key: String, owner: UUID, id: String) {
    queue.async {
      guard let lease = self.active[key], lease.owner == owner, lease.id == id else { return }
      self.advance(key)
    }
  }

  func close(owner: UUID) {
    queue.async {
      for key in Array(self.waiting.keys) {
        self.waiting[key]?.removeAll { $0.owner == owner }
      }
      for key in self.active.filter({ $0.value.owner == owner }).map(\.key) {
        self.advance(key)
      }
    }
  }

  private func advance(_ key: String) {
    if let next = waiting[key]?.first {
      waiting[key]?.removeFirst()
      if waiting[key]?.isEmpty == true { waiting.removeValue(forKey: key) }
      active[key] = next
      next.promise.resolve(next.id)
    } else {
      waiting.removeValue(forKey: key)
      active.removeValue(forKey: key)
    }
  }
}
