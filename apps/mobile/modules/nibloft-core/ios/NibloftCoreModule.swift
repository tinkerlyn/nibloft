import ExpoModulesCore
import GameController
import UIKit
import UIKit.UIGestureRecognizerSubclass
import UniformTypeIdentifiers

private let replicaFileQueue = DispatchQueue(label: "dev.nibloft.replica.files", qos: .utility, attributes: .concurrent)

public final class NibloftCoreModule: Module {
  private let timerChime = TimerChime()
  private var timerClockObservers: [NSObjectProtocol] = []
  private var timerActivityObservers: [NSObjectProtocol] = []
  private var timerTouchObservers: [TimerTouchObserver] = []
  private weak var timerKeyboard: GCKeyboardInput?
  private let replicaLeases = ReplicaLeases()
  private var cellSaves: Set<UIBackgroundTaskIdentifier> = []

  public override func willDestroy() {
    replicaLeases.invalidate()
    timerClockObservers.forEach { NotificationCenter.default.removeObserver($0) }
    stopTimerActivity()
  }

  public func definition() -> ModuleDefinition {
    Name("NibloftCore")

    OnCreate { DispatchQueue.main.async { DatabaseFilePreview.clearStale() } }

    Events("timerClockChanged", "timerActivity")
    OnStartObserving("timerClockChanged") {
      self.timerClockObservers = [UIApplication.significantTimeChangeNotification, .NSSystemClockDidChange].map { name in
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          self?.sendEvent("timerClockChanged", [:])
        }
      }
    }
    OnStopObserving("timerClockChanged") {
      self.timerClockObservers.forEach { NotificationCenter.default.removeObserver($0) }
      self.timerClockObservers.removeAll()
    }
    OnStartObserving("timerActivity") {
      DispatchQueue.main.async { self.observeTimerActivity() }
    }
    OnStopObserving("timerActivity") {
      self.stopTimerActivity()
    }
    Function("playTimerChime") { self.timerChime.play() }
    View(TimerControlsView.self) {
      Events("onMode")
      Prop("modes") { (view: TimerControlsView, titles: [String]) in view.setModes(titles) }
      Prop("index") { (view: TimerControlsView, index: Int) in view.select(index) }
      Prop("editable") { (view: TimerControlsView, editable: Bool) in view.setEditable(editable) }
      Prop("menuTitle") { (view: TimerControlsView, title: String) in view.setMenuTitle(title) }
      Prop("modeLabel") { (view: TimerControlsView, label: String) in view.setModeLabel(label) }
    }


    View(TimerSymbolView.self) {
      Prop("symbol") { (view: TimerSymbolView, symbol: String) in view.setSymbol(symbol) }
      Prop("color") { (view: TimerSymbolView, color: UIColor) in view.setColor(color) }
    }
    View(TimerSheetBar.self) {
      Events("onDone")
      Prop("title") { (view: TimerSheetBar, title: String) in view.setTitle(title) }
      Prop("done") { (view: TimerSheetBar, done: String) in view.setDone(done) }
    }

    Function("ping") { "pong" }

