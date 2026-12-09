import ExpoModulesCore
import Foundation

public final class NibloftAboutModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftAbout")

    Function("buildNumber") {
      Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
    }

    AsyncFunction("readBundleResource") { (name: String) in
      let extensions = ["LICENSE": "txt", "NOTICE": "txt", "THIRD-PARTY-NOTICES": "txt", "notices": "json"]
      guard let fileExtension = extensions[name],
        let url = Bundle.main.url(forResource: name, withExtension: fileExtension, subdirectory: "NibloftLegal")
      else {
        throw NSError(domain: "NibloftAbout", code: 1, userInfo: [
          NSLocalizedDescriptionKey: "Missing bundled legal resource: \(name)"
        ])
      }
      return try String(contentsOf: url, encoding: .utf8)
    }

    Function("fixtureRequested") { Self.fixtureRequested }

    AsyncFunction("writeCheckResult") { (json: String) in
      guard Self.fixtureRequested else { return }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-about.json")
      try Data(json.utf8).write(to: url, options: .atomic)
    }
  }

  private static var fixtureRequested: Bool {
    #if targetEnvironment(simulator)
    ProcessInfo.processInfo.arguments.contains("--nibloft-about-check")
    #else
    false
    #endif
  }
}
