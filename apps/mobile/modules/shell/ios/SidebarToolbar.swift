import UIKit

private final class SidebarTile: UIButton {
  private enum Layout {
    static let glyphPointSize: CGFloat = 18
    static let glyphHeight: CGFloat = 20
    static let rowGlyphWidth: CGFloat = 22
    static let rowSpacing: CGFloat = 10
    static let compactSpacing: CGFloat = 4
    static let rowLeading: CGFloat = 10
    static let rowTrailing: CGFloat = 22
    static let compactInset: CGFloat = 3
    static let verticalInset: CGFloat = 4
  }

  private let glyph = UIImageView()
  private let caption = UILabel()
  private let badge = UILabel()
  private let destination: Bool
  /// A third-party plugin's item: listed as in the browser, but its code only runs there.
  /// A tap says so; the tile stays quieter than a working shortcut.
  private let inert: Bool
  private var hover = false

  init(row: SidebarShortcut, fullWidth: Bool, open: @escaping (String) -> Void) {
    destination = row.kind == "destination"
    inert = row.kind == "plugin"
    super.init(frame: .zero)
    let id = row.id
    accessibilityIdentifier = id
    accessibilityLabel = row.title
    isPointerInteractionEnabled = true
    layer.cornerRadius = 8
    addAction(UIAction { _ in open(id) }, for: .primaryActionTriggered)
    addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(pointer)))
    glyph.image = row.symbol.flatMap { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: Layout.glyphPointSize)) }
    if inert {
      if case let .glyph(text) = SidebarIcon(row.icon) { glyph.image = Self.emoji(text, pointSize: Layout.glyphPointSize) }
      glyph.image = glyph.image ?? UIImage(systemName: "puzzlepiece.extension", withConfiguration: UIImage.SymbolConfiguration(pointSize: Layout.glyphPointSize))
      glyph.alpha = 0.5
      accessibilityHint = row.hint
      toolTip = row.hint
    }
    glyph.contentMode = .scaleAspectFit
    caption.text = row.title
    caption.textAlignment = fullWidth ? .natural : .center
    caption.font = .preferredFont(forTextStyle: fullWidth ? .subheadline : .caption2)
    caption.adjustsFontForContentSizeCategory = true
    caption.numberOfLines = 2
    caption.lineBreakMode = .byTruncatingTail
    caption.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    caption.setContentCompressionResistancePriority(.required, for: .vertical)
    let content = UIStackView(arrangedSubviews: [glyph, caption])
    content.axis = fullWidth ? .horizontal : .vertical
    content.alignment = fullWidth ? .center : .fill
    content.spacing = fullWidth ? Layout.rowSpacing : Layout.compactSpacing
    if fullWidth { glyph.widthAnchor.constraint(equalToConstant: Layout.rowGlyphWidth).isActive = true }
    content.isUserInteractionEnabled = false
    content.translatesAutoresizingMaskIntoConstraints = false
    addSubview(content)
    let preferredHeight = heightAnchor.constraint(equalToConstant: SidebarGrid.Layout.minRowHeight)
    preferredHeight.priority = .defaultLow
    NSLayoutConstraint.activate([
      preferredHeight,
      heightAnchor.constraint(greaterThanOrEqualToConstant: SidebarGrid.Layout.minRowHeight),
      glyph.heightAnchor.constraint(equalToConstant: Layout.glyphHeight),
      content.leadingAnchor.constraint(equalTo: leadingAnchor, constant: fullWidth ? Layout.rowLeading : Layout.compactInset),
      content.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -(fullWidth ? Layout.rowTrailing : Layout.compactInset)),
      content.centerYAnchor.constraint(equalTo: centerYAnchor),
      content.topAnchor.constraint(greaterThanOrEqualTo: topAnchor, constant: Layout.verticalInset)
    ])
    badge.isHidden = true
    badge.isAccessibilityElement = false
    badge.isUserInteractionEnabled = false
    badge.font = .systemFont(ofSize: 10, weight: .semibold)
    badge.textColor = .white
    badge.textAlignment = .center
    badge.clipsToBounds = true
    addSubview(badge)
    paint()
  }
  required init?(coder: NSCoder) { nil }

  /// The browser draws a plugin's icon as text. Draw it once as an image so it sits where a symbol would.
  private static func emoji(_ text: String, pointSize: CGFloat) -> UIImage? {
    let attributes: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: pointSize)]
    let size = (text as NSString).size(withAttributes: attributes)
    guard size.width > 0, size.height > 0 else { return nil }
    return UIGraphicsImageRenderer(size: size).image { _ in
      (text as NSString).draw(at: .zero, withAttributes: attributes)
    }.withRenderingMode(.alwaysOriginal)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let height: CGFloat = destination ? 16 : 8
    let width = destination ? max(height, badge.intrinsicContentSize.width + 8) : height
    let x = effectiveUserInterfaceLayoutDirection == .rightToLeft ? 2 : bounds.width - width - 2
    badge.frame = CGRect(x: x, y: 2, width: width, height: height)
    badge.layer.cornerRadius = height / 2
  }

  func showCount(_ count: Int) {
    badge.text = count > 99 ? "99+" : String(count)
    badge.backgroundColor = .systemRed
    badge.isHidden = count <= 0
    accessibilityValue = count > 0 ? String(count) : nil
    setNeedsLayout()
  }

  func showTimer(_ timer: SidebarTimer?, send: @escaping (String) -> Void) {
    badge.backgroundColor = tintColor
    badge.isHidden = timer?.paused != false
    accessibilityValue = timer?.spoken
    accessibilityHint = timer?.hint
    toolTip = timer?.time
    let actions = timer?.actions ?? []
    menu = actions.isEmpty ? nil : makeMenu(actions, handler: send)
    accessibilityCustomActions = actions.map { command in
      UIAccessibilityCustomAction(name: command.title) { _ in send(command.id); return true }
    }
  }

  func highlight(selection: String, keyboard: String?) {
    isSelected = destination && selection == accessibilityIdentifier
    layer.borderColor = tintColor.cgColor
    layer.borderWidth = keyboard == accessibilityIdentifier ? 2 : 0
    paint()
  }

  override var isHighlighted: Bool { didSet { paint() } }

  @objc private func pointer(_ gesture: UIHoverGestureRecognizer) {
    hover = gesture.state == .began || gesture.state == .changed
    paint()
  }

  private func paint() {
    caption.textColor = inert ? .tertiaryLabel : isSelected ? .label : .secondaryLabel
    glyph.tintColor = caption.textColor
    backgroundColor = isSelected || isHighlighted ? .secondarySystemFill : hover ? .tertiarySystemFill : .clear
  }
}