    Function("readCellDraft") { [replicaLeases] (directory: String, key: String) -> String? in
      try replicaLeases.perform {
        let path = ReplicaFiles.cellDraftPath(directory, key)
        return try ReplicaFiles.exists(path) ? ReplicaFiles.readText(path) : nil
      }
    }
    Function("writeCellDraft") { [replicaLeases] (directory: String, key: String, value: String?) in
      try replicaLeases.perform { try ReplicaFiles.writeCellDraft(ReplicaFiles.cellDraftPath(directory, key), value) }
    }
    Function("cellDraftFingerprint") { (value: String) in ReplicaFiles.draftFingerprint(value) }
    AsyncFunction("beginCellSave") { () -> Int in
      MainActor.assumeIsolated {
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: "Save database cell") { [weak self] in
          MainActor.assumeIsolated { self?.endCellSave(task) }
        }
        if task != .invalid { self.cellSaves.insert(task) }
        return task.rawValue
      }
    }.runOnQueue(.main)
    AsyncFunction("endCellSave") { (task: Int) in
      MainActor.assumeIsolated { self.endCellSave(UIBackgroundTaskIdentifier(rawValue: task)) }
    }.runOnQueue(.main)

    View(DatabaseDatePickerView.self) {
      Events("onPicked")
      Prop("value") { (view: DatabaseDatePickerView, value: String) in view.value = value }
      Prop("language") { (view: DatabaseDatePickerView, value: String) in view.language = value }
      Prop("timeOnly") { (view: DatabaseDatePickerView, value: Bool) in view.timeOnly = value }
      Prop("mondayFirst") { (view: DatabaseDatePickerView, value: Bool) in view.mondayFirst = value }
      Prop("fieldLabel") { (view: DatabaseDatePickerView, value: String) in view.fieldLabel = value }
    }

    AsyncFunction("previewDatabaseFile") { (path: String, filename: String, account: String) in
      try MainActor.assumeIsolated {
        guard let presenter = self.appContext?.utilities?.currentViewController() else {
          throw CocoaError(.fileReadUnknown)
        }
        presenter.present(try DatabaseFilePreview(path: path, filename: filename, account: account), animated: true)
      }
    }.runOnQueue(.main)

    AsyncFunction("dismissDatabaseFile") { (account: String) in
      MainActor.assumeIsolated { DatabaseFilePreview.dismiss(for: account) }
    }.runOnQueue(.main)

    Function("smokeRequested") {
      #if targetEnvironment(simulator)
      ProcessInfo.processInfo.arguments.contains("--nibloft-smoke")
      #else
      false
      #endif
    }

    AsyncFunction("replicaRoot") { [replicaLeases] in try replicaLeases.perform { try ReplicaFiles.root() } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaMkdir") { [replicaLeases] (path: String, excluded: Bool) in
      try replicaLeases.perform { try ReplicaFiles.mkdir(path, excluded) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaExists") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.exists(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaList") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.list(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaRemove") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.remove(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaReplace") { [replicaLeases] (from: String, to: String) in
      try replicaLeases.perform { try ReplicaFiles.replace(from, to) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaMove") { [replicaLeases] (from: String, to: String) in try replicaLeases.perform { try ReplicaFiles.move(from, to) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaProtect") { [replicaLeases] (path: String, excluded: Bool) in
      try replicaLeases.perform { try ReplicaFiles.protect(path, excluded) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaCreate") { [replicaLeases] (path: String, excluded: Bool) in
      try replicaLeases.perform { try ReplicaFiles.create(path, excluded) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaFingerprint") { [replicaLeases] (path: String) in
      try replicaLeases.perform { try ReplicaFiles.fingerprint(path) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaSize") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.size(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaAppend") { [replicaLeases] (path: String, data: Data) in try replicaLeases.perform { try ReplicaFiles.append(path, data) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaDigest") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.digest(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaSync") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.sync(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaCopy") { [replicaLeases] (source: String, destination: String, excluded: Bool) in
      try replicaLeases.perform { try ReplicaFiles.copy(source, destination, excluded) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaReadText") { [replicaLeases] (path: String) in try replicaLeases.perform { try ReplicaFiles.readText(path) } }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaWriteText") { [replicaLeases] (path: String, value: String, excluded: Bool) in
      try replicaLeases.perform { try ReplicaFiles.writeText(path, value, excluded) }
    }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaLease") { [replicaLeases] (path: String) in try replicaLeases.acquire(path) }.runOnQueue(replicaFileQueue)
    AsyncFunction("replicaRelease") { [replicaLeases] (path: String) in replicaLeases.release(path) }.runOnQueue(replicaFileQueue)

    Function("checkReplicaLeaseReload") { () -> Bool in
      #if targetEnvironment(simulator)
      let path = "test/" + UUID().uuidString
      let previous = ReplicaLeases()
      let next = ReplicaLeases()
      do {
        try previous.acquire(path)
        guard (try? next.acquire(path)) == nil else { return false }
        let heldUntilFileOperationFinishes = try previous.perform {
          previous.invalidate()
          return (try? next.acquire(path)) == nil
        }
        guard heldUntilFileOperationFinishes else { return false }
        try next.acquire(path)
        previous.release(path)
        let third = ReplicaLeases()
        guard (try? third.acquire(path)) == nil else { return false }
        next.invalidate()
        try third.acquire(path)
        return true
      } catch {
        return false
      }
      #else
      return false
      #endif
    }
    AsyncFunction("replicaVersion") { (path: String) in try ReplicaFiles.checked { try ReplicaFiles.version(path) } }

    Function("replicaCrashMode") { () -> String? in
      #if targetEnvironment(simulator)
      let args = ProcessInfo.processInfo.arguments
      if args.contains("--nibloft-storage-crash") { return "crash" }
      if args.contains("--nibloft-storage-recover") { return "recover" }
      #endif
      return nil
    }

    AsyncFunction("checkFileProtection") { () -> [String: Any] in
      let manager = FileManager.default
      let directory = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      let url = directory.appendingPathComponent(UUID().uuidString)
      defer { try? manager.removeItem(at: url) }

      let expected = FileProtectionType.completeUntilFirstUserAuthentication
      let data = Data("Nibloft smoke".utf8)
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      let attributes = try manager.attributesOfItem(atPath: url.path)
      let resource = try url.resourceValues(forKeys: [.fileProtectionKey]).fileProtection
      let reported = (attributes[.protectionKey] as? FileProtectionType)?.rawValue
        ?? attributes[.protectionKey] as? String
        ?? (resource == .completeUntilFirstUserAuthentication ? expected.rawValue : resource?.rawValue)

      return [
        "requestedClass": expected.rawValue,
        "reportedClass": reported as Any? ?? NSNull(),
        "contentsMatch": try Data(contentsOf: url) == data
      ]
    }

    AsyncFunction("copyAccountSecret") { (value: String) in
      UIPasteboard.general.setItems(
        [[UTType.utf8PlainText.identifier: value]],
        options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)]
      )
    }.runOnQueue(.main)

    AsyncFunction("resizeSmokeWindow") { (expanded: Bool) in
      #if targetEnvironment(simulator)
      guard ProcessInfo.processInfo.arguments.contains("--nibloft-smoke"),
        let scene = UIApplication.shared.connectedScenes
          .compactMap({ $0 as? UIWindowScene })
          .first(where: { $0.keyWindow != nil }),
        let window = scene.keyWindow
      else {
        throw NSError(domain: "NibloftSmoke", code: 1, userInfo: [
          NSLocalizedDescriptionKey: "The simulator scene did not expose a key window."
        ])
      }
      // Exercise both sides of the layout breakpoint, including on iPad mini in portrait.
      var frame = window.frame
      frame.size.width = expanded ? max(scene.screen.bounds.width, 840) : 580
      window.frame = frame
      window.layoutIfNeeded()
      #endif
    }.runOnQueue(.main)

    AsyncFunction("writeSmokeResult") { (json: String) in
      #if targetEnvironment(simulator)
      guard ProcessInfo.processInfo.arguments.contains("--nibloft-smoke") else { return }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-smoke.json")
      try Data(json.utf8).write(to: url, options: .atomic)
      #endif
    }
  }

  @MainActor private func observeTimerActivity() {
    let center = NotificationCenter.default
    timerActivityObservers = [UITextField.textDidChangeNotification, UITextView.textDidChangeNotification].map { name in
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.sendEvent("timerActivity", [:])
      }
    }
    timerActivityObservers.append(center.addObserver(forName: .GCKeyboardDidConnect, object: nil, queue: .main) { [weak self] _ in
      self?.observeTimerKeyboard()
    })
    timerActivityObservers.append(center.addObserver(forName: UIWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] note in
      MainActor.assumeIsolated {
        if let window = note.object as? UIWindow { self?.observeTimerTouches(in: window) }
      }
    })
    for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
      if let window = scene.keyWindow { observeTimerTouches(in: window) }
    }
    observeTimerKeyboard()
  }

  @MainActor private func observeTimerTouches(in window: UIWindow) {
    timerTouchObservers.removeAll { $0.view == nil }
    guard !timerTouchObservers.contains(where: { $0.view === window }) else { return }
    let observer = TimerTouchObserver { [weak self] in self?.sendEvent("timerActivity", [:]) }
    timerTouchObservers.append(observer)
    window.addGestureRecognizer(observer)
  }

  private func observeTimerKeyboard() {
    timerKeyboard?.keyChangedHandler = nil
    timerKeyboard = GCKeyboard.coalesced?.keyboardInput
    timerKeyboard?.keyChangedHandler = { [weak self] _, _, _, pressed in
      if pressed { self?.sendEvent("timerActivity", [:]) }
    }
  }

  private func stopTimerActivity() {
    DispatchQueue.main.async {
      self.timerActivityObservers.forEach { NotificationCenter.default.removeObserver($0) }
      self.timerActivityObservers.removeAll()
      self.timerTouchObservers.forEach { $0.view?.removeGestureRecognizer($0) }
      self.timerTouchObservers.removeAll()
      self.timerKeyboard?.keyChangedHandler = nil
      self.timerKeyboard = nil
    }
  }

  @MainActor private func endCellSave(_ task: UIBackgroundTaskIdentifier) {
    if cellSaves.remove(task) != nil { UIApplication.shared.endBackgroundTask(task) }
  }
}


// A window-level observer also sees touches in presented sheets. It never recognizes a gesture.
private final class TimerTouchObserver: UIGestureRecognizer {
  private let activity: () -> Void
  private var lastMove = 0.0

  init(activity: @escaping () -> Void) {
    self.activity = activity
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { activity() }
  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    if event.timestamp - lastMove >= 0.25 {
      lastMove = event.timestamp
      activity()
    }
  }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
}
