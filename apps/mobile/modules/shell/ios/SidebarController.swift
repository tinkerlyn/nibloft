import ImageIO
import UIKit

private struct SidebarOrder {
  let ids: [String]
  let bodyStart: Int
  let footerStart: Int
}

struct SidebarOrderPatch: Decodable {
  let ids: [String]
  let bodyStart: Int
  let footerStart: Int
  let start: Int
  let remove: Int
  let reset: Bool
}

struct SidebarUpdate: Decodable {
  let rows: [SidebarRow]
  let order: SidebarOrderPatch?
}

/// One state's mark: the page header's symbol and the Downloads screen's words for it.
struct SidebarDownloadMark: Decodable, Equatable {
  let symbol: String
  let label: String
  let checked: Bool
}

/// Download states by page ID. A page that is not downloaded is absent.
struct SidebarDownloads: Decodable, Equatable {
  let legend: [String: SidebarDownloadMark]
  let pages: [String: String]

  func mark(_ pageID: String?) -> SidebarDownloadMark? {
    pageID.flatMap { pages[$0] }.flatMap { legend[$0] }
  }
}

struct SidebarTimer: Decodable {
  let time: String
  let spoken: String
  let hint: String?
  let paused: Bool
  let actions: [ShellAction]
}

struct SidebarRow: Decodable {
  let id: String
  let kind: String
  let depth: Int
  let title: String
  let icon: String?
  let symbol: String?
  let pageType: String?
  let expanded: Bool
  let hasChildren: Bool
  let untitled: Bool?
  let moveEarlier: Bool?
  let moveLater: Bool?
  let actions: [ShellAction]
  let parentRow: String?
  let workspaceId: String?
  let note: String?
  let warning: String?
  let drag: Bool?
  let drop: Bool?
  let nest: Bool?

  var pageID: String? {
    guard kind == "page" || kind == "favorite", let separator = id.firstIndex(of: ":") else { return nil }
    return String(id[id.index(after: separator)...])
  }
}

@MainActor
final class SidebarIconCache {
  static let shared = SidebarIconCache()
  private let images = NSCache<NSURL, UIImage>()
  private var pending: [URL: Task<UIImage?, Never>] = [:]
  private let failures = NSCache<NSURL, NSDate>()

  private init() { images.countLimit = 256; failures.countLimit = 128 }

  func image(at url: URL) async -> UIImage? {
    guard SidebarIcon.isLocalImage(url) else { return nil }
    if let image = images.object(forKey: url as NSURL) { return image }
    if let failed = failures.object(forKey: url as NSURL), failed.timeIntervalSinceNow > 0 { return nil }
    if let task = pending[url] { return await task.value }
    let task = Task {
      guard let data = try? Data(contentsOf: url),
            let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil as UIImage? }
      let options = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 160,
      ] as CFDictionary
      return CGImageSourceCreateThumbnailAtIndex(source, 0, options).map { UIImage(cgImage: $0) }
    }
    pending[url] = task
    let image = await task.value
    pending[url] = nil
    if let image { images.setObject(image, forKey: url as NSURL) }
    else { failures.setObject(Date(timeIntervalSinceNow: 60) as NSDate, forKey: url as NSURL) }
    return image
  }
}

private final class SidebarButton: UIButton {
  var changed: () -> Void = {}
  override var isHighlighted: Bool { didSet { if oldValue != isHighlighted { changed() } } }
}

private final class SidebarRowView: UIView, UITextFieldDelegate {
  private let body = UIStackView()
  /// The row's lines: `body`, and at accessibility sizes a second line for the trailing controls.
  private let column = UIStackView()
  /// The second line: download mark, badge, ••• and +, trailing-aligned under a title that keeps the full width.
  private let actions = UIStackView()
  private let actionsSpacer = UIView()
  private var stacked = false
  /// Fills the row again from the sidebar's current state; set by the sidebar each time it fills the row.
  var refill: (() -> Void)?
  private let main = SidebarButton(type: .custom)
  var titleButton: UIButton { main }
  private let title = UILabel()
  private let emoji = UILabel()
  private let detail = UILabel()
  private let mark = UIImageView()
  private let more = UIButton(type: .system)
  private let add = UIButton(type: .system)
  private let editor = UITextField()
  private let fill = UIView()
  private let indent = UIView()
  private let disclosure = UIButton(type: .system)
  private var directCreate: String?
  private let line = UIView()
  private let icon = UIImageView()
  private var row: SidebarRow?
  var rowID: String? { row?.id }
  private var config: ShellConfiguration?
  private var callback: ((String, String?) -> Void)?
  private var selected = false
  private var keyboard = false
  private var hovered = false
  private var dropZone: String?
  private var iconTask: Task<Void, Never>?
  private var dimensions: [NSLayoutConstraint] = []
  private lazy var markWidth = mark.widthAnchor.constraint(equalToConstant: 0)

