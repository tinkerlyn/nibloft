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
    warningDot.layer.cornerRadius = 5
    warningDot.layer.borderWidth = 2
    warningDot.layer.borderColor = UIColor.systemBackground.cgColor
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
    trash.setImage(UIImage(systemName: "trash"), for: .normal)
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
      warningDot.widthAnchor.constraint(equalToConstant: 10), warningDot.heightAnchor.constraint(equalToConstant: 10),
      warningDot.trailingAnchor.constraint(equalTo: avatar.trailingAnchor, constant: 1),
      warningDot.bottomAnchor.constraint(equalTo: avatar.bottomAnchor, constant: 1)
    ])
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (footer: SidebarFooter, _) in
      footer.warningDot.layer.borderColor = UIColor.systemBackground.resolvedColor(with: footer.traitCollection).cgColor
    }
  }
  required init?(coder: NSCoder) { nil }

  func configure(_ row: SidebarRow, trashRow: SidebarRow?) {
    name.text = row.title
    let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    name.numberOfLines = large ? 2 : 1
    profile.accessibilityLabel = [row.title, row.actions.first?.title, row.warning].compactMap { $0 }.joined(separator: ", ")
    profile.toolTip = row.warning
    warningDot.isHidden = row.warning == nil
    warningDot.layer.borderColor = UIColor.systemBackground.resolvedColor(with: traitCollection).cgColor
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
      // At accessibility sizes every line counts: the version would push Sign out past the menu's edge.
      let subtitle = warning ? row.warning : action.id == "logout" && !large ? row.note : nil
      var image = symbols[action.id].flatMap { UIImage(systemName: $0) }
      if warning { image = image?.withTintColor(.systemOrange, renderingMode: .alwaysOriginal) }
      return UIAction(title: action.title, subtitle: subtitle, image: image,
                      attributes: action.destructive == true ? .destructive : []) { [weak self] _ in self?.open(action.id) }
    }
    if large {
      // One section without separators, so the menu fits in a window at the largest text size.
      profile.menu = UIMenu(children: row.actions.map(item))
    } else {
      let groups = Dictionary(grouping: row.actions, by: { $0.group ?? 0 })
      profile.menu = UIMenu(children: groups.keys.sorted().map { key in
        UIMenu(options: .displayInline, children: groups[key, default: []].map(item))
      })
    }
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