/// Preserve button identity across page tree diffs, badge updates and keyboard navigation.
final class SidebarToolbar: UIStackView {
  private var tiles: [String: SidebarTile] = [:]
  private var items: [SidebarShortcut] = []
  private var columns = 1
  private var fullWidth = false
  private var reminderCount = 0
  private var timer: SidebarTimer?
  var send: (String, String) -> Void = { _, _ in }

  override init(frame: CGRect) {
    super.init(frame: frame)
    axis = .vertical
    spacing = SidebarGrid.Layout.gap
    isLayoutMarginsRelativeArrangement = true
    let inset = SidebarGrid.Layout.inset
    directionalLayoutMargins = .init(top: inset, leading: inset, bottom: inset, trailing: inset)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (toolbar: SidebarToolbar, _) in
      toolbar.setNeedsLayout()
    }
  }
  required init(coder: NSCoder) { fatalError("Programmatic toolbar") }

  override func layoutSubviews() {
    fitColumns(width: bounds.width)
    super.layoutSubviews()
  }

  func fitColumns(width: CGFloat) {
    guard width > 0 else { return }
    let caption = UIFont.preferredFont(forTextStyle: .caption2, compatibleWith: traitCollection)
    let count = SidebarGrid.columns(width: width, captionSize: caption.pointSize, fullWidth: fullWidth)
    guard columns != count else { return }
    columns = count
    arrange()
  }

  private func arrange() {
    arrangedSubviews.forEach { $0.removeFromSuperview() }
    for row in SidebarGrid.lines(items, columns: columns) {
      let line = UIStackView()
      line.distribution = .fillEqually
      line.spacing = SidebarGrid.Layout.gap
      for item in row {
        if let tile = tiles[item.id] { line.addArrangedSubview(tile) }
      }
      addArrangedSubview(line)
    }
  }

  func configure(_ next: [SidebarShortcut], fullWidth: Bool, force: Bool = false) {
    guard force || items != next || self.fullWidth != fullWidth else { return }
    self.fullWidth = fullWidth
    let caption = UIFont.preferredFont(forTextStyle: .caption2, compatibleWith: traitCollection)
    columns = SidebarGrid.columns(width: bounds.width, captionSize: caption.pointSize, fullWidth: fullWidth)
    items = next
    tiles.removeAll()
    for item in items {
      tiles[item.id] = SidebarTile(row: item, fullWidth: fullWidth) { [weak self] in self?.send("open", $0) }
    }
    arrange()
    updateReminders(reminderCount)
    updateTimer(timer, force: true)
  }

  func updateReminders(_ count: Int) {
    reminderCount = count
    tiles["reminders"]?.showCount(count)
  }

  func updateTimer(_ next: SidebarTimer?, force: Bool = false) {
    let rebuild = force || timer?.paused != next?.paused || timer?.actions != next?.actions || timer?.hint != next?.hint
    timer = next
    guard let tile = tiles["timer"] else { return }
    if rebuild {
      tile.showTimer(next) { [weak self] in self?.send($0, "timer") }
    } else {
      tile.accessibilityValue = next?.spoken
      tile.toolTip = next?.time
    }
  }

  func highlight(selection: String, keyboard: String?) {
    for tile in tiles.values { tile.highlight(selection: selection, keyboard: keyboard) }
  }

  func tile(_ id: String) -> UIButton? { tiles[id] }
}
