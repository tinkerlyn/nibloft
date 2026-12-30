import ExpoModulesCore
import QuickLook
import UIKit

final class DatabaseDatePickerView: ExpoView {
  let onPicked = EventDispatcher()

  var value = "" { didSet { update() } }
  var language = "en" { didSet { update() } }
  var timeOnly = false { didSet { update() } }
  var mondayFirst = false { didSet { update() } }
  var fieldLabel = "" { didSet { picker.accessibilityLabel = fieldLabel } }

  private let picker = UIDatePicker()
  private let utc = TimeZone(secondsFromGMT: 0)!
  private let formatter = DateFormatter()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = utc
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.isLenient = false
    picker.addTarget(self, action: #selector(picked), for: .valueChanged)
    addSubview(picker)
    picker.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      picker.topAnchor.constraint(equalTo: topAnchor),
      picker.centerXAnchor.constraint(equalTo: centerXAnchor),
      picker.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor),
      picker.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor)
    ])
    update()
  }

  private func update() {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = utc
    calendar.firstWeekday = mondayFirst ? 2 : 1
    let prefers12Hours = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current)?.contains("a") == true
    let hourCycle = prefers12Hours ? "h12" : "h23"
    let locale = Locale(identifier: timeOnly ? "\(language)-u-hc-\(hourCycle)" : language)
    picker.locale = locale
    picker.calendar = calendar
    picker.timeZone = utc
    picker.datePickerMode = timeOnly ? .time : .date
    picker.preferredDatePickerStyle = timeOnly ? .compact : .inline
    formatter.dateFormat = timeOnly ? "yyyy-MM-dd HH:mm" : "yyyy-MM-dd"
    // Treat picker values as calendar components. Even a wall time inside a DST gap must round-trip.
    let input = timeOnly ? "2000-01-01 " + value : value
    if let date = formatter.date(from: input), picker.date != date { picker.setDate(date, animated: false) }
  }

  @objc private func picked() {
    let output = formatter.string(from: picker.date)
    onPicked(["value": timeOnly ? String(output.suffix(5)) : output])
  }
}

@MainActor
final class DatabaseFilePreview: QLPreviewController, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  private static let previews = NSHashTable<DatabaseFilePreview>.weakObjects()
  private static let previewRoot: URL = {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("NibloftDatabasePreviews", isDirectory: true)
    try? FileManager.default.removeItem(at: path)
    return path
  }()
  private let account: String
  private let directory: URL
  private let item: NSURL

  static func clearStale() { _ = previewRoot }

  static func dismiss(for account: String) {
    for preview in previews.allObjects where preview.account == account {
      preview.dismiss(animated: false)
      preview.removeCopy()
    }
  }

  init(path: String, filename: String, account: String) throws {
    let original = URL(fileURLWithPath: path).standardizedFileURL
    let root = try ReplicaFiles.root() + "/"
    guard original.path.hasPrefix(root), try ReplicaFiles.exists(original.path) else {
      throw CocoaError(.fileReadNoSuchFile)
    }

    let name = (filename as NSString).lastPathComponent
    guard !name.isEmpty, name != ".", name != "..", name != "/" else {
      throw CocoaError(.fileReadInvalidFileName)
    }
    self.account = account
    directory = Self.previewRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let copy = directory.appendingPathComponent(name)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    do {
      // Quick Look needs the name with its extension, and shows a symbolic link as just that. On APFS this copy takes no space
      // of its own; it goes when the viewer closes, when access to the account ends, or at the next start.
      try FileManager.default.copyItem(at: original, to: copy)
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
    item = copy as NSURL
    super.init(nibName: nil, bundle: nil)
    dataSource = self
    delegate = self
    Self.previews.add(self)
  }

  required init?(coder: NSCoder) { nil }

  deinit {
    try? FileManager.default.removeItem(at: directory)
  }

  private func removeCopy() {
    try? FileManager.default.removeItem(at: directory)
    Self.previews.remove(self)
  }

  nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
    MainActor.assumeIsolated { removeCopy() }
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { item }
}
