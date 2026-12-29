import UIKit

/// A searchable choice list: select, status and multi-select options as coloured chips,
/// or people and related rows. A single choice commits and dismisses; a multiple choice toggles in place.
final class ListPopoverController: PopoverContentController, UITableViewDataSource, UITableViewDelegate, UITextFieldDelegate {
  private enum Row {
    case item(ListItem)
    case create(String)
    case action(ListAction)
    case more(String)
    case previous(String)
    case message(String)
  }

  private var list: ListConfiguration
  private var query = ""
  /// Choices shown at once, before JavaScript echoes them back.
  private var pending: [String: Bool] = [:]
  private var sections: [(title: String?, rows: [Row])] = []
  private let table = UITableView(frame: .zero, style: .plain)
  private let search = UISearchTextField()
  private let header = UIView()
  private let footer = UILabel()

  init(_ configuration: PopoverConfiguration) {
    list = configuration.list!
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { nil }

  override func viewDidLoad() {
    super.viewDidLoad()
    table.dataSource = self
    table.delegate = self
    table.backgroundColor = .clear
    table.sectionHeaderTopPadding = 0
    table.separatorInset = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 0)
    table.keyboardDismissMode = .onDrag
    table.register(ChipCell.self, forCellReuseIdentifier: ChipCell.reuse)
    table.register(UITableViewCell.self, forCellReuseIdentifier: "plain")
    table.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(table)
    NSLayoutConstraint.activate([
      table.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      table.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      table.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      table.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    ])

    search.placeholder = list.searchPrompt
    search.accessibilityLabel = list.searchPrompt
    search.returnKeyType = .done
    search.autocorrectionType = .no
    search.autocapitalizationType = .none
    search.clearButtonMode = .whileEditing
    search.delegate = self
    search.addTarget(self, action: #selector(searched), for: .editingChanged)
    search.translatesAutoresizingMaskIntoConstraints = false
    header.addSubview(search)
    NSLayoutConstraint.activate([
      search.topAnchor.constraint(equalTo: header.topAnchor, constant: 12),
      search.leadingAnchor.constraint(equalTo: header.layoutMarginsGuide.leadingAnchor),
      search.trailingAnchor.constraint(equalTo: header.layoutMarginsGuide.trailingAnchor),
      search.bottomAnchor.constraint(equalTo: header.bottomAnchor, constant: -4)
    ])
    header.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20)

    footer.font = .preferredFont(forTextStyle: .footnote)
    footer.adjustsFontForContentSizeCategory = true
    footer.textColor = .secondaryLabel
    footer.numberOfLines = 0
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: ListPopoverController, _: UITraitCollection) in
      controller.rebuild()
    }
    rebuild()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    if navigationController != nil { view.backgroundColor = .systemBackground }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    layoutAccessories()
  }

  override func update(_ configuration: PopoverConfiguration) {
    guard let next = configuration.list else { return }
    list = next
    let echoed = Dictionary(next.sections.flatMap(\.items).map { ($0.id, $0.selected) }, uniquingKeysWith: { first, _ in first })
    pending = pending.filter { echoed[$0.key] != $0.value }
    if isViewLoaded { rebuild() }
  }

  private func layoutAccessories() {
    let width = table.bounds.width > 0 ? table.bounds.width : listWidth
    if list.searchable {
      let size = header.systemLayoutSizeFitting(CGSize(width: width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
      let target = CGSize(width: width, height: max(size.height, 52))
      if header.frame.size != target {
        header.frame = CGRect(origin: .zero, size: target)
        table.tableHeaderView = header
      }
    } else if table.tableHeaderView != nil {
      table.tableHeaderView = nil
    }
    if let text = list.footer, !text.isEmpty {
      footer.text = text
      let height = footer.sizeThatFits(CGSize(width: width - 40, height: .greatestFiniteMagnitude)).height + 16
      let container = table.tableFooterView ?? UIView()
      if container.frame.height != height || footer.superview == nil {
        container.frame = CGRect(x: 0, y: 0, width: width, height: height)
        footer.frame = CGRect(x: 20, y: 4, width: width - 40, height: height - 8)
        container.addSubview(footer)
        table.tableFooterView = container
      }
    } else if table.tableFooterView != nil {
      table.tableFooterView = nil
    }
  }

  private func visible(_ item: ListItem) -> ListItem {
    var item = item
    if let choice = pending[item.id] { item.selected = choice }
    return item
  }

  private func rebuild() {
    let needle = popoverNormalized(query)
    var next: [(title: String?, rows: [Row])] = []
    if let message = list.message, !message.isEmpty { next.append((nil, [.message(message)])) }
    for section in list.sections {
      let items = section.items
        .filter { !list.filtersLocally || needle.isEmpty || popoverNormalized($0.title).contains(needle) }
        .map { Row.item(visible($0)) }
      if !items.isEmpty { next.append((section.title, items)) }
    }
    var tail: [Row] = []
    if let format = list.create, !typed.isEmpty {
      let exact = list.sections.flatMap(\.items).contains { popoverNormalized($0.title) == needle }
      if !list.filtersLocally || !exact { tail.append(.create(String(format: format, typed))) }
    }
    if !typed.isEmpty { tail.append(contentsOf: (list.actions ?? []).map { .action($0) }) }
    if let previous = list.previous { tail.append(.previous(previous)) }
    if let more = list.more { tail.append(.more(more)) }
    if !tail.isEmpty { next.append((nil, tail)) }
    sections = next
    guard isViewLoaded else { return }
    layoutAccessories()
    table.reloadData()
    resize()
  }

  /// Wider with larger text sizes, so names wrap between words rather than inside them; never narrower than 320 pt.
  /// Before the popover is presented its traits may not carry a text size yet: then the app's own size applies.
  private var listWidth: CGFloat {
    let traits = traitCollection.preferredContentSizeCategory == .unspecified ? nil : traitCollection
    return max(320, min(520, UIFontMetrics.default.scaledValue(for: 320, compatibleWith: traits)))
  }

  private func resize() {
    table.layoutIfNeeded()
    let height = table.contentSize.height + table.adjustedContentInset.top + table.adjustedContentInset.bottom
    preferredContentSize = CGSize(width: listWidth, height: min(max(height, 120), 480))
  }

  // MARK: Search

  @objc private func searched() {
    query = search.text ?? ""
    if !list.filtersLocally { send?(["type": "query", "text": query]) }
    rebuild()
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    let items = sections.flatMap(\.rows).compactMap { row -> ListItem? in
      if case .item(let item) = row { return item }
      return nil
    }
    let creates = sections.flatMap(\.rows).contains { if case .create = $0 { return true } else { return false } }
    if let action = list.actions?.first, !typed.isEmpty {
      // The one listed option only contains the text: what the text stands for itself comes first.
      act(action)
    } else if items.count == 1, let item = items.first, !item.selected {
      choose(item)
    } else if creates {
      create()
    } else {
      textField.resignFirstResponder()
    }
    return false
  }

  // MARK: Table

  func numberOfSections(in tableView: UITableView) -> Int { sections.count }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }

  func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].title }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let row = sections[indexPath.section].rows[indexPath.row]
    if case .item(let item) = row, let fill = PopoverColor.parse(item.fill) {
      let cell = tableView.dequeueReusableCell(withIdentifier: ChipCell.reuse, for: indexPath) as! ChipCell
      cell.configure(title: item.title, fill: fill, label: PopoverColor.parse(item.label) ?? .label, hint: item.hint)
      cell.accessoryType = item.selected ? .checkmark : .none
      cell.accessibilityTraits = item.selected ? [.button, .selected] : .button
      return cell
    }
    let cell = tableView.dequeueReusableCell(withIdentifier: "plain", for: indexPath)
    var content = UIListContentConfiguration.cell()
    cell.accessoryType = .none
    cell.selectionStyle = .default
    cell.accessibilityTraits = .button
    cell.accessibilityLabel = nil
    switch row {
    case .item(let item):
      content.text = item.title
      content.secondaryText = item.hint
      if let spoken = item.spoken { cell.accessibilityLabel = [spoken, item.hint].compactMap { $0 }.joined(separator: ", ") }
      if let initials = item.initials {
        content.image = Self.avatar(initials)
      } else if let symbol = item.symbol {
        content.image = UIImage(systemName: symbol)
        content.imageProperties.tintColor = .secondaryLabel
      }
      if item.disabled == true { content.textProperties.color = .secondaryLabel }
      cell.accessoryType = item.selected ? .checkmark : .none
      cell.accessibilityTraits = item.selected ? [.button, .selected] : .button
    case .create(let title):
      content.text = title
      content.image = UIImage(systemName: list.createSymbol ?? "plus")
      content.textProperties.color = .tintColor
    case .action(let action):
      content.text = action.title
      content.image = UIImage(systemName: list.createSymbol ?? "plus")
      content.textProperties.color = .tintColor
    case .more(let title), .previous(let title):
      content.text = title
      content.textProperties.color = .tintColor
    case .message(let text):
      content.text = text
      content.textProperties.color = .secondaryLabel
      cell.selectionStyle = .none
      cell.accessibilityTraits = .staticText
    }
    cell.contentConfiguration = content
    return cell
  }

  func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
    // The popover supplies its own material; the rows sit on it directly.
    cell.backgroundColor = .clear
  }

  func tableView(_ tableView: UITableView, willDisplayHeaderView view: UIView, forSection section: Int) {
    guard let header = view as? UITableViewHeaderFooterView else { return }
    var background = UIBackgroundConfiguration.clear()
    background.backgroundColor = .clear
    header.backgroundConfiguration = background
  }

  func tableView(_ tableView: UITableView, shouldHighlightRowAt indexPath: IndexPath) -> Bool {
    switch sections[indexPath.section].rows[indexPath.row] {
    case .message: return false
    case .item(let item): return item.disabled != true
    default: return true
    }
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    switch sections[indexPath.section].rows[indexPath.row] {
    case .item(let item): choose(item)
    case .create: create()
    case .action(let action): act(action)
    case .more: send?(["type": "more"])
    case .previous: send?(["type": "previous"])
    case .message: break
    }
  }

  private func choose(_ item: ListItem) {
    guard item.disabled != true else { return }
    let selected = !item.selected
    send?(["type": "select", "id": item.id, "selected": selected])
    if !list.multiple {
      finish?()
      return
    }
    pending[item.id] = selected
    rebuild()
  }

  private var typed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

  private func create() { sendTyped(["type": "create"]) }

  private func act(_ action: ListAction) { sendTyped(["type": "action", "id": action.id]) }

  private func sendTyped(_ event: [String: Any]) {
    let typed = typed
    guard !typed.isEmpty else { return }
    send?(event.merging(["text": typed]) { _, text in text })
    if !list.multiple {
      finish?()
      return
    }
    query = ""
    search.text = ""
    if !list.filtersLocally { send?(["type": "query", "text": ""]) }
    rebuild()
  }

  private static func avatar(_ initials: String) -> UIImage {
    let size = CGSize(width: 28, height: 28)
    return UIGraphicsImageRenderer(size: size).image { _ in
      UIColor.tintColor.withAlphaComponent(0.18).setFill()
      UIBezierPath(ovalIn: CGRect(origin: .zero, size: size)).fill()
      let font = UIFont.systemFont(ofSize: 12, weight: .semibold)
      let text = initials as NSString
      let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.tintColor]
      let bounds = text.size(withAttributes: attributes)
      text.draw(at: CGPoint(x: (size.width - bounds.width) / 2, y: (size.height - bounds.height) / 2), withAttributes: attributes)
    }
  }
}

