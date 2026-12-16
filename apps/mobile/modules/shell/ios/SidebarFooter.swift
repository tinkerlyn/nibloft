import UIKit

/// A single menu stays reachable while the shortcut grid and page tree scroll independently.
final class SidebarFooter: UIView {
  private let profile = UIButton(type: .custom)
  let trash = UIButton(type: .system)
  private let avatar = UIImageView()
  private let initials = UILabel()
  private let name = UILabel()
  private let labels = UIStackView()
  private let brand = UIStackView()
  private let brandName = UILabel()
  private let mark = UIImageView()
  private var markTask: Task<Void, Never>?
  private var markURL: URL?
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
    mark.contentMode = .scaleAspectFit
    mark.tintColor = .secondaryLabel
    // A hidden arranged subview temporarily has zero width or height.
    let markSize = [mark.widthAnchor.constraint(equalToConstant: 14), mark.heightAnchor.constraint(equalToConstant: 14)]
    markSize.forEach { $0.priority = UILayoutPriority(999) }
    NSLayoutConstraint.activate(markSize)
    mark.clipsToBounds = true
    mark.layer.cornerRadius = 3
    mark.layer.borderWidth = 0.5
    mark.layer.borderColor = UIColor.white.withAlphaComponent(0.18).cgColor
    brandName.textColor = .secondaryLabel
    brandName.font = .preferredFont(forTextStyle: .caption1)
    brandName.adjustsFontForContentSizeCategory = true
    brandName.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    brand.addArrangedSubview(mark)
    brand.addArrangedSubview(brandName)
    brand.alignment = .center
    brand.spacing = 4
    labels.addArrangedSubview(name)
    labels.addArrangedSubview(brand)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (footer: SidebarFooter, _) in
      footer.layoutBrand()
    }
    let identity = UIStackView(arrangedSubviews: [avatar, labels, chevrons])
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

  // Keep the 44 pt account target. At larger sizes give the name the full line
  // and keep the instance name available in the menu and to VoiceOver.
  private func layoutBrand() {
    let category = traitCollection.preferredContentSizeCategory
    let inline = category.isAccessibilityCategory || category > .extraLarge
    labels.axis = inline ? .horizontal : .vertical
    labels.alignment = inline ? .center : .fill
    labels.spacing = inline ? 6 : 0
    brandName.isHidden = inline
  }

  private func configureBrand(_ row: SidebarRow) {
    brand.isHidden = row.brandName == nil
    brandName.text = row.brandName
    layoutBrand()
    let url = row.brandIcon.flatMap(URL.init(string:))
    guard url != markURL || mark.image == nil else { return }
    markURL = url
    markTask?.cancel()
    mark.image = UIImage(systemName: "pencil.tip")
    guard let url else { return }
    markTask = Task { [weak self] in
      guard let image = await SidebarIconCache.shared.image(at: url), !Task.isCancelled else { return }
      self?.mark.image = image
    }
  }

  func configure(_ row: SidebarRow, trashRow: SidebarRow?) {
    name.text = row.title
    configureBrand(row)
    profile.accessibilityLabel = [row.title, row.actions.first?.title, row.brandName].compactMap { $0 }.joined(separator: ", ")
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
      "account": "person", "offline": "arrow.down.to.line", "gallery": "rectangle.grid.2x2",
      "newSpace": "plus", "logout": "rectangle.portrait.and.arrow.right",
    ]
    let groups = Dictionary(grouping: row.actions, by: { $0.group ?? 0 })
    let menuTitle = [row.brandName, row.brandCredit].compactMap { $0 }.joined(separator: " · ")
    profile.menu = UIMenu(title: menuTitle, children: groups.keys.sorted().map { key in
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
