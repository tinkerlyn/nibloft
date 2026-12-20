import UIKit

// Stand-ins for the parts of ExpoModulesCore the study-ink views use, so test/ink/native.test.ts can type-check the
// module's Swift against the iOS SDK without an app build. StudyInkModule.swift (the module definition) is left out.

class AppContext {}

class ExpoView: UIView {
  required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
}

final class EventDispatcher {
  init() {}
  func callAsFunction(_ payload: [String: Any] = [:]) {}
}

enum StudyInkModule {
  static func detachedCommit(channel: String, json: String) {}
}

final class StudyInkResources {
  static func url(_ name: String, extension ext: String) -> URL? { nil }
}
