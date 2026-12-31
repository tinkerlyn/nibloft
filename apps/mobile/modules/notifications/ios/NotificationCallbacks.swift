import ExpoModulesCore
import UIKit
import UserNotifications

final class NotificationCallbacks: NSObject, UNUserNotificationCenterDelegate {
  static let shared = NotificationCallbacks()
  static let prefix = "nibloft-push:"
  var notify: (() -> Void)?
  var token: String?
  var tokenFailed = false
  var suppressed = Set<String>()
  private var events: [[String: String]] = []
  private var background: [String: (UIBackgroundFetchResult) -> Void] = [:]

  // Main-actor reservations close the gap between deciding to present and
  // UserNotifications writing its pending or delivered records.
  private var presented: [String: Date] = [:]
  private var adding = Set<String>()
  private var addWaiters: [CheckedContinuation<Void, Never>] = []

  private func scoped(_ installationId: String, _ handle: String) -> String {
    installationId + ":" + handle
  }

  private func handles(_ request: UNNotificationRequest) -> Set<String> {
    let info = request.content.userInfo
    if request.trigger is UNPushNotificationTrigger,
       let installation = info["installationId"] as? String, let handle = info["eventHandle"] as? String {
      return [scoped(installation, handle)]
    }
    guard let installation = info["nibloft-installation"] as? String,
          let values = info["nibloft-handles"] as? [String] else { return [] }
    return Set(values.map { scoped(installation, $0) })
  }

  @MainActor private func remember(_ keys: Set<String>) {
    let now = Date()
    presented = presented.filter { now.timeIntervalSince($0.value) < 600 }
    for key in keys { presented[key] = now }
  }

  @MainActor func associate(_ installationId: String, _ handles: [String]) {
    remember(Set(handles.map { scoped(installationId, $0) }))
  }

  @MainActor private func alreadyPresented(_ keys: Set<String>) -> Bool {
    keys.contains { key in
      presented[key].map { Date().timeIntervalSince($0) < 600 } ?? false
    }
  }

  @MainActor private func isDuplicate(_ keys: Set<String>, center: UNUserNotificationCenter) async -> Bool {
    if keys.isEmpty { return false }
    if alreadyPresented(keys) { return true }
    let pending = await center.pendingNotificationRequests()
    let delivered = await center.deliveredNotifications()
    return pending.contains { !handles($0).isDisjoint(with: keys) }
      || delivered.contains { !handles($0.request).isDisjoint(with: keys) }
  }

  @MainActor func add(_ request: UNNotificationRequest, center: UNUserNotificationCenter) async throws -> Bool {
    let keys = handles(request)
    if await isDuplicate(keys, center: center) || alreadyPresented(keys) || !adding.isDisjoint(with: keys) { return false }
    adding.formUnion(keys)
    defer {
      adding.subtract(keys)
      let waiters = addWaiters
      addWaiters.removeAll()
      for waiter in waiters { waiter.resume() }
    }
    try await center.add(request)
    remember(keys)
    return true
  }

  private func genericAlert(_ userInfo: [AnyHashable: Any]) -> Bool {
    guard let aps = userInfo["aps"] as? [String: Any],
          let alert = aps["alert"] as? [String: Any], alert.count == 1,
          let key = alert["loc-key"] as? String,
          let installation = userInfo["installationId"] as? String,
          let handle = userInfo["eventHandle"] as? String,
          aps["thread-id"] as? String == installation,
          installation.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil,
          handle.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil else { return false }
    return ["PUSH_REMINDER_DUE", "PUSH_COMMENT_REPLY", "PUSH_MENTION", "PUSH_ASSIGNED", "PUSH_WATCHED"].contains(key)
  }

  func drain() -> [[String: String]] {
    let result = events
    events.removeAll()
    return result
  }

  func enqueue(_ event: [String: String]) {
    if events.count == 64, let discarded = events.removeFirst()["completion"] { complete(discarded, changed: false) }
    events.append(event)
    notify?()
  }

  private func payload(_ userInfo: [AnyHashable: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(userInfo),
          let data = try? JSONSerialization.data(withJSONObject: userInfo), data.count <= 2048 else { return nil }
    return String(data: data, encoding: .utf8)
  }

  func received(_ userInfo: [AnyHashable: Any], completion: @escaping (UIBackgroundFetchResult) -> Void) {
    guard let payload = payload(userInfo) else { completion(.noData); return }
    let ticket = UUID().uuidString
    background[ticket] = completion
    enqueue(["kind": "remote", "payload": payload, "completion": ticket,
             "receivedAt": String(Int(Date().timeIntervalSince1970))])
    DispatchQueue.main.asyncAfter(deadline: .now() + 24) { self.complete(ticket, changed: false) }
  }

  func complete(_ ticket: String, changed: Bool) {
    background.removeValue(forKey: ticket)?(changed ? .newData : .noData)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completion: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let receivedAt = String(Int(Date().timeIntervalSince1970))
    Task { @MainActor in
      let request = notification.request
      if request.trigger is UNPushNotificationTrigger {
        guard self.genericAlert(request.content.userInfo),
              let payload = self.payload(request.content.userInfo) else { completion([]); return }
        // A reminder's opaque handle can only suppress an alert once it is associated
        // with that exact event. Installation and delivery time do not identify a reminder.
        let keys = self.handles(request)
        let inCenter = await self.isDuplicate(keys, center: center)
        // A failed local add must not consume the system's fallback presentation.
        while !inCenter && !self.adding.isDisjoint(with: keys) {
          await withCheckedContinuation { self.addWaiters.append($0) }
        }
        let duplicate = inCenter || self.alreadyPresented(keys)
        if !duplicate { self.remember(keys) }
        completion(duplicate ? [] : [.banner, .list])
        // Even when a pre-existing local banner won, JS can reconcile the inbox.
        self.enqueue(["kind": "remote", "payload": payload, "receivedAt": receivedAt, "presented": "1"])
        return
      }
      let target = request.content.userInfo["nibloft-target"] as? String
      completion(target.map(self.suppressed.contains) == true ? [.list] : [.banner, .list, .sound])
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completion: @escaping () -> Void
  ) {
    DispatchQueue.main.async {
      defer { completion() }
      guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
      let request = response.notification.request
      if request.trigger is UNPushNotificationTrigger, let payload = self.payload(request.content.userInfo) {
        // iPadOS has taken it away, so nothing else says that it was shown: the app would show the same one again.
        self.remember(self.handles(request))
        self.enqueue(["kind": "tapRemote", "payload": payload])
      } else if request.identifier.hasPrefix(Self.prefix) {
        var event = ["kind": "tapLocal", "id": request.identifier]
        if request.content.userInfo["nibloft-reminder-due"] != nil { event["reminder"] = "1" }
        self.enqueue(event)
      }
    }
  }
}

public final class NibloftNotificationSubscriber: ExpoAppDelegateSubscriber {
  public func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    UNUserNotificationCenter.current().delegate = NotificationCallbacks.shared
    return true
  }

  public func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    DispatchQueue.main.async {
      let callbacks = NotificationCallbacks.shared
      callbacks.token = deviceToken.pushBase64URL
      callbacks.tokenFailed = false
      callbacks.enqueue(["kind": "token"])
    }
  }

  public func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    DispatchQueue.main.async {
      let callbacks = NotificationCallbacks.shared
      callbacks.token = nil
      callbacks.tokenFailed = true
      callbacks.enqueue(["kind": "token"])
    }
  }

  public func application(
    _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completion: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    DispatchQueue.main.async { NotificationCallbacks.shared.received(userInfo, completion: completion) }
  }
}
