import ExpoModulesCore
import UIKit

public final class NibloftCoreModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftCore")

    Function("ping") { "pong" }

    Function("smokeRequested") {
      #if targetEnvironment(simulator)
      ProcessInfo.processInfo.arguments.contains("--nibloft-smoke")
      #else
      false
      #endif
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
      // Resize the native app window without depending on the simulator's multitasking mode.
      var frame = window.frame
      frame.size.width = expanded ? scene.screen.bounds.width : 580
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
}
