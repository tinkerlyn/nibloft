import UIKit

/// A single menu stays reachable while the shortcut grid and page tree scroll independently.
final class SidebarFooter: UIView {
  private let profile = UIButton(type: .custom)
  let trash = UIButton(type: .system)
  private let avatar = UIImageView()
  private let initials = UILabel()
  private let name = UILabel()
  /// The browser's amber dot on the avatar while a newer version waits for an administrator.
  private let warningDot = UIView()
  /// The sidebar is translucent, so no ring colour matches it. A gap cut out of the avatar shows what is behind.
  private let cutout = UIImageView(frame: CGRect(x: 0, y: 0, width: 28, height: 28))
  private var imageTask: Task<Void, Never>?
  private var imageURL: URL?
  var open: (String) -> Void = { _ in }

  override init(frame: CGRect) {
    super.init(frame: frame)
    let line = UIView()
    line.backgroundColor = .separator
    let chevrons = UIImageView(image: UIImage(systemName: "chevron.up.chevron.down", withConfiguration: UIImage.SymbolConfiguration(textStyle: .caption1)))
    chevrons.tintColor = .secondaryLabel
    chevrons.setContentHuggingPriority(.required, for: .horizontal)
    avatar.backgroundColor = .tertiarySystemFill
    avatar.layer.cornerRadius = 14
    avatar.contentMode = .scaleAspectFill
    avatar.clipsToBounds = true
    initials.font = .systemFont(ofSize: 12, weight: .semibold)
    initials.adjustsFontSizeToFitWidth = true
    initials.textAlignment = .center
    initials.textColor = .secondaryLabel
    initials.frame = CGRect(x: 2, y: 0, width: 24, height: 28)
    avatar.addSubview(initials)
    warningDot.backgroundColor = .systemOrange
    warningDot.layer.cornerRadius = 4
    warningDot.isHidden = true
    warningDot.isUserInteractionEnabled = false
    warningDot.translatesAutoresizingMaskIntoConstraints = false
    name.font = .preferredFont(forTextStyle: .subheadline)
    name.adjustsFontForContentSizeCategory = true
    name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let identity = UIStackView(arrangedSubviews: [avatar, name, chevrons])
    identity.isUserInteractionEnabled = false
    identity.alignment = .center
    identity.spacing = 10
    identity.translatesAutoresizingMaskIntoConstraints = false
    profile.addSubview(identity)
    profile.addSubview(warningDot)
    profile.accessibilityIdentifier = "profile"
    profile.isPointerInteractionEnabled = true
    profile.showsMenuAsPrimaryAction = true
    trash.accessibilityIdentifier = "trash"
    trash.isPointerInteractionEnabled = true
    trash.addAction(UIAction { [weak self] _ in self?.open("trash") }, for: .primaryActionTriggered)
    let bar = UIStackView(arrangedSubviews: [profile, trash])
    [line, bar].forEach { addSubview($0); $0.translatesAutoresizingMaskIntoConstraints = false }
    let trashWidth = trash.widthAnchor.constraint(equalToConstant: 44)
    trashWidth.priority = .defaultHigh
    let preferredHeight = bar.heightAnchor.constraint(equalToConstant: 44)
    preferredHeight.priority = .defaultLow
    NSLayoutConstraint.activate([
      line.leadingAnchor.constraint(equalTo: leadingAnchor), line.trailingAnchor.constraint(equalTo: trailingAnchor),
      line.topAnchor.constraint(equalTo: topAnchor), line.heightAnchor.constraint(equalToConstant: 1 / max(1, traitCollection.displayScale)),
      bar.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8), bar.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
      bar.topAnchor.constraint(equalTo: topAnchor, constant: 6), bar.bottomAnchor.constraint(equalTo: bottomAnchor),
      bar.heightAnchor.constraint(greaterThanOrEqualToConstant: 44), preferredHeight, trashWidth,
      identity.leadingAnchor.constraint(equalTo: profile.leadingAnchor, constant: 8),
      identity.trailingAnchor.constraint(equalTo: profile.trailingAnchor, constant: -8),
      identity.centerYAnchor.constraint(equalTo: profile.centerYAnchor),
      identity.topAnchor.constraint(greaterThanOrEqualTo: profile.topAnchor, constant: 2),
      name.heightAnchor.constraint(lessThanOrEqualTo: profile.heightAnchor, constant: -12),
      avatar.widthAnchor.constraint(equalToConstant: 28), avatar.heightAnchor.constraint(equalToConstant: 28),
      warningDot.widthAnchor.constraint(equalToConstant: 8), warningDot.heightAnchor.constraint(equalToConstant: 8),
      warningDot.trailingAnchor.constraint(equalTo: avatar.trailingAnchor),
      warningDot.bottomAnchor.constraint(equalTo: avatar.bottomAnchor)
    ])
    sizeToText()
    // The footer gets a new text size after the sidebar has filled it, so it fits itself again when its own arrives.
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (footer: SidebarFooter, _) in footer.sizeToText() }
  }
  required init?(coder: NSCoder) { nil }

  /// The name gets a second line at accessibility sizes, and the trash glyph stops growing there at the size of
  /// the page rows' + glyph, so it stays inside its 44 pt box. Below them both stay as they were.
  private func sizeToText() {
    let category = traitCollection.preferredContentSizeCategory
    let large = category.isAccessibilityCategory
    name.numberOfLines = large ? 2 : 1
    let capped = UITraitCollection(preferredContentSizeCategory: category > .accessibilityMedium ? .accessibilityMedium : category)
    let glyph = UIImage.SymbolConfiguration(font: .preferredFont(forTextStyle: .footnote, compatibleWith: capped))
    trash.setImage(UIImage(systemName: "trash", withConfiguration: large ? glyph : nil), for: .normal)
  }

  func configure(_ row: SidebarRow, trashRow: SidebarRow?) {
    name.text = row.title
    sizeToText()
    profile.accessibilityLabel = [row.title, row.actions.first?.title, row.warning].compactMap { $0 }.joined(separator: ", ")
    profile.toolTip = row.warning
    warningDot.isHidden = row.warning == nil
    if row.warning == nil {
      avatar.mask = nil
    } else {
      // The 8 pt dot sits in the avatar's bottom trailing corner, with a 2 pt gap around it.
      let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
      cutout.image = UIGraphicsImageRenderer(size: cutout.bounds.size).image { context in
        UIColor.black.setFill()
        context.fill(cutout.bounds)
        UIBezierPath(ovalIn: CGRect(x: rtl ? -2 : 18, y: 18, width: 12, height: 12)).fill(with: .clear, alpha: 1)
      }
      avatar.mask = cutout
    }
    let words = row.title.split(whereSeparator: { $0.isWhitespace })
    initials.text = [words.first?.first, words.count > 1 ? words.last?.first : nil].compactMap { $0 }.map(String.init).joined().uppercased()
    let url = row.icon.flatMap(URL.init(string:))
    if url != imageURL {
      imageTask?.cancel()
      imageURL = url
      avatar.image = nil
      initials.isHidden = false
      if let url, SidebarIcon.isInlineImage(url) {
        imageTask = Task { [weak self] in
          guard let image = await SidebarIconCache.shared.image(at: url), !Task.isCancelled else { return }
          self?.avatar.image = image
          self?.initials.isHidden = true
        }
      }
    }
    let symbols = [
      "account": "person", "offline": "arrow.down.to.line", "administration": "exclamationmark.triangle.fill",
      "newSpace": "plus", "logout": "rectangle.portrait.and.arrow.right",
    ]
    func item(_ action: ShellAction) -> UIAction {
      let warning = action.id == "administration"
      let subtitle = warning ? row.warning : action.id == "logout" ? row.note : nil
      var image = symbols[action.id].flatMap { UIImage(systemName: $0) }
      if warning { image = image?.withTintColor(.systemOrange, renderingMode: .alwaysOriginal) }
      return UIAction(title: action.title, subtitle: subtitle, image: image,
                      attributes: action.destructive == true ? .destructive : []) { [weak self] _ in self?.open(action.id) }
    }
    // A menu taller than the window scrolls and wraps long lines, so every line stays at every text size.
    let groups = Dictionary(grouping: row.actions, by: { $0.group ?? 0 })
    profile.menu = UIMenu(children: groups.keys.sorted().map { key in
      UIMenu(options: .displayInline, children: groups[key, default: []].map(item))
    })
    trash.isHidden = trashRow == nil
    trash.accessibilityLabel = trashRow?.title
  }

  func highlight(selection: String, keyboard: String?) {
    trash.tintColor = selection == "trash" ? .label : .secondaryLabel
    trash.isSelected = selection == "trash"
    for button in [profile, trash] {
      button.layer.cornerRadius = 8
      button.layer.borderWidth = keyboard == button.accessibilityIdentifier ? 2 : 0
      button.layer.borderColor = tintColor.cgColor
    }
  }

  func showMenu() { profile.performPrimaryAction() }
}
