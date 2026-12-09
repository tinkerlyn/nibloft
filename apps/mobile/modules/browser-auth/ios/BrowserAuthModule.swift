import AuthenticationServices
import ExpoModulesCore
import ObjectiveC
import os
import UIKit

private struct BrowserCallback {
  let redirect: String
  let matcher: ASWebAuthenticationSession.Callback

  init?(_ redirect: String) {
    guard let parts = URLComponents(string: redirect), let host = parts.host,
      parts.user == nil, parts.password == nil, parts.port == nil,
      parts.query == nil, parts.fragment == nil, !parts.path.isEmpty
    else { return nil }

    self.redirect = redirect
    switch parts.scheme {
    case "https":
      matcher = .https(host: host, path: parts.path)
    case "nibloft":
      matcher = .customScheme("nibloft")
    default:
      return nil
    }
  }

  func matches(_ url: URL) -> Bool {
    // Apple's custom-scheme matcher checks the scheme. Also pin the exact host and path.
    let raw = url.absoluteString
    return matcher.matchesURL(url) && !raw.contains("#")
      && (raw == redirect || raw.hasPrefix(redirect + "?"))
  }
}

@MainActor
private final class PresentationContext: NSObject, ASWebAuthenticationPresentationContextProviding {
  let window: UIWindow

  init(window: UIWindow) {
    self.window = window
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    window
  }
}

private final class SessionLifetime: NSObject {
  private let completed = OSAllocatedUnfairLock(initialState: false)
  let onEnd: @Sendable () -> Void

  init(onEnd: @escaping @Sendable () -> Void) {
    self.onEnd = onEnd
  }

  func markCompleted() {
    completed.withLock { $0 = true }
  }

  deinit {
    if !completed.withLock({ $0 }) { onEnd() }
  }
}

@MainActor
private final class BrowserSessions {
  static let shared = BrowserSessions()
  private static var lifetimeKey: UInt8 = 0

  private final class BrowserRun {
    let id: UUID
    // AuthenticationServices retains the session until it finishes on this deployment target.
    weak var session: ASWebAuthenticationSession?
    let presentation: PresentationContext
    let promise: Promise

    init(id: UUID, session: ASWebAuthenticationSession, presentation: PresentationContext, promise: Promise) {
      self.id = id
      self.session = session
      self.presentation = presentation
      self.promise = promise
    }
  }

  private final class Flow {
    let id = UUID()
    let owner: UUID
    weak var window: UIWindow?
    let sceneId: String?
    var browser: BrowserRun?
    var cancelled = false
    var finishing = false

    init(owner: UUID, window: UIWindow?) {
      self.owner = owner
      self.window = window
      self.sceneId = window?.windowScene?.session.persistentIdentifier
    }
  }

  private var active: Flow?
  private var observers: [UUID: ([String: Any]) -> Void] = [:]
  private var disconnectObserver: NSObjectProtocol?
  private var coldStart = true
  #if targetEnvironment(simulator)
  private var reloadCheck: (id: UUID, invalidated: Bool)?
  #endif

  private init() {
    disconnectObserver = NotificationCenter.default.addObserver(
      forName: UIScene.didDisconnectNotification, object: nil, queue: .main
    ) { [weak self] notification in
      MainActor.assumeIsolated {
        guard let self, let scene = notification.object as? UIScene,
          let flow = self.active, flow.sceneId == scene.session.persistentIdentifier, !flow.finishing else { return }
        self.invalidate(flow)
      }
    }
  }

  func acquire(owner: UUID, window: UIWindow?) throws -> String {
    if let flow = active, flow.sceneId != nil, flow.window?.windowScene == nil, !flow.finishing { invalidate(flow) }
    guard active == nil else {
      throw Exception(name: "BrowserAuth", description: "A sign-in is already active.", code: "browser_busy")
    }
    guard window?.windowScene?.activationState == .foregroundActive else {
      throw Exception(name: "BrowserAuth", description: "The sign-in window is not active.", code: "browser_unavailable")
    }
    let flow = Flow(owner: owner, window: window)
    active = flow
    publish()
    return flow.id.uuidString
  }

