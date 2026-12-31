import ExpoModulesCore
import UIKit
import UserNotifications

public final class NibloftNotificationsModule: Module {
  public func definition() -> ModuleDefinition {
    let center = UNUserNotificationCenter.current()
    let callbacks = NotificationCallbacks.shared
    let keys = InstallationKeys()

    Name("NibloftNotifications")
    Events("notificationWork")

    OnStartObserving("notificationWork") { [weak self] in
      DispatchQueue.main.async {
        callbacks.notify = { [weak self] in self?.sendEvent("notificationWork", [:]) }
      }
    }
    OnStopObserving("notificationWork") {
      DispatchQueue.main.async { callbacks.notify = nil }
    }

    AsyncFunction("authorization") { () async -> String in
      let settings = await center.notificationSettings()
      switch settings.authorizationStatus {
      case .notDetermined: return "undetermined"
      case .denied: return "denied"
      case .provisional, .ephemeral: return "provisional"
      case .authorized: return settings.alertSetting == .disabled ? "denied" : "authorized"
      @unknown default: return "denied"
      }
    }
    AsyncFunction("requestAuthorization") { () async throws in
      _ = try await center.requestAuthorization(options: [.alert, .sound, .badge])
    }
    AsyncFunction("isForeground") { UIApplication.shared.applicationState == .active }.runOnQueue(.main)
    AsyncFunction("register") {
      UIApplication.shared.registerForRemoteNotifications()
    }.runOnQueue(.main)
    AsyncFunction("token") { () -> [String: String] in
      if let token = callbacks.token { return ["value": token] }
      return callbacks.tokenFailed ? ["status": "unavailable"] : [:]
    }.runOnQueue(.main)
    AsyncFunction("drain") { callbacks.drain() }.runOnQueue(.main)
    AsyncFunction("completeBackground") { (ticket: String, changed: Bool) in
      callbacks.complete(ticket, changed: changed)
    }.runOnQueue(.main)

    AsyncFunction("schedule") {
      (id: String, title: String, body: String, due: Double?, target: String?, installationId: String?, handles: [String]?) async throws -> Bool in
      guard id.hasPrefix(NotificationCallbacks.prefix) else { return false }
      let content = UNMutableNotificationContent()
      content.title = title
      content.body = body
      content.sound = .default
      if let target { content.userInfo["nibloft-target"] = target }
      if let installationId { content.userInfo["nibloft-installation"] = installationId }
      if let handles { content.userInfo["nibloft-handles"] = handles }
      if let due { content.userInfo["nibloft-reminder-due"] = due }
      let trigger = due.map { UNTimeIntervalNotificationTrigger(timeInterval: max(1, $0 - Date().timeIntervalSince1970), repeats: false) }
      return try await callbacks.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger), center: center)
    }
    AsyncFunction("associate") { (installationId: String, handles: [String]) async in
      await callbacks.associate(installationId, handles)
    }
    AsyncFunction("scheduled") { () async -> [String] in
      await center.pendingNotificationRequests().map(\.identifier)
    }
    AsyncFunction("scheduledAlerts") { () async -> [[String: Any]] in
      await center.pendingNotificationRequests().map { request in
        let content = request.content
        let info = content.userInfo
        var item: [String: Any] = ["id": request.identifier, "title": content.title, "body": content.body]
        item["dueAt"] = info["nibloft-reminder-due"] as? Double
        item["target"] = info["nibloft-target"] as? String
        item["installationId"] = info["nibloft-installation"] as? String
        return item
      }
    }
    AsyncFunction("delivered") { () async -> [[String: Any]] in
      await center.deliveredNotifications().map {
        let request = $0.request
        let info = request.content.userInfo
        let remote = request.trigger is UNPushNotificationTrigger
        var item: [String: Any] = ["id": request.identifier, "remote": remote, "deliveredAt": Int($0.date.timeIntervalSince1970)]
        if remote {
          item["installationId"] = info["installationId"] as? String
          item["eventHandle"] = info["eventHandle"] as? String
        } else {
          item["installationId"] = info["nibloft-installation"] as? String
          item["eventHandles"] = info["nibloft-handles"] as? [String]
          item["reminderDue"] = info["nibloft-reminder-due"] as? Double
        }
        return item
      }
    }
    AsyncFunction("removeScheduled") { (ids: [String]) in center.removePendingNotificationRequests(withIdentifiers: ids) }
    AsyncFunction("removeDelivered") { (ids: [String]) in center.removeDeliveredNotifications(withIdentifiers: ids) }
    AsyncFunction("setSuppressed") { (targets: [String]) in callbacks.suppressed = Set(targets) }.runOnQueue(.main)

    // Without the permission for it this changes nothing.
    AsyncFunction("setBadge") { (count: Int) async throws in try await center.setBadgeCount(max(0, count)) }

    AsyncFunction("ensureKey") { (slot: String) in try keys.ensure(slot) }
    AsyncFunction("readKey") { (slot: String) in try keys.load(slot)?.publicKey.rawRepresentation.pushBase64URL }
    AsyncFunction("deleteKey") { (slot: String) in try keys.remove(slot) }
    AsyncFunction("sign") { (slot: String, bytes: String) in try keys.sign(slot, bytes) }
    AsyncFunction("hmac") { (secret: String, bytes: String) in try keys.hmac(secret, bytes) }
  }
}
