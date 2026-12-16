import UIKit

private final class SidebarTile: UIButton {
  private let glyph = UIImageView()
  private let caption = UILabel()
  private let badge = UILabel()
  private let destination: Bool
  private var hover = false

  init(row: SidebarShortcut, open: @escaping (String) -> Void) {
    destination = row.kind == "destination"
    super.init(frame: .zero)
    let id = row.id
    accessibilityIdentifier = id
    accessibilityLabel = row.title
    isPointerInteractionEnabled = true
    layer.cornerRadius = 8
    addAction(UIAction { _ in open(id) }, for: .primaryActionTriggered)
    addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(pointer)))
    glyph.image = row.symbol.flatMap { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 18)) }
    glyph.contentMode = .scaleAspectFit
    caption.text = row.title
    caption.textAlignment = .center
    caption.font = .preferredFont(forTextStyle: .caption2)
    caption.adjustsFontForContentSizeCategory = true
    caption.numberOfLines = 2
    caption.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    caption.setContentCompressionResistancePriority(.required, for: .vertical)
    let content = UIStackView(arrangedSubviews: [glyph, caption])
    content.axis = .vertical
    content.spacing = 4
    content.isUserInteractionEnabled = false
    content.translatesAutoresizingMaskIntoConstraints = false
    addSubview(content)
    let preferredHeight = heightAnchor.constraint(equalToConstant: 48)
    preferredHeight.priority = .defaultLow
    NSLayoutConstraint.activate([
      preferredHeight,
      heightAnchor.constraint(greaterThanOrEqualToConstant: 48),
      glyph.heightAnchor.constraint(equalToConstant: 20),
      content.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 3),
      content.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -3),
      content.centerYAnchor.constraint(equalTo: centerYAnchor),
      content.topAnchor.constraint(greaterThanOrEqualTo: topAnchor, constant: 4)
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
    caption.textColor = isSelected ? .label : .secondaryLabel
    glyph.tintColor = caption.textColor
    backgroundColor = isSelected || isHighlighted ? .secondarySystemFill : hover ? .tertiarySystemFill : .clear
  }
}

/// Preserve button identity across page tree diffs, badge updates and keyboard navigation.
final class SidebarToolbar: UIStackView {
  private var tiles: [String: SidebarTile] = [:]
  private var items: [SidebarShortcut] = []
  private var columns = 3
  private var reminderCount = 0
  private var timer: SidebarTimer?
  var send: (String, String) -> Void = { _, _ in }

  override init(frame: CGRect) {
    super.init(frame: frame)
    axis = .vertical
    spacing = 2
    isLayoutMarginsRelativeArrangement = true
    directionalLayoutMargins = .init(top: 8, leading: 8, bottom: 8, trailing: 8)
  }
  required init(coder: NSCoder) { fatalError("Programmatic toolbar") }

  override func layoutSubviews() {
    fitColumns(width: bounds.width)
    super.layoutSubviews()
  }

  func fitColumns(width: CGFloat) {
    guard width > 0 else { return }
    let caption = UIFont.preferredFont(forTextStyle: .caption2, compatibleWith: traitCollection)
    let count = SidebarGrid.columns(width: width, captionSize: caption.pointSize)
    guard columns != count else { return }
    columns = count
    arrange()
  }

  private func arrange() {
    arrangedSubviews.forEach { $0.removeFromSuperview() }
    for row in SidebarGrid.lines(items, columns: columns) {
      let line = UIStackView()
      line.distribution = .fillEqually
      line.spacing = 2
      for item in row {
        if let item, let tile = tiles[item.id] { line.addArrangedSubview(tile) }
        else { line.addArrangedSubview(UIView()) }
      }
      addArrangedSubview(line)
    }
  }

  func configure(_ next: [SidebarShortcut], force: Bool = false) {
    guard force || items != next else { return }
    items = next
    tiles.removeAll()
    for item in items {
      tiles[item.id] = SidebarTile(row: item) { [weak self] in self?.send("open", $0) }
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