  func start(owner: UUID, id: String, authorizeUrl: String, redirect: String, ephemeral: Bool, promise: Promise) {
    guard let flow = owned(owner, id), !flow.cancelled, !flow.finishing else {
      promise.reject("cancelled", "Sign-in has ended.")
      return
    }
    guard flow.browser == nil else {
      promise.reject("browser_busy", "A browser sign-in is already active.")
      return
    }
    guard let authorize = URL(string: authorizeUrl), authorize.host != nil,
      authorize.user == nil, authorize.password == nil, authorize.fragment == nil,
      Self.canOpen(authorize), let callback = BrowserCallback(redirect)
    else {
      promise.reject("browser_failed", "The browser sign-in request could not be opened.")
      return
    }
    guard let window = flow.window, window.windowScene?.activationState == .foregroundActive else {
      promise.reject("browser_unavailable", "The sign-in window is not active.")
      return
    }

    let flowId = flow.id
    let browserId = UUID()
    let presentation = PresentationContext(window: window)
    let lifetime = SessionLifetime { [weak self] in
      Task { @MainActor in
        guard let self, let active = self.active, active.id == flowId, let browser = active.browser, browser.id == browserId else { return }
        self.invalidate(active)
      }
    }
    let session = ASWebAuthenticationSession(url: authorize, callback: callback.matcher) { [weak self] url, error in
      lifetime.markCompleted()
      Task { @MainActor in
        self?.finishBrowser(flowId: flowId, browserId: browserId, callback: callback, url: url, error: error)
      }
    }
    objc_setAssociatedObject(session, &Self.lifetimeKey, lifetime, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    session.presentationContextProvider = presentation
    session.prefersEphemeralWebBrowserSession = ephemeral
    flow.browser = BrowserRun(id: browserId, session: session, presentation: presentation, promise: promise)
    if !session.start() {
      flow.browser = nil
      promise.reject("browser_failed", "The system could not start browser sign-in.")
    }
  }

  func cancelBrowser(owner: UUID, id: String) {
    if let flow = owned(owner, id) { stopBrowser(flow) }
  }

  func cancel(id: String) -> Bool {
    guard let flow = active, flow.id.uuidString == id, !flow.finishing else { return false }
    markCancelled(flow)
    return true
  }

  func beginExchange(owner: UUID, id: String) -> Bool {
    guard let flow = owned(owner, id), !flow.cancelled, !flow.finishing else { return false }
    flow.finishing = true
    publish()
    return true
  }

  func release(owner: UUID, id: String) {
    guard let flow = owned(owner, id) else { return }
    stopBrowser(flow)
    active = nil
    publish()
  }

  func invalidate(owner: UUID) {
    observers.removeValue(forKey: owner)
    guard let flow = active, flow.owner == owner else { return }
    #if targetEnvironment(simulator)
    if reloadCheck?.id == flow.id { reloadCheck?.invalidated = true }
    #endif
    invalidate(flow)
  }

  func bringForward(id: String) -> Bool {
    guard let flow = active, flow.id.uuidString == id, let scene = flow.window?.windowScene else { return false }
    UIApplication.shared.activateSceneSession(for: UISceneSessionActivationRequest(session: scene.session))
    return true
  }

  func observe(owner: UUID, observer: @escaping ([String: Any]) -> Void) {
    observers[owner] = observer
    observer(activity)
  }

  func stopObserving(owner: UUID) {
    observers.removeValue(forKey: owner)
  }

  func consumeColdStart() -> Bool {
    defer { coldStart = false }
    return coldStart
  }

  #if targetEnvironment(simulator)
  func prepareReloadCheck(id: String) -> Bool {
    guard let flow = active, flow.id.uuidString == id, flow.browser?.session != nil else { return false }
    reloadCheck = (id: flow.id, invalidated: false)
    return true
  }

  func reloadCheckStatus() -> Bool? { reloadCheck?.invalidated }

  func simulateSceneDisconnect(id: String) -> Bool {
    guard let flow = active, flow.id.uuidString == id, flow.browser?.session != nil,
      let scene = flow.window?.windowScene else { return false }
    // Keep the simulator window open while exercising the production observer.
    NotificationCenter.default.post(name: UIScene.didDisconnectNotification, object: scene)
    return active == nil
  }
  #endif

  private func invalidate(_ flow: Flow) {
    if !flow.finishing { markCancelled(flow) }
    stopBrowser(flow)
    active = nil
    publish()
  }

  private func markCancelled(_ flow: Flow) {
    flow.cancelled = true
    publish()
    stopBrowser(flow)
  }

  private func stopBrowser(_ flow: Flow) {
    guard let browser = flow.browser else { return }
    flow.browser = nil
    browser.session?.cancel()
    browser.promise.reject("cancelled", "Browser sign-in was cancelled.")
  }

  private func finishBrowser(flowId: UUID, browserId: UUID, callback: BrowserCallback, url: URL?, error: Error?) {
    guard let flow = active, flow.id == flowId, let browser = flow.browser, browser.id == browserId else { return }
    flow.browser = nil
    if let authError = error as? ASWebAuthenticationSessionError, authError.code == .canceledLogin {
      browser.promise.reject("cancelled", "Browser sign-in was cancelled.")
    } else if error != nil || url == nil {
      browser.promise.reject("browser_failed", "The system could not finish browser sign-in.")
    } else if let url, callback.matches(url) {
      browser.promise.resolve(url.absoluteString)
    } else {
      browser.promise.reject("callback_mismatch", "The browser returned to an unexpected address.")
    }
  }

  private func owned(_ owner: UUID, _ id: String) -> Flow? {
    guard let flow = active, flow.owner == owner, flow.id.uuidString == id else { return nil }
    return flow
  }

  private var activity: [String: Any] {
    [
      "id": active?.id.uuidString as Any? ?? NSNull(),
      "cancelled": active?.cancelled ?? false,
      "finishing": active?.finishing ?? false,
    ]
  }

  private func publish() {
    let state = activity
    for observer in observers.values { observer(state) }
  }

  private static func canOpen(_ url: URL) -> Bool {
    #if DEBUG
    if url.scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(url.host ?? "") { return true }
    #endif
    return url.scheme == "https"
  }
}

public final class BrowserAuthModule: Module {
  private let id = UUID()