  override init(frame: CGRect) {
    super.init(frame: frame)
    body.axis = .horizontal
    body.alignment = .center
    column.axis = .vertical
    column.alignment = .fill
    actions.axis = .horizontal
    actions.alignment = .center
    actions.isHidden = true
    actionsSpacer.setContentHuggingPriority(UILayoutPriority(1), for: .horizontal)
    actionsSpacer.setContentCompressionResistancePriority(UILayoutPriority(1), for: .horizontal)
    actions.addArrangedSubview(actionsSpacer)
    [body, actions].forEach { column.addArrangedSubview($0) }
    [fill, column, line].forEach { addSubview($0); $0.translatesAutoresizingMaskIntoConstraints = false }
    body.directionalLayoutMargins = .zero
    [indent, disclosure, icon, emoji, main, editor, mark, detail, more, add].forEach { body.addArrangedSubview($0) }
    main.addSubview(title)
    title.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      indent.heightAnchor.constraint(equalToConstant: 0),
      column.leadingAnchor.constraint(equalTo: layoutMarginsGuide.leadingAnchor),
      column.trailingAnchor.constraint(equalTo: layoutMarginsGuide.trailingAnchor),
      column.topAnchor.constraint(equalTo: topAnchor), column.bottomAnchor.constraint(equalTo: bottomAnchor),
      fill.leadingAnchor.constraint(equalTo: leadingAnchor), fill.trailingAnchor.constraint(equalTo: trailingAnchor),
      fill.topAnchor.constraint(equalTo: topAnchor), fill.bottomAnchor.constraint(equalTo: bottomAnchor),
      title.leadingAnchor.constraint(equalTo: main.leadingAnchor), title.trailingAnchor.constraint(equalTo: main.trailingAnchor),
      title.centerYAnchor.constraint(equalTo: main.centerYAnchor),
      title.topAnchor.constraint(greaterThanOrEqualTo: main.topAnchor),
      title.bottomAnchor.constraint(lessThanOrEqualTo: main.bottomAnchor)
    ])
    // The 44 pt button constraints must win over the symbols' smaller intrinsic widths.
    [emoji, icon, detail, mark].forEach { $0.setContentHuggingPriority(.required, for: .horizontal) }
    mark.setContentCompressionResistancePriority(.required, for: .horizontal)
    mark.contentMode = .center
    mark.isAccessibilityElement = false
    mark.isHidden = true
    // The 44 pt buttons keep their glyphs inside their box at the largest text sizes.
    // Long-pressing shows them in the large content viewer instead.
    for button in [disclosure, more, add] {
      button.maximumContentSizeCategory = .accessibilityMedium
      button.showsLargeContentViewer = true
      button.scalesLargeContentImage = true
    }
    markWidth.priority = UILayoutPriority(900)
    markWidth.isActive = true
    addInteraction(UILargeContentViewerInteraction())
    title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    editor.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    icon.contentMode = .scaleAspectFit
    icon.accessibilityElementsHidden = true
    emoji.accessibilityElementsHidden = true
    emoji.textAlignment = .center
    emoji.adjustsFontSizeToFitWidth = true
    emoji.minimumScaleFactor = 0.6
    emoji.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    title.lineBreakMode = .byTruncatingTail
    title.isUserInteractionEnabled = false
    indent.isUserInteractionEnabled = false
    disclosure.isPointerInteractionEnabled = true
    disclosure.addAction(UIAction { [weak self] _ in self?.callback?("toggle", nil) }, for: .primaryActionTriggered)
    fill.isUserInteractionEnabled = false
    line.isUserInteractionEnabled = false
    line.translatesAutoresizingMaskIntoConstraints = true
    line.isHidden = true
    main.isPointerInteractionEnabled = true
    main.changed = { [weak self] in self?.paint() }
    more.isPointerInteractionEnabled = true
    more.showsMenuAsPrimaryAction = true
    more.setImage(UIImage(systemName: "ellipsis"), for: .normal)
    more.addAction(UIAction { [weak self] _ in self?.callback?("prepare", nil) }, for: .menuActionTriggered)
    add.isPointerInteractionEnabled = true
    add.setImage(UIImage(systemName: "plus"), for: .normal)
    add.addAction(UIAction { [weak self] _ in
      guard let self, let command = self.directCreate else { return }
      self.callback?(command, "document")
    }, for: .primaryActionTriggered)
    editor.borderStyle = .none
    editor.returnKeyType = .done
    editor.delegate = self
    main.addAction(UIAction { [weak self] _ in
      self?.callback?(self?.row?.kind == "section" ? "toggle" : "open", nil)
    }, for: .primaryActionTriggered)
    addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hover)))
    // The sidebar reconfigures its rows when the text size changes, possibly before a row has the new size,
    // and a row out of sight gets it only when it scrolls back in. A row whose own size changes asks the sidebar
    // to fill it again from the current state, so it stacks or unstacks without a relaunch and never shows
    // colours or marks left over from before.
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: SidebarRowView, _) in
      view.refill?()
    }
  }
  required init?(coder: NSCoder) { nil }

  @objc private func hover(_ recognizer: UIHoverGestureRecognizer) {
    hovered = recognizer.state == .began || recognizer.state == .changed
    updateActions()
    paint()
  }

  private func updateActions() {
    guard let row else { return }
    let visible = editor.isHidden && (row.kind == "section" || (row.pageID != nil && (selected || keyboard || hovered)))
    more.isHidden = !visible || more.menu == nil
    add.isHidden = !visible || (add.menu == nil && directCreate == nil)
    actions.isHidden = !stacked || [mark, detail, more, add].allSatisfy(\.isHidden)
  }

  /// At accessibility sizes the title takes the whole row and the trailing controls move to a line beneath it,
  /// as the system's own lists do. At other sizes they stay on the title's line.
  private func arrange(stacked: Bool) {
    guard stacked != self.stacked else { return }
    self.stacked = stacked
    for view in [mark, detail, more, add] { (stacked ? actions : body).addArrangedSubview(view) }
  }

  private func paint() {
    guard let config, let row else { return }
    if dropZone == "inside" { fill.backgroundColor = config.color("dropInside", fallback: .tertiarySystemFill) }
    else if main.isHighlighted { fill.backgroundColor = config.color("pressed", fallback: .systemFill) }
    else if selected { fill.backgroundColor = config.color("selected", fallback: .systemFill) }
    else if hovered { fill.backgroundColor = config.color("hover", fallback: .secondarySystemFill) }
    else if row.kind == "status" { fill.backgroundColor = config.color("statusFill", fallback: .secondarySystemFill) }
    else { fill.backgroundColor = .clear }
    fill.layer.borderWidth = keyboard ? config.metrics["focusLine"] ?? 0 : 0
    fill.layer.borderColor = config.color("tint", fallback: .tintColor).cgColor
  }

  func showDrop(_ zone: String?) {
    dropZone = zone
    guard let config else { return }
    line.isHidden = zone != "before" && zone != "after"
    let thickness = config.metrics["focusLine"] ?? 0
    line.backgroundColor = config.color("dropLine", fallback: .tintColor)
    line.frame = CGRect(x: 0, y: zone == "after" ? bounds.height - thickness : 0, width: bounds.width, height: thickness)
    paint()
  }

  func present(selected: Bool, keyboard: Bool, badge: String?, download: SidebarDownloadMark?) {
    guard let config, let row else { return }
    self.selected = selected
    self.keyboard = keyboard
    let section = row.kind == "section"
    let style: UIFont.TextStyle = section ? .headline : .subheadline
    let size = config.metrics[section ? "sectionFont" : "rowFont"] ?? UIFont.preferredFont(forTextStyle: style).pointSize
    title.font = UIFontMetrics(forTextStyle: style).scaledFont(for: .systemFont(ofSize: size, weight: section ? .semibold : .regular))
    editor.font = title.font
    detail.text = badge == nil ? row.note : "●"
    detail.textColor = badge == nil ? config.color("secondary", fallback: .secondaryLabel) : config.color("tint", fallback: .tintColor)
    detail.isHidden = detail.text?.isEmpty != false || (traitCollection.preferredContentSizeCategory.isAccessibilityCategory && badge == nil)
    main.accessibilityTraits = row.kind == "empty" ? [.staticText] : (row.kind == "section" ? [.button, .header] : [.button])
    if selected { main.accessibilityTraits.insert(.selected) }
    main.accessibilityLabel = ([row.title, row.pageType.flatMap { config.labels[$0] }, badge]).compactMap { $0 }.joined(separator: ", ")
    let state = row.hasChildren ? config.labels[row.expanded ? "expanded" : "collapsed"] : nil
    let values = [state, download?.label].compactMap { $0 }
    main.accessibilityValue = values.isEmpty ? nil : values.joined(separator: ", ")
    if let download {
      // A caption-sized glyph that stops growing at the first accessibility size, with a little room before it.
      let size = UIFontMetrics(forTextStyle: .caption1).scaledValue(for: 12, compatibleWith: cappedTraits)
      mark.image = UIImage(systemName: download.symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size))
      markWidth.constant = size + 8
      mark.tintColor = download.checked ? .systemGreen : config.color("tertiary", fallback: .tertiaryLabel)
    }
    mark.isHidden = download == nil || mark.image == nil
    updateActions()
    paint()
  }

  private func configureLayout(_ row: SidebarRow, config: ShellConfiguration, editing: Bool) {
    let m = config.metrics
    let minimum = m["rowHeight"] ?? 44
    let section = row.kind == "section"
    // A feature's place stands under its space, in line with the pages.
    let place = row.kind == "destination" && row.parentRow != nil
    let page = row.kind == "page" || row.kind == "favorite" || row.kind == "empty" || place
    let inset = section || page ? 0 : m["inset"] ?? 0
    directionalLayoutMargins = NSDirectionalEdgeInsets(top: 0, leading: inset, bottom: 0, trailing: inset)
    body.spacing = m["gap"] ?? 0
    actions.spacing = m["gap"] ?? 0
    for view in [indent, disclosure] { body.setCustomSpacing(0, after: view) }
    (stacked ? actions : body).setCustomSpacing(0, after: more)
    body.setCustomSpacing(page ? 0 : UIStackView.spacingUseDefault, after: main)
    fill.layer.cornerRadius = m[row.kind == "status" ? "pillRadius" : "radius"] ?? 0
    // The page icon stops growing with the other glyphs, so the title keeps the room to wrap in.
    let iconSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: m["iconSize"] ?? 0, compatibleWith: cappedTraits)
    disclosure.isHidden = !(section || page)
    // Keep a blank slot on leaves so sibling glyphs line up. Let touches through to the cell.
    disclosure.isUserInteractionEnabled = row.hasChildren
    disclosure.isAccessibilityElement = row.hasChildren
    disclosure.accessibilityIdentifier = row.id + ":toggle"
    disclosure.accessibilityLabel = config.labels[row.expanded ? "collapse" : "expand"].map { "\($0), \(row.title)" }
    disclosure.largeContentTitle = disclosure.accessibilityLabel
    disclosure.tintColor = section ? .secondaryLabel : .tertiaryLabel
    let chevron = UIImage(systemName: row.expanded ? "chevron.down" : "chevron.right",
                          withConfiguration: cappedSymbol(section ? .subheadline : .caption1, scale: .small))
    disclosure.setImage(row.hasChildren ? chevron : nil, for: .normal)
    more.tintColor = .secondaryLabel
    add.tintColor = .secondaryLabel
    add.setPreferredSymbolConfiguration(cappedSymbol(.footnote), forImageIn: .normal)
    NSLayoutConstraint.deactivate(dimensions)
    dimensions = [
      main.heightAnchor.constraint(greaterThanOrEqualToConstant: minimum),
      main.widthAnchor.constraint(greaterThanOrEqualToConstant: minimum),
      editor.heightAnchor.constraint(greaterThanOrEqualToConstant: minimum),
      icon.widthAnchor.constraint(equalToConstant: iconSize + (m["iconPadding"] ?? 0)),
      icon.heightAnchor.constraint(equalToConstant: iconSize),
    ]
    // Hidden stack views temporarily get zero size. Protect the buttons before the icon or indent.
    dimensions.forEach { $0.priority = UILayoutPriority(900) }
    for button in [disclosure, more, add] {
      let size = [button.widthAnchor.constraint(equalToConstant: minimum), button.heightAnchor.constraint(equalToConstant: minimum)]
      size.forEach { $0.priority = UILayoutPriority(999) }
      dimensions += size
    }
    // Keep the glyph aligned with images when there is room. At large text sizes the title wins.
    let glyphWidth = iconSize + (m["iconPadding"] ?? 0)
    let preferredGlyphWidth = emoji.widthAnchor.constraint(equalToConstant: glyphWidth)
    preferredGlyphWidth.priority = .defaultHigh
    dimensions += [emoji.widthAnchor.constraint(lessThanOrEqualToConstant: glyphWidth), preferredGlyphWidth]
    let step = page ? m["indent"] ?? 0 : 0
    let first = indent.widthAnchor.constraint(greaterThanOrEqualToConstant: step)
    first.priority = UILayoutPriority(800)
    let depth = indent.widthAnchor.constraint(equalToConstant: step * CGFloat(1 + row.depth))
    depth.priority = .defaultHigh
    // Reserve the title and action area together so hovering doesn't flatten the tree.
    let label: UIView = editing ? editor : main
    let readable = body.trailingAnchor.constraint(greaterThanOrEqualTo: label.leadingAnchor, constant: m["minTitleWidth"] ?? 0)
    readable.priority = UILayoutPriority(760)
    dimensions += [first, depth, readable]
    NSLayoutConstraint.activate(dimensions)
  }

  /// The text size the row's glyphs stop growing at, so they stay inside their 44 pt boxes.
  private var cappedTraits: UITraitCollection {
    let category = traitCollection.preferredContentSizeCategory
    return UITraitCollection(preferredContentSizeCategory: category > .accessibilityMedium ? .accessibilityMedium : category)
  }

  /// A text-style symbol size taken from the capped text size. A text-style configuration alone follows
  /// the screen's text size after a relaunch, whatever the button's maximum content size says.
  private func cappedSymbol(_ style: UIFont.TextStyle, scale: UIImage.SymbolScale = .default) -> UIImage.SymbolConfiguration {
    UIImage.SymbolConfiguration(font: .preferredFont(forTextStyle: style, compatibleWith: cappedTraits), scale: scale)
  }

  func configure(
    _ row: SidebarRow, config: ShellConfiguration, editing: Bool, selected: Bool, keyboard: Bool, badge: String?,
    download: SidebarDownloadMark?, callback: @escaping (String, String?) -> Void
  ) {
    if self.row?.id != row.id { hovered = false }
    self.row = row
    self.config = config
    self.callback = callback
    let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    arrange(stacked: large)
    configureLayout(row, config: config, editing: editing)
    title.text = row.title
    // At accessibility sizes the title wraps onto as many lines as it needs instead of being cut.
    title.numberOfLines = large ? 0 : 1
    title.lineBreakMode = large ? .byWordWrapping : .byTruncatingTail
    if large {
      // Lines break between words. Only a word wider than the row, which would leave a line nearly empty,
      // breaks with a hyphen rather than between any two letters.
      let paragraph = NSMutableParagraphStyle()
      paragraph.hyphenationFactor = 0.2
      paragraph.lineBreakMode = .byWordWrapping
      title.attributedText = NSAttributedString(string: row.title, attributes: [.paragraphStyle: paragraph])
    }
    title.textColor = row.kind == "status" ? config.color("statusText", fallback: .secondaryLabel) :
      row.untitled == true || row.kind == "empty" ? config.color("tertiary", fallback: .tertiaryLabel) :
      config.color("label", fallback: .label)
    detail.font = .preferredFont(forTextStyle: .caption1)
    detail.numberOfLines = 1
    main.accessibilityIdentifier = row.id
    let isSection = row.kind == "section"
    let pageMenu = row.pageType != "database"
    let template = pageMenu && (isSection || config.galleryPlacement == true) &&
      (row.workspaceId.map { config.gallerySpaces?.contains($0) == true } ?? false)
    let actions = SidebarActions(row.actions, types: pageMenu ? config.createTypes : config.rowTypes,
                                 isSection: isSection, pageMenu: pageMenu, template: template)
    more.menu = actions.more.isEmpty ? nil : makeMenu(actions.more) { callback($0, nil) }
    more.accessibilityLabel = config.labels["options"].map { "\($0), \(row.title)" }
    more.largeContentTitle = more.accessibilityLabel
    more.accessibilityIdentifier = row.id + ":options"
    add.accessibilityIdentifier = row.id + ":new"
    add.accessibilityLabel = actions.command.map { "\($0.title), \(row.title)" }
    add.largeContentTitle = add.accessibilityLabel
    directCreate = actions.creation == .document ? actions.command?.id : nil
    if case let .menu(types) = actions.creation, let command = actions.command {
      add.menu = UIMenu(children: types.map { type in
        let image = config.labels["symbol:" + type].flatMap { UIImage(systemName: $0) }
        return UIAction(title: config.labels[type] ?? type, image: image) { _ in callback(command.id, type) }
      })
    } else {
      add.menu = nil
    }
    add.showsMenuAsPrimaryAction = add.menu != nil
    var voiceActions = actions.voice
    if row.hasChildren, let label = config.labels[row.expanded ? "collapse" : "expand"] {
      voiceActions.insert(ShellAction(id: "toggle", title: label), at: 0)
    }
    if row.moveEarlier == true, let label = config.labels["moveEarlier"] { voiceActions.append(ShellAction(id: "moveEarlier", title: label)) }
    if row.moveLater == true, let label = config.labels["moveLater"] { voiceActions.append(ShellAction(id: "moveLater", title: label)) }
    main.accessibilityCustomActions = voiceActions.map { command in
      UIAccessibilityCustomAction(name: command.title) { _ in callback(command.id, nil); return true }
    }
    main.isHidden = editing
    editor.isHidden = !editing
    if editing && !editor.isFirstResponder {
      editor.text = row.untitled == true ? "" : row.title
      editor.accessibilityLabel = config.labels["rename"]
      editor.accessibilityIdentifier = row.id + ":rename"
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.editor.isHidden else { return }
        self.editor.becomeFirstResponder()
        self.editor.selectAll(nil)
      }
    } else if !editing && editor.isFirstResponder {
      editor.resignFirstResponder()
    }
    setIcon(row, config: config)
    showDrop(nil)
    present(selected: selected, keyboard: keyboard, badge: badge, download: download)
  }

  private func setIcon(_ row: SidebarRow, config: ShellConfiguration) {
    iconTask?.cancel()
    iconTask = nil
    icon.isHidden = true
    emoji.isHidden = true
    emoji.text = nil
    icon.image = nil
    let symbol = row.symbol ?? row.pageType.flatMap { config.labels["symbol:" + $0] ?? config.labels["symbol:unknown"] }
    if let symbol {
      icon.image = UIImage(systemName: symbol, withConfiguration: cappedSymbol(.body))
      icon.tintColor = config.color(row.pageType == nil ? "secondary" : "tertiary", fallback: .tertiaryLabel)
      icon.isHidden = icon.image == nil
    }
    switch SidebarIcon(row.icon) {
    case .inline(let url):
      iconTask = Task { [weak self] in
        guard let image = await SidebarIconCache.shared.image(at: url), !Task.isCancelled, let self else { return }
        self.icon.image = image
        self.icon.isHidden = false
      }
    case .glyph(let glyph):
      emoji.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: config.metrics["iconSize"] ?? 0), compatibleWith: cappedTraits)
      emoji.text = glyph
      emoji.isHidden = false
      icon.isHidden = true
    case nil:
      break
    }
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    callback?("renameCommit", textField.text ?? "")
    return true
  }
}

