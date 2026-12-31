import ExpoModulesCore
import LinkPresentation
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

/// A file that is shown or shared under its own name. The copy goes when that is over, when access to the account ends, or at
/// the next start.
@MainActor
final class DatabaseFileCopy {
  private static let copies = NSHashTable<DatabaseFileCopy>.weakObjects()
  private static let root: URL = {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("NibloftDatabasePreviews", isDirectory: true)
    try? FileManager.default.removeItem(at: path)
    return path
  }()

  let name: String
  let url: URL
  let opening: FileOpening
  weak var shown: UIViewController?
  private let account: String
  private let directory: URL

  static func clearStale() { _ = root }

  static func dismiss(for account: String) {
    for copy in copies.allObjects where copy.account == account {
      // With what stands on top of it, such as the viewer's own share sheet.
      (copy.shown?.presentingViewController ?? copy.shown)?.dismiss(animated: false)
      copy.remove()
    }
  }

  init(path: String, filename: String, account: String) throws {
    let original = URL(fileURLWithPath: path).standardizedFileURL
    guard original.path.hasPrefix(try ReplicaFiles.root() + "/"), try ReplicaFiles.exists(original.path) else {
      throw CocoaError(.fileReadNoSuchFile)
    }
    let name = (filename as NSString).lastPathComponent
    guard !name.isEmpty, name != ".", name != "..", name != "/" else {
      throw CocoaError(.fileReadInvalidFileName)
    }
    self.name = name
    self.account = account
    opening = try FileOpening.of(name: name, at: original)
    directory = Self.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    url = directory.appendingPathComponent(opening.viewed(name))
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    do {
      // Quick Look needs the name with its extension, and shows a symbolic link as just that. On APFS this copy takes no space
      // of its own.
      try FileManager.default.copyItem(at: original, to: url)
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
    Self.copies.add(self)
  }

  deinit {
    try? FileManager.default.removeItem(at: directory)
  }

  func remove() {
    try? FileManager.default.removeItem(at: directory)
    Self.copies.remove(self)
  }

  func present(over presenter: UIViewController) {
    let controller = opening == .share ? shareSheet(over: presenter.view) : DatabaseFilePreview(self)
    shown = controller
    presenter.present(controller, animated: true)
  }

  private func shareSheet(over view: UIView) -> UIViewController {
    let sheet = UIActivityViewController(activityItems: [SharedFile(self)], applicationActivities: nil)
    sheet.popoverPresentationController?.sourceView = view
    sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
    sheet.popoverPresentationController?.permittedArrowDirections = []
    return sheet
  }
}

/// Says itself what the sheet shows of the file: left to find out, the system would look into it. Keeps the copy for as long as
/// the sheet, or what was chosen there, needs it.
private final class SharedFile: NSObject, UIActivityItemSource {
  private let file: DatabaseFileCopy

  init(_ file: DatabaseFileCopy) { self.file = file }

  func activityViewControllerPlaceholderItem(_ controller: UIActivityViewController) -> Any { file.url }

  func activityViewController(_ controller: UIActivityViewController, itemForActivityType type: UIActivity.ActivityType?) -> Any? { file.url }

  func activityViewControllerLinkMetadata(_ controller: UIActivityViewController) -> LPLinkMetadata? {
    let metadata = LPLinkMetadata()
    metadata.title = file.name
    return metadata
  }
}

@MainActor
final class DatabaseFilePreview: QLPreviewController, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  private let file: DatabaseFileCopy

  init(_ file: DatabaseFileCopy) {
    self.file = file
    super.init(nibName: nil, bundle: nil)
    dataSource = self
    delegate = self
  }

  required init?(coder: NSCoder) { nil }

  nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
    MainActor.assumeIsolated { file.remove() }
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { file.url as NSURL }
}