  public func definition() -> ModuleDefinition {
    let owner = id
    let invalidate = {
      Task { @MainActor in BrowserSessions.shared.invalidate(owner: owner) }
    }
    Name("BrowserAuth")
    Events("onFlowChange")

    OnAppContextDestroys { _ = invalidate() }
    OnDestroy { _ = invalidate() }
    OnStartObserving("onFlowChange") { [weak self] in
      Task { @MainActor in
        BrowserSessions.shared.observe(owner: owner) { [weak self] state in
          self?.sendEvent("onFlowChange", state)
        }
      }
    }
    OnStopObserving("onFlowChange") {
      Task { @MainActor in BrowserSessions.shared.stopObserving(owner: owner) }
    }

    Function("claimedRedirectUri") {
      Bundle.main.object(forInfoDictionaryKey: "NibloftClaimedAuthRedirect") as? String
    }

    Function("appVersion") {
      Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    AsyncFunction("acquire") { [weak self] (anchorTag: Int) in
      try MainActor.assumeIsolated {
        let window = self?.appContext?.findView(withTag: anchorTag, ofType: UIView.self)?.window
        return try BrowserSessions.shared.acquire(owner: owner, window: window)
      }
    }.runOnQueue(.main)

    AsyncFunction("start") { (id: String, authorizeUrl: String, redirect: String, ephemeral: Bool, promise: Promise) in
      MainActor.assumeIsolated {
        BrowserSessions.shared.start(owner: owner, id: id, authorizeUrl: authorizeUrl, redirect: redirect, ephemeral: ephemeral, promise: promise)
      }
    }.runOnQueue(.main)

    AsyncFunction("cancelBrowser") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.cancelBrowser(owner: owner, id: id) }
    }.runOnQueue(.main)

