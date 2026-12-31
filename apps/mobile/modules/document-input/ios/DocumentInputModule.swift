import ExpoModulesCore
import UIKit

public final class DocumentInputModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftDocumentInput")
    View(DocumentInputView.self) {
      Events("onInputEvent")
      Prop("comment") { (view: DocumentInputView, value: Bool) in view.setComment(value) }
      Prop("files") { (view: DocumentInputView, value: Bool) in view.takesFiles = value }
      Prop("snapshot") { (view: DocumentInputView, json: String) in view.install(json) }
      Prop("appearance") { (view: DocumentInputView, json: String) in view.setAppearance(json) }
      Prop("labels") { (view: DocumentInputView, json: String) in view.setLabels(json) }
      Prop("readOnly") { (view: DocumentInputView, value: Bool) in view.setReadOnly(value) }
      Prop("initialScrollOffset") { (view: DocumentInputView, offset: Double) in view.setInitialScrollOffset(offset) }
      AsyncFunction("deliver") { (view: DocumentInputView, json: String) in view.deliver(json) }
      AsyncFunction("command") { (view: DocumentInputView, command: String) in view.command(command) }
      AsyncFunction("insertInline") { (view: DocumentInputView, id: Int, inline: String) in view.insertInline(id, inline) }
      AsyncFunction("setListOpen") { (view: DocumentInputView, open: Bool) in view.listOpen = open && view.mention != nil }
      AsyncFunction("show") { (view: DocumentInputView, refs: [String]) in view.show(refs) }
      AsyncFunction("leave") { (view: DocumentInputView) in view.leave() }
      AsyncFunction("comeBack") { (view: DocumentInputView) in view.comeBack() }
      #if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
      AsyncFunction("checkStep") { (view: DocumentInputView, step: String) in try view.checkStep(step) }
      #endif
    }
    Function("checkRequested") {
      #if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
      return ProcessInfo.processInfo.arguments.contains("--nibloft-document-input-check")
      #else
      return false
      #endif
    }
    AsyncFunction("writeCheckResult") { (json: String) in
      #if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
      let file = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-document-input.json")
      try json.write(to: file, atomically: true, encoding: .utf8)
      #endif
    }
  }
}
