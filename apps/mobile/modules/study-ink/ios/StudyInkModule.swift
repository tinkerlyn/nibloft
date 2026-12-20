import ExpoModulesCore
import Foundation
import PDFKit

final class StudyInkResources {
  static func url(_ name: String, extension ext: String) -> URL? {
    let framework = Bundle(for: StudyInkResources.self)
    let candidates = [framework, Bundle.main]
    for container in candidates {
      if let url = container.url(forResource: "StudyInkResources", withExtension: "bundle"),
         let url = Bundle(url: url)?.url(forResource: name, withExtension: ext) { return url }
    }
    return nil
  }
}

public final class StudyInkModule: Module {
  nonisolated(unsafe) private static weak var shared: StudyInkModule?

  /// A commit of a view that is leaving the screen: its own events no longer reach JavaScript (src/ink/channel.ts).
  static func detachedCommit(channel: String, json: String) {
    shared?.sendEvent("onDetachedCommit", ["channel": channel, "json": json])
  }

  public func definition() -> ModuleDefinition {
    Name("StudyInk")
    Events("onDetachedCommit")
    OnCreate { StudyInkModule.shared = self }

    Function("clockMs") { InkCanvas.clockMs() }
    Function("checkRequested") {
      #if targetEnvironment(simulator)
      return ProcessInfo.processInfo.arguments.contains("--nibloft-ink-check")
      #else
      return false
      #endif
    }

    AsyncFunction("runNativeChecks") { () async throws -> String in
      try await StudyInkChecks.run()
    }

    /// The outline of a local PDF, as JSON of `PDFOutlineNode[]` (empty without one), read off the main thread from its
    /// own document.
    AsyncFunction("pdfOutline") { (localFile: String) throws -> String in
      guard let url = URL(string: localFile), url.isFileURL, let document = PDFDocument(url: url) else {
        throw InkFailure("Could not load a local PDF")
      }
      return try PDFOutlineReader.json(PDFOutlineReader.read(document))
    }

    AsyncFunction("writeCheckResult") { (json: String) in
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("nibloft-ink-check.json")
      try Data(json.utf8).write(to: url, options: .atomic)
    }

    AsyncFunction("persistProbe") { (json: String) in
      // A temporary disk-backed stand-in. The production journal belongs to R01/R02.
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("ink-commit-probe.json")
      try Data(json.utf8).write(to: url, options: .atomic)
    }

    View(StudyPDFView.self) {
      ViewName("PDFInk")
      Events("onCommit", "onInkError", "onReady", "onFind", "onPage", "onReaderKey", "onSelection", "onMarkTap")
      Prop("tool") { (view: StudyPDFView, value: String?) in view.setTool(value) }
      Prop("update") { (view: StudyPDFView, value: String?) in view.setUpdate(value) }
      Prop("localFile") { (view: StudyPDFView, value: String?) in view.setPDF(value) }
      Prop("page", 0) { (view: StudyPDFView, value: Int) in view.select(value) }
      Prop("navigating", false) { (view: StudyPDFView, value: Bool) in view.navigating = value }
      Prop("scriptIndex") { (view: StudyPDFView, value: Int?) in view.setScript(value) }
      Prop("palette") { (view: StudyPDFView, value: String?) in view.setPalette(value) }
      Prop("dark", false) { (view: StudyPDFView, value: Bool) in view.dark = value }
      Prop("focused", true) { (view: StudyPDFView, value: Bool) in view.paneFocused = value }
      Prop("channel") { (view: StudyPDFView, value: String?) in view.channel = value }
      Prop("find") { (view: StudyPDFView, value: String?) in view.setFind(value) }
      Prop("findFocus") { (view: StudyPDFView, value: String?) in view.navigation.setFocus(value) }
      Prop("goTo") { (view: StudyPDFView, value: String?) in view.navigation.goTo(value) }
      Prop("marks") { (view: StudyPDFView, value: String?) in view.setMarks(value) }
      Prop("selecting", false) { (view: StudyPDFView, value: Bool) in view.selecting = value }
      Prop("selectionReset") { (view: StudyPDFView, value: Int?) in view.resetSelection(value) }
    }

    View(StudySurfaceView.self) {
      ViewName("SurfaceInk")
      Events("onCommit", "onInkError", "onReady", "onTextEdit", "onTextSelection")
      Prop("tool") { (view: StudySurfaceView, value: String?) in view.setTool(value) }
      Prop("update") { (view: StudySurfaceView, value: String?) in view.setUpdate(value) }
      Prop("board", false) { (view: StudySurfaceView, value: Bool) in view.isBoard = value }
      Prop("navigating", false) { (view: StudySurfaceView, value: Bool) in view.navigating = value }
      Prop("scriptIndex") { (view: StudySurfaceView, value: Int?) in view.setScript(value) }
      Prop("palette") { (view: StudySurfaceView, value: String?) in view.setPalette(value) }
      Prop("dark", false) { (view: StudySurfaceView, value: Bool) in view.dark = value }
      Prop("focused", true) { (view: StudySurfaceView, value: Bool) in view.paneFocused = value }
      Prop("channel") { (view: StudySurfaceView, value: String?) in view.channel = value }
      Prop("sheet") { (view: StudySurfaceView, value: String?) in view.setSheet(value) }
      Prop("texts") { (view: StudySurfaceView, value: String?) in view.setTexts(value) }
      Prop("textMode", false) { (view: StudySurfaceView, value: Bool) in view.textMode = value }
      Prop("textTool") { (view: StudySurfaceView, value: String?) in view.textTool = value ?? "text" }
      Prop("textsEditable", false) { (view: StudySurfaceView, value: Bool) in view.textsEditable = value }
      Prop("textReply") { (view: StudySurfaceView, value: String?) in view.setTextReply(value) }
    }
  }
}