private final class SidebarCell: UICollectionViewListCell {
  let rowView = SidebarRowView()

  // Keep the title button for accessibility and keyboard activation. Route pointer and
  // finger presses through the cell so UIKit coordinates selection, context menu and drag.
  // Disclosure, options, creation and inline editing keep their own hit targets.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    return hit === rowView.titleButton ? rowView : hit
  }

  override var isHighlighted: Bool {
    didSet { rowView.titleButton.isHighlighted = isHighlighted }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundConfiguration = .clear()
    contentView.addSubview(rowView)
    rowView.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      rowView.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
      rowView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
      rowView.topAnchor.constraint(equalTo: contentView.topAnchor),
      rowView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor)
    ])
  }
  required init?(coder: NSCoder) { nil }
}

final class SidebarController: UIViewController, UIDragInteractionDelegate, UICollectionViewDelegate, UICollectionViewDragDelegate, UICollectionViewDropDelegate {
  private lazy var collection = UICollectionView(frame: .zero, collectionViewLayout: makeLayout())
  private let brand = SidebarBrandHeader()
  private let headerScroll = UIScrollView()
  private let header = UIStackView()
  private let notices = UIStackView()
  private let toolbar = SidebarToolbar()
  private let rule = UIView()
  private let footer = SidebarFooter()
  private let stack = UIStackView()
  /// What the docked keyboard covers of the list: from the keyboard's top to the list's bottom, without height if none.
  private let covered = UIView()
  private var dataSource: UICollectionViewDiffableDataSource<String, String>!
  private var rows: [String: SidebarRow] = [:]
  private var order = SidebarOrder(ids: [], bodyStart: 0, footerStart: 0)
  private var selection = ""
  private var badges: [String: String] = [:]
  private var downloads = SidebarDownloads(legend: [:], pages: [:])
  private var editingRow: String?
  private var keyboardRow: String?
  private var dragActive = false
  private var deferred: [SidebarUpdate] = []
  private var currentDrop: (id: String, zone: String)?
  var send: ([String: Any]) -> Void = { _ in }
  var config: ShellConfiguration? {
    didSet {
      guard let config, isViewLoaded else { return }
      if oldValue?.metrics["sectionGap"] != config.metrics["sectionGap"] ||
        oldValue?.metrics["sectionLeadingReduction"] != config.metrics["sectionLeadingReduction"] {
        collection.collectionViewLayout.invalidateLayout()
      }
      if oldValue?.sidebarBrand != config.sidebarBrand { brand.configure(config.sidebarBrand) }
      if oldValue?.fullWidthShortcuts != config.fullWidthShortcuts { updateHeader(changed: []) }
      if oldValue?.createTypes != config.createTypes || oldValue?.rowTypes != config.rowTypes ||
        oldValue?.loadSidebarIcons != config.loadSidebarIcons || oldValue?.gallerySpaces != config.gallerySpaces || oldValue?.galleryPlacement != config.galleryPlacement || oldValue?.scheme != config.scheme || oldValue?.labels != config.labels || oldValue?.metrics != config.metrics || oldValue?.colors != config.colors {
        reconfigureVisible()
        view.setNeedsLayout()
      }
    }
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    navigationController?.setNavigationBarHidden(true, animated: animated)
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    [stack, header, notices].forEach { $0.axis = .vertical }
    brand.openHome = { [weak self] in self?.send(["action": "home"]) }
    toolbar.send = { [weak self] action, id in self?.handle(action, id: id) }
    headerScroll.contentInsetAdjustmentBehavior = .never
    headerScroll.scrollsToTop = false
    headerScroll.addSubview(header)
    header.translatesAutoresizingMaskIntoConstraints = false
    header.addArrangedSubview(notices)
    rule.backgroundColor = .separator
    footer.open = { [weak self] id in
      self?.handle(id == "trash" ? "open" : id, id: id == "trash" ? "trash" : "profile")
    }
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    covered.isUserInteractionEnabled = false
    covered.translatesAutoresizingMaskIntoConstraints = false
    view.keyboardLayoutGuide.usesBottomSafeArea = false
    view.addSubview(covered)
    brand.configure(config?.sidebarBrand)
    [brand, headerScroll, rule, collection, footer].forEach { stack.addArrangedSubview($0) }
    // Fit the natural grid height until a short window requires separate shortcut scrolling.
    let fit = headerScroll.heightAnchor.constraint(equalTo: header.heightAnchor)
    fit.priority = UILayoutPriority(249)
    let hairline = rule.heightAnchor.constraint(equalToConstant: 1 / max(1, traitCollection.displayScale))
    hairline.priority = .defaultHigh
    let keyboardTop = covered.topAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
    keyboardTop.priority = .defaultHigh
    NSLayoutConstraint.activate([
      header.leadingAnchor.constraint(equalTo: headerScroll.contentLayoutGuide.leadingAnchor),
      header.trailingAnchor.constraint(equalTo: headerScroll.contentLayoutGuide.trailingAnchor),
      header.topAnchor.constraint(equalTo: headerScroll.contentLayoutGuide.topAnchor),
      header.bottomAnchor.constraint(equalTo: headerScroll.contentLayoutGuide.bottomAnchor),
      header.widthAnchor.constraint(equalTo: headerScroll.frameLayoutGuide.widthAnchor),
      headerScroll.heightAnchor.constraint(lessThanOrEqualTo: stack.heightAnchor, multiplier: 0.45),
      fit, hairline,
      stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      stack.topAnchor.constraint(equalTo: view.layoutGuide(for: .safeArea(cornerAdaptation: .vertical)).topAnchor),
      stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
      covered.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      covered.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      covered.bottomAnchor.constraint(equalTo: collection.bottomAnchor),
      covered.heightAnchor.constraint(greaterThanOrEqualToConstant: 0),
      keyboardTop
    ])
    let registration = UICollectionView.CellRegistration<SidebarCell, String> { [weak self] cell, _, id in self?.configure(cell, id: id) }
    dataSource = UICollectionViewDiffableDataSource<String, String>(collectionView: collection) { collection, index, id in
      collection.dequeueConfiguredReusableCell(using: registration, for: index, item: id)
    }
    collection.delegate = self
    collection.dragInteractionEnabled = true
    collection.dragDelegate = self
    collection.dropDelegate = self
    collection.backgroundColor = .clear
    collection.contentInsetAdjustmentBehavior = .never
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: SidebarController, _) in
      controller.reconfigureVisible()
      controller.updateFooter()
      controller.view.setNeedsLayout()
    }
    showRows()
  }

  /// The list scrolls clear of the keyboard, whatever has it: the page beside the sidebar, or a row being renamed.
  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let inset = covered.frame.height
    guard inset != collection.contentInset.bottom else { return }
    collection.contentInset.bottom = inset
    collection.verticalScrollIndicatorInsets.bottom = inset
  }

  private func makeLayout() -> UICollectionViewLayout {
    var list = UICollectionLayoutListConfiguration(appearance: .sidebar)
    list.backgroundColor = .clear
    list.showsSeparators = false
    return UICollectionViewCompositionalLayout { [weak self] index, environment in
      let section = NSCollectionLayoutSection.list(using: list, layoutEnvironment: environment)
      let reduction = self?.config?.metrics["sectionLeadingReduction"] ?? 0
      section.contentInsets.leading = max(0, section.contentInsets.leading - reduction)
      if index > 0 { section.contentInsets.top += self?.config?.metrics["sectionGap"] ?? 0 }
      return section
    }
  }

  private func updateHeader(changed: Set<String>) {
    let shortcuts = order.ids.prefix(order.bodyStart).compactMap { rows[$0] }
    let messages = shortcuts.filter { $0.kind == "status" }
    if notices.arrangedSubviews.compactMap(\.accessibilityIdentifier) != messages.map(\.id) {
      notices.arrangedSubviews.forEach { $0.removeFromSuperview() }
      for row in messages {
        let item = SidebarRowView()
        item.accessibilityIdentifier = row.id
        populate(item, row: row)
        notices.addArrangedSubview(item)
      }
    } else {
      for case let item as SidebarRowView in notices.arrangedSubviews {
        if let id = item.accessibilityIdentifier, changed.contains(id), let row = rows[id] { populate(item, row: row) }
      }
    }
    notices.isHidden = messages.isEmpty
    let tiles = shortcuts.filter { $0.kind == "destination" || $0.kind == "tool" || $0.kind == "plugin" }
    toolbar.configure(tiles.map { SidebarShortcut(id: $0.id, kind: $0.kind, title: $0.title, symbol: $0.symbol, icon: $0.icon, hint: $0.note) },
                      fullWidth: config?.fullWidthShortcuts == true)
    for row in tiles where row.kind == "destination" {
      if let button = toolbar.tile(row.id) { configureDestination(button, row: row) }
    }
    for case let item as SidebarRowView in notices.arrangedSubviews {
      if let id = item.accessibilityIdentifier, let row = rows[id] { configureDestination(item.titleButton, row: row) }
    }
    if tiles.isEmpty { toolbar.removeFromSuperview() }
    else if toolbar.superview == nil { header.addArrangedSubview(toolbar) }
    toolbar.highlight(selection: selection, keyboard: keyboardRow)
    headerScroll.isHidden = shortcuts.isEmpty
    rule.isHidden = tiles.isEmpty
  }

  func updateTimer(_ value: SidebarTimer?) { toolbar.updateTimer(value) }
  func updateReminders(_ count: Int) { toolbar.updateReminders(count) }

  private func updateFooter() {
    guard let profile = rows["profile"] else { return }
    footer.configure(profile, trashRow: rows["trash"])
    if let trash = rows["trash"] { configureDestination(footer.trash, row: trash) }
    footer.highlight(selection: selection, keyboard: keyboardRow)
  }

  func apply(_ update: SidebarUpdate) {
    if dragActive { deferred.append(update); return }
    for row in update.rows { rows[row.id] = row }
    if let patch = update.order {
      var ids = patch.reset ? [] : order.ids
      ids.replaceSubrange(patch.start..<(patch.start + patch.remove), with: patch.ids)
      order = SidebarOrder(ids: ids, bodyStart: patch.bodyStart, footerStart: patch.footerStart)
      let current = Set(order.ids)
      rows = rows.filter { current.contains($0.key) }
      if let editingRow, rows[editingRow] == nil { self.editingRow = nil }
      if let keyboardRow, rows[keyboardRow] == nil { self.keyboardRow = nil }
      if isViewLoaded { showRows(changed: update.rows.map(\.id)); view.setNeedsLayout() }
    } else if isViewLoaded {
      reconfigure(update.rows.map(\.id))
      if update.rows.contains(where: { $0.id == "profile" || $0.id == "trash" }) { updateFooter() }
      if !Set(update.rows.map(\.id)).isDisjoint(with: order.ids.prefix(order.bodyStart)) {
        updateHeader(changed: Set(update.rows.map(\.id)))
      }
    }
  }

  private func showRows(changed: [String] = []) {
    let ids = Array(order.ids[order.bodyStart..<order.footerStart])
    let before = dataSource.snapshot()
    // Give each group its own inset so the disclosure stays centred on the header.
    var next = NSDiffableDataSourceSnapshot<String, String>()
    var start = ids.startIndex
    while start < ids.endIndex {
      let end = ids[(start + 1)...].firstIndex { rows[$0]?.kind == "section" } ?? ids.endIndex
      next.appendSections([ids[start]])
      next.appendItems(Array(ids[start..<end]))
      start = end
    }
    let existing = Set(before.itemIdentifiers)
    let retained = Set(ids).intersection(existing)
    next.reconfigureItems(changed.filter(retained.contains))
    if before.itemIdentifiers != ids || before.sectionIdentifiers.isEmpty {
      dataSource.apply(next, animatingDifferences: !before.itemIdentifiers.isEmpty && view.window != nil)
    } else {
      reconfigure(changed)
    }
    updateHeader(changed: Set(changed))
    updateFooter()
  }

  private func reconfigure(_ ids: [String]) {
    guard !ids.isEmpty else { return }
    // Reconfigure only materialised cells when their identity and position are unchanged.
    let changes = Set(ids)
    for case let cell as SidebarCell in collection.visibleCells {
      if let id = cell.rowView.accessibilityIdentifier, changes.contains(id) { configure(cell, id: id) }
    }
  }

  private func visibleRows() -> [SidebarRowView] {
    collection.visibleCells.compactMap { ($0 as? SidebarCell)?.rowView } +
      notices.arrangedSubviews.compactMap { $0 as? SidebarRowView }
  }

  private func reconfigureVisible() {
    reconfigure(visibleRows().compactMap(\.accessibilityIdentifier))
    updateHeader(changed: Set(order.ids.prefix(order.bodyStart)))
  }

  func select(_ id: String) {
    guard selection != id else { return }
    let old = selection
    selection = id
    if isViewLoaded { repaint { self.isSelected($0, selection: old) || self.isSelected($0, selection: id) } }
  }

  func updateBadges(_ next: [String: String]) {
    guard badges != next else { return }
    let old = badges
    badges = next
    if isViewLoaded { repaint { $0.pageID.map { old[$0] != next[$0] } ?? false } }
  }

  func updateDownloads(_ next: SidebarDownloads) {
    guard downloads != next else { return }
    let old = downloads
    downloads = next
    if isViewLoaded { repaint { $0.pageID.map { old.mark($0) != next.mark($0) } ?? false } }
  }

  private func isSelected(_ row: SidebarRow, selection: String) -> Bool {
    row.id == selection || (row.pageID.map { "page:" + $0 == selection } ?? false)
  }

  private func repaint(_ matches: (SidebarRow) -> Bool) {
    toolbar.highlight(selection: selection, keyboard: keyboardRow)
    footer.highlight(selection: selection, keyboard: keyboardRow)
    for item in visibleRows() {
      guard let id = item.accessibilityIdentifier, let row = rows[id], matches(row) else { continue }
      item.present(selected: isSelected(row, selection: selection), keyboard: row.id == keyboardRow, badge: row.pageID.flatMap { badges[$0] },
                   download: downloads.mark(row.pageID))
    }
  }

  private func configure(_ cell: SidebarCell, id: String) {
    guard let row = rows[id] else { return }
    cell.rowView.accessibilityIdentifier = id
    populate(cell.rowView, row: row)
  }

  private func populate(_ item: SidebarRowView, row: SidebarRow) {
    guard let config else { return }
    let id = row.id
    item.refill = { [weak self, weak item] in
      guard let self, let item, item.rowID == id, let current = self.rows[id] else { return }
      self.populate(item, row: current)
    }
    item.configure(row, config: config, editing: editingRow == row.id, selected: isSelected(row, selection: selection),
                   keyboard: row.id == keyboardRow, badge: row.pageID.flatMap { badges[$0] },
                   download: downloads.mark(row.pageID)) { [weak self] action, text in
      self?.handle(action, id: row.id, text: text)
    }
    if config.loadSidebarIcons == true, let icon = row.icon, icon.hasPrefix("icon:") || icon.hasPrefix("custom:") {
      handle("sidebarIcon", id: row.id, text: icon)
    }
  }

  private func handle(_ action: String, id: String, text: String? = nil, keepFocus: Bool = false) {
    if action == "rename" { beginRename(id) }
    if action == "renameCommit" { _ = cancelRename() }
    var event: [String: Any] = ["action": action, "row": id, "keepFocus": keepFocus]
    if let text { event["text"] = text }
    send(event)
  }

  func beginRename(_ id: String) {
    guard editingRow != id, rows[id] != nil else { return }
    loadViewIfNeeded()
    let previous = editingRow
    editingRow = id
    if let path = dataSource.indexPath(for: id), collection.cellForItem(at: path) == nil {
      collection.scrollToItem(at: path, at: .centeredVertically, animated: false)
    }
    reconfigure([previous, id].compactMap { $0 })
  }

  func cancelRename() -> Bool {
    guard let id = editingRow else { return false }
    editingRow = nil
    reconfigure([id])
    return true
  }

  override var canBecomeFirstResponder: Bool { true }
  override var keyCommands: [UIKeyCommand]? {
    SidebarKeyboard.navigationCommands(
      editing: editingRow != nil,
      arrows: [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, UIKeyCommand.inputLeftArrow, UIKeyCommand.inputRightArrow]
    ) {
      let command = UIKeyCommand(input: $0, modifierFlags: [], action: #selector(navigateKey))
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }

  @objc private func navigateKey(_ command: UIKeyCommand) {
    guard editingRow == nil else { return }
    let visible = order.ids.compactMap { rows[$0] }.filter { $0.kind != "empty" }
    guard !visible.isEmpty else { return }
    let index = visible.firstIndex { $0.id == keyboardRow } ?? visible.firstIndex { isSelected($0, selection: selection) } ?? 0
    let row = visible[index]
    var next = index
    switch command.input {
    case UIKeyCommand.inputUpArrow: next = max(0, index - 1)
    case UIKeyCommand.inputDownArrow: next = min(visible.count - 1, index + 1)
    case UIKeyCommand.inputLeftArrow:
      if row.hasChildren && row.expanded { handle("toggle", id: row.id); return }
      next = visible.firstIndex { $0.id == row.parentRow } ?? index
    case UIKeyCommand.inputRightArrow:
      if row.hasChildren && !row.expanded { handle("toggle", id: row.id); return }
      if index + 1 < visible.count && visible[index + 1].parentRow == row.id { next = index + 1 }
    case " ", "\r":
      if row.id == "profile" { footer.showMenu(); return }
      handle(row.kind == "section" ? "toggle" : "open", id: row.id, keepFocus: command.input == " ")
      return
    default: return
    }
    let old = keyboardRow
    keyboardRow = visible[next].id
    repaint { $0.id == old || $0.id == self.keyboardRow }
    if let id = keyboardRow, let item = toolbar.tile(id) ?? notices.arrangedSubviews.first(where: { $0.accessibilityIdentifier == id }) {
      headerScroll.scrollRectToVisible(item.convert(item.bounds, to: headerScroll), animated: false)
    }
    if let id = keyboardRow, let path = dataSource.indexPath(for: id), collection.cellForItem(at: path) == nil {
      collection.scrollToItem(at: path, at: .centeredVertically, animated: false)
    }
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    collectionView.deselectItem(at: indexPath, animated: false)
    guard editingRow == nil, let id = dataSource.itemIdentifier(for: indexPath), let row = rows[id], row.kind != "empty" else { return }
    handle(row.kind == "section" ? "toggle" : "open", id: id)
  }

  private func menu(_ id: String) -> UIMenu? {
    guard let row = rows[id], !row.actions.isEmpty else { return nil }
    return makeMenu(row.actions) { [weak self] in self?.handle($0, id: id) }
  }

  func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
    guard editingRow == nil, let path = indexPaths.first, let id = dataSource.itemIdentifier(for: path), rows[id]?.actions.isEmpty == false else { return nil }
    return UIContextMenuConfiguration(identifier: id as NSString, previewProvider: nil) { [weak self] _ in
      self?.handle("prepare", id: id)
      return self?.menu(id)
    }
  }

  // Destinations outside the collection use the same commands and local drag payload as tree rows.
  private func configureDestination(_ button: UIButton, row: SidebarRow) {
    let id = row.id
    button.menu = menu(id)
    button.accessibilityCustomActions = row.actions.filter { $0.id != "open" }.map { command in
      UIAccessibilityCustomAction(name: command.title) { [weak self] _ in
        self?.handle(command.id, id: id)
        return true
      }
    }
    if !button.interactions.contains(where: { ($0 as? UIDragInteraction)?.delegate === self }) {
      button.addInteraction(UIDragInteraction(delegate: self))
    }
  }

  private struct SidebarDrag {
    let owner: ObjectIdentifier
    let id: String
  }

  private func dragItems(_ id: String?) -> [UIDragItem] {
    guard editingRow == nil, let id, rows[id]?.actions.contains(where: { $0.id == "side" }) == true else { return [] }
    // Never export internal row identifiers as text to another app or an editable page.
    let item = UIDragItem(itemProvider: NSItemProvider())
    item.localObject = SidebarDrag(owner: ObjectIdentifier(self), id: id)
    handle("prepare", id: id)
    return [item]
  }

  func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: UIDragSession) -> [UIDragItem] {
    dragItems(interaction.view?.accessibilityIdentifier)
  }

  func collectionView(_ collectionView: UICollectionView, itemsForBeginning session: UIDragSession, at indexPath: IndexPath) -> [UIDragItem] {
    dragItems(dataSource.itemIdentifier(for: indexPath))
  }

  func dragSource(_ session: UIDropSession, forMove: Bool = false) -> String? {
    guard session.localDragSession != nil, session.items.count == 1,
          let drag = session.items.first?.localObject as? SidebarDrag, drag.owner == ObjectIdentifier(self),
          let row = rows[drag.id], !forMove || row.drag == true else { return nil }
    return drag.id
  }

  func collectionView(_ collectionView: UICollectionView, dragSessionWillBegin session: UIDragSession) {
    dragActive = true
  }

  func collectionView(_ collectionView: UICollectionView, dragSessionDidEnd session: UIDragSession) {
    dragActive = false
    let updates = deferred
    deferred.removeAll()
    updates.forEach(apply)
    view.setNeedsLayout()
  }

  func collectionView(_ collectionView: UICollectionView, canHandle session: UIDropSession) -> Bool {
    dragSource(session, forMove: true) != nil
  }

  func collectionView(_ collectionView: UICollectionView, dropSessionDidUpdate session: UIDropSession, withDestinationIndexPath path: IndexPath?) -> UICollectionViewDropProposal {
    let point = session.location(in: collection)
    guard let source = dragSource(session, forMove: true),
          let path = collection.indexPathForItem(at: point) ?? path, let id = dataSource.itemIdentifier(for: path),
          let row = rows[id], row.drop == true, source != id, !isDescendant(id, of: source),
          let rect = collection.layoutAttributesForItem(at: path)?.frame else {
      clearDrop()
      return UICollectionViewDropProposal(operation: .forbidden)
    }
    let y = (point.y - rect.minY) / max(rect.height, 1)
    let zone = row.kind == "section" ? "inside" : row.nest == true && y >= 0.25 && y <= 0.75 ? "inside" : y < 0.5 ? "before" : "after"
    if currentDrop?.id != id || currentDrop?.zone != zone {
      clearDrop()
      currentDrop = (id, zone)
      (collection.cellForItem(at: path) as? SidebarCell)?.rowView.showDrop(zone)
    }
    return UICollectionViewDropProposal(operation: .move, intent: .insertIntoDestinationIndexPath)
  }

  private func isDescendant(_ id: String, of source: String) -> Bool {
    var ancestor = rows[id]?.parentRow
    var seen = Set<String>()
    while let parent = ancestor, seen.insert(parent).inserted {
      if parent == source { return true }
      ancestor = rows[parent]?.parentRow
    }
    return false
  }

  func collectionView(_ collectionView: UICollectionView, performDropWith coordinator: UICollectionViewDropCoordinator) {
    guard let drop = currentDrop, let path = dataSource.indexPath(for: drop.id),
          let item = coordinator.items.first, let source = dragSource(coordinator.session, forMove: true) else { return }
    coordinator.drop(item.dragItem, toItemAt: path)
    // Fabric supplies its own numeric target field for every native event.
    send(["action": "drop", "row": source, "dropTarget": drop.id, "zone": drop.zone])
    clearDrop()
  }

  func collectionView(_ collectionView: UICollectionView, dropSessionDidEnd session: UIDropSession) { clearDrop() }
  func collectionView(_ collectionView: UICollectionView, dropSessionDidExit session: UIDropSession) { clearDrop() }

  private func clearDrop() {
    if let id = currentDrop?.id, let path = dataSource.indexPath(for: id), let cell = collection.cellForItem(at: path) as? SidebarCell {
      cell.rowView.showDrop(nil)
    }
    currentDrop = nil
  }
}