    AsyncFunction("cancel") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.cancel(id: id) }
    }.runOnQueue(.main)

    AsyncFunction("beginExchange") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.beginExchange(owner: owner, id: id) }
    }.runOnQueue(.main)

    AsyncFunction("release") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.release(owner: owner, id: id) }
    }.runOnQueue(.main)

    AsyncFunction("bringForward") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.bringForward(id: id) }
    }.runOnQueue(.main)

    AsyncFunction("consumeColdStart") {
      MainActor.assumeIsolated { BrowserSessions.shared.consumeColdStart() }
    }.runOnQueue(.main)

    Function("simulatorMode") { () -> String? in
      #if targetEnvironment(simulator)
      let args = ProcessInfo.processInfo.arguments
      if args.contains("--nibloft-auth-check") { return "check" }
      #endif
      return nil
    }

    #if targetEnvironment(simulator)
    AsyncFunction("prepareReloadCheck") { (id: String) in
      MainActor.assumeIsolated { BrowserSessions.shared.prepareReloadCheck(id: id) }
    }.runOnQueue(.main)

    AsyncFunction("reloadCheckStatus") {
      MainActor.assumeIsolated { BrowserSessions.shared.reloadCheckStatus() }
    }.runOnQueue(.main)

    AsyncFunction("simulateSceneDisconnect") { (id: String) in
      MainActor.assumeIsolated {
        guard ProcessInfo.processInfo.arguments.contains("--nibloft-auth-check") else { return false }
        return BrowserSessions.shared.simulateSceneDisconnect(id: id)
      }
    }.runOnQueue(.main)

    Function("checkCallbackMatching") { () -> [String: Bool] in
      let scheme = BrowserCallback("nibloft://oauth/callback")
      let https = BrowserCallback("https://nibloft.com/ipad/callback")
      let cases: [(String, BrowserCallback?, String, Bool)] = [
        ("custom scheme", scheme, "nibloft://oauth/callback?state=test", true),
        ("claimed HTTPS", https, "https://nibloft.com/ipad/callback?state=test", true),
        ("custom scheme wrong host", scheme, "nibloft://elsewhere/callback", false),
        ("custom scheme wrong suffix", scheme, "nibloft://oauth/callback.evil?state=test", false),
        ("path traversal", scheme, "nibloft://oauth/callback/../x?state=test", false),
        ("uppercase scheme", scheme, "NIBLOFT://oauth/callback?state=test", false),
        ("userinfo", scheme, "nibloft://user@oauth/callback?state=test", false),
        ("path with same prefix", scheme, "nibloft://oauth/callbackx", false),
        ("fragment", scheme, "nibloft://oauth/callback?state=test#fragment", false),
        ("wrong HTTPS host", https, "https://other.example/ipad/callback", false),
        ("HTTPS subdomain", https, "https://nibloft.com.evil.example/ipad/callback?state=test", false),
        ("child path", https, "https://nibloft.com/ipad/callback/x?state=test", false),
        ("wrong HTTPS path", https, "https://nibloft.com/elsewhere", false),
        ("trailing slash", https, "https://nibloft.com/ipad/callback/?state=test", false),
        ("encoded path", https, "https://nibloft.com/ipad/%63allback?state=test", false),
        ("encoded host", https, "https://%6Eibloft.com/ipad/callback?state=test", false),
        ("empty query", https, "https://nibloft.com/ipad/callback?", true),
        ("uppercase HTTPS host", https, "https://NIBLOFT.COM/ipad/callback?state=test", false),
        ("explicit default port", https, "https://nibloft.com:443/ipad/callback?state=test", false),
        ("extra query field", https, "https://nibloft.com/ipad/callback?state=test&extra=value", true),
        ("duplicate query field", scheme, "nibloft://oauth/callback?state=one&state=two", true),
      ]

      var results: [String: Bool] = [:]
      for (name, matcher, raw, expected) in cases {
        results[name] = URL(string: raw).flatMap { url in matcher.map { $0.matches(url) == expected } } ?? false
      }
      let rejectedRedirects = [
        "invalid URL": "https://[",
        "missing host": "https:/ipad/callback",
        "username": "https://user@nibloft.com/ipad/callback",
        // Foundation decodes this username to nil, so only the password guard rejects it.
        "password": "https://%FF:password@nibloft.com/ipad/callback",
        "port": "https://nibloft.com:443/ipad/callback",
        "query": "https://nibloft.com/ipad/callback?state=test",
        "empty query": "https://nibloft.com/ipad/callback?",
        "fragment": "https://nibloft.com/ipad/callback#fragment",
        "empty path": "https://nibloft.com",
        "unsupported scheme": "http://nibloft.com/ipad/callback",
      ]
      for (name, redirect) in rejectedRedirects {
        results["init rejects " + name] = BrowserCallback(redirect) == nil
      }
      // Foundation exposes an empty authority host as "", which passes the current initializer.
      results["init accepts empty custom-scheme host"] = BrowserCallback("nibloft:///callback") != nil

      let raw = "https://nibloft.com/ipad/callback?state=a%2fb&extra=%23&extra=a+b"
      if let url = URL(string: raw), let roundTrip = URL(string: url.absoluteString), let https {
        results["absoluteString round-trip"] = roundTrip.absoluteString == raw && https.matches(roundTrip)
      } else {
        results["absoluteString round-trip"] = false
      }
      return results
    }

    AsyncFunction("writeCheckResult") { (json: String) in
      guard ProcessInfo.processInfo.arguments.contains("--nibloft-auth-check") else { return }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-auth-check.json")
      try Data(json.utf8).write(to: url, options: .atomic)
    }
    #endif
  }
}
