import ExpoModulesCore
import UIKit

public final class DocumentInputModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftDocumentInput")
    View(DocumentInputView.self) {
      Events("onInputEvent")
      Prop("snapshot") { (view: DocumentInputView, json: String) in view.install(json) }
      Prop("appearance") { (view: DocumentInputView, json: String) in view.setAppearance(json) }
      AsyncFunction("deliver") { (view: DocumentInputView, json: String) in view.deliver(json) }
      AsyncFunction("command") { (view: DocumentInputView, command: String) in view.command(command) }
      #if DEBUG
      AsyncFunction("checkStep") { (view: DocumentInputView, step: String) in try view.checkStep(step) }
      #endif
    }
    Function("checkRequested") {
      #if DEBUG
      return ProcessInfo.processInfo.arguments.contains("--nibloft-document-input-check")
      #else
      return false
      #endif
    }
    AsyncFunction("writeCheckResult") { (json: String) in
      #if DEBUG
      let file = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-document-input.json")
      try json.write(to: file, atomically: true, encoding: .utf8)
      #endif
    }
  }
}
