import UIKit

/// A few signs to choose from (the reactions to a comment), in rows and without a search, with a text under them that says
/// who gave which. The popover is as large as they are. One tap chooses and closes it.
final class SignsPopoverController: PopoverContentController {
  private var signs: SignsConfiguration
  private var chosen = false
  private let content = UIStackView()

  init(_ configuration: PopoverConfiguration) {
    signs = configuration.signs!
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { nil }

  /// 44 points at the default text size, larger with larger text.
  private var side: CGFloat {
    min(96, max(44, UIFontMetrics(forTextStyle: .title1).scaledValue(for: 44, compatibleWith: traitCollection)))
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    content.axis = .vertical
    content.spacing = 8
    content.translatesAutoresizingMaskIntoConstraints = false
    let scroll = UIScrollView()
    scroll.translatesAutoresizingMaskIntoConstraints = false
    scroll.alwaysBounceVertical = false
    scroll.addSubview(content)
    view.addSubview(scroll)
    let high = content.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor)
    high.priority = .defaultLow
    NSLayoutConstraint.activate([
      scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
      content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 12),
      content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -12),
      content.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 12),
      content.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -12),
      content.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -24),
      high
    ])
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: SignsPopoverController, _: UITraitCollection) in
      controller.apply()
    }
    apply()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    if navigationController != nil { view.backgroundColor = .systemBackground }
  }

  override var keyCommands: [UIKeyCommand]? {
    [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close))]
  }

  @objc private func close() { finish?() }

  override func update(_ configuration: PopoverConfiguration) {
    guard let next = configuration.signs, next != signs else { return }
    signs = next
    if isViewLoaded { apply() }
  }

  private func apply() {
    for view in content.arrangedSubviews { view.removeFromSuperview() }
    let side = side
    let columns = min(6, Int(536 / side))
    for start in stride(from: 0, to: signs.items.count, by: columns) {
      let row = UIStackView(arrangedSubviews: signs.items[start..<min(start + columns, signs.items.count)].map { button($0, side: side) })
      row.distribution = .fillEqually
      // A last row that isn't full keeps the width of the others.
      while row.arrangedSubviews.count < columns { row.addArrangedSubview(UIView()) }
      content.addArrangedSubview(row)
    }
    if let note = signs.note {
      let label = UILabel()
      label.font = .preferredFont(forTextStyle: .subheadline)
      label.adjustsFontForContentSizeCategory = true
      label.textColor = .label
      label.numberOfLines = 0
      label.text = note
      label.accessibilityLabel = signs.spokenNote
      content.addArrangedSubview(label)
    }
    let width = signs.items.isEmpty ? 280 : side * CGFloat(columns) + 24
    let height = content.systemLayoutSizeFitting(
      CGSize(width: width - 24, height: UIView.layoutFittingCompressedSize.height),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    ).height
    preferredContentSize = CGSize(width: width, height: min(520, ceil(height) + 24))
  }

  private func button(_ item: SignItem, side: CGFloat) -> UIButton {
    var look = UIButton.Configuration.plain()
    look.attributedTitle = AttributedString(item.sign, attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: side * 0.6)]))
    look.contentInsets = .zero
    look.background.cornerRadius = 8
    look.background.backgroundColor = item.selected ? .tintColor.withAlphaComponent(0.2) : .clear
    let button = UIButton(configuration: look, primaryAction: UIAction { [weak self] _ in self?.choose(item.id) })
    button.accessibilityLabel = item.label
    button.accessibilityTraits = item.selected ? [.button, .selected] : .button
    button.toolTip = item.label
    button.isPointerInteractionEnabled = true
    button.heightAnchor.constraint(equalToConstant: side).isActive = true
    return button
  }

  private func choose(_ id: String) {
    guard !chosen else { return }
    chosen = true
    send?(["type": "select", "id": id, "selected": true])
    finish?()
  }
}