/// A coloured option chip, as on the web.
private final class ChipCell: UITableViewCell {
  static let reuse = "chip"
  private let chip = UIView()
  private let label = UILabel()
  /// What is said of the option in this row, below it: "not offered for App".
  private let hint = UILabel()
  private var chipEnds: NSLayoutConstraint!
  private var hintEnds: NSLayoutConstraint!

  override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
    super.init(style: style, reuseIdentifier: reuseIdentifier)
    chip.layer.cornerRadius = 6
    chip.layer.cornerCurve = .continuous
    chip.translatesAutoresizingMaskIntoConstraints = false
    label.font = .preferredFont(forTextStyle: .body)
    label.adjustsFontForContentSizeCategory = true
    label.numberOfLines = 2
    label.translatesAutoresizingMaskIntoConstraints = false
    hint.font = .preferredFont(forTextStyle: .footnote)
    hint.adjustsFontForContentSizeCategory = true
    hint.textColor = .secondaryLabel
    hint.numberOfLines = 0
    hint.isHidden = true
    hint.translatesAutoresizingMaskIntoConstraints = false
    chip.addSubview(label)
    contentView.addSubview(chip)
    contentView.addSubview(hint)
    chipEnds = chip.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -10)
    hintEnds = hint.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -10)
    NSLayoutConstraint.activate([
      label.topAnchor.constraint(equalTo: chip.topAnchor, constant: 2),
      label.bottomAnchor.constraint(equalTo: chip.bottomAnchor, constant: -2),
      label.leadingAnchor.constraint(equalTo: chip.leadingAnchor, constant: 8),
      label.trailingAnchor.constraint(equalTo: chip.trailingAnchor, constant: -8),
      chip.leadingAnchor.constraint(equalTo: contentView.layoutMarginsGuide.leadingAnchor),
      chip.trailingAnchor.constraint(lessThanOrEqualTo: contentView.layoutMarginsGuide.trailingAnchor),
      chip.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 10),
      hint.topAnchor.constraint(equalTo: chip.bottomAnchor, constant: 4),
      hint.leadingAnchor.constraint(equalTo: contentView.layoutMarginsGuide.leadingAnchor),
      hint.trailingAnchor.constraint(lessThanOrEqualTo: contentView.layoutMarginsGuide.trailingAnchor),
      chipEnds
    ])
  }

  required init?(coder: NSCoder) { nil }

  func configure(title: String, fill: UIColor, label color: UIColor, hint text: String?) {
    label.text = title
    label.textColor = color
    chip.backgroundColor = fill
    let marked = text?.isEmpty == false
    hint.text = text
    hint.isHidden = !marked
    // One of them ends the cell: the other first lets go of it.
    (marked ? chipEnds : hintEnds).isActive = false
    (marked ? hintEnds : chipEnds).isActive = true
    accessibilityLabel = [title, marked ? text : nil].compactMap { $0 }.joined(separator: ", ")
  }
}
