import UIKit

/// A single menu stays reachable while the shortcut grid and page tree scroll independently.
final class SidebarFooter: UIView {
  private let profile = UIButton(type: .custom)
  let trash = UIButton(type: .system)
  private let avatar = UIImageView()
  private let initials = UILabel()
  private let name = UILabel()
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
    name.font = .preferredFont(forTextStyle: .subheadline)
    name.adjustsFontForContentSizeCategory = true
    name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let identity = UIStackView(arrangedSubviews: [avatar, name, chevrons])
    identity.isUserInteractionEnabled = false
    identity.alignment = .center
    identity.spacing = 10
    identity.translatesAutoresizingMaskIntoConstraints = false
    profile.addSubview(identity)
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
      avatar.widthAnchor.constraint(equalToConstant: 28), avatar.heightAnchor.constraint(equalToConstant: 28)
    ])
  }
  required init?(coder: NSCoder) { nil }

  func configure(_ row: SidebarRow, trashRow: SidebarRow?) {
    name.text = row.title
    profile.accessibilityLabel = [row.title, row.actions.first?.title].compactMap { $0 }.joined(separator: ", ")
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
      "account": "person", "offline": "arrow.down.to.line",
      "newSpace": "plus", "logout": "rectangle.portrait.and.arrow.right",
    ]
    let groups = Dictionary(grouping: row.actions, by: { $0.group ?? 0 })
    profile.menu = UIMenu(children: groups.keys.sorted().map { key in
      UIMenu(options: .displayInline, children: groups[key, default: []].map { action in
        UIAction(title: action.title, subtitle: action.id == "logout" ? row.note : nil,
                 image: symbols[action.id].flatMap { UIImage(systemName: $0) },
                 attributes: action.destructive == true ? .destructive : []) { [weak self] _ in self?.open(action.id) }
      })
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
