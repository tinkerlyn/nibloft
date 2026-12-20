import GameController
import ImageIO
import UIKit

/// The icon picker: a search field, a random choice, removing the icon, and emojis in sections
/// (recently used, then Unicode's groups, or the search results). With the server's custom icon library, a
/// segmented control switches to its images. JavaScript owns the data and the search; this view draws what it
/// is given and reports what the person does.
final class IconPopoverController: PopoverContentController, UICollectionViewDataSource, UICollectionViewDelegate, UITextFieldDelegate {
  private var icons: IconsConfiguration
  private var chosen = false
  private let search = UISearchTextField()
  private let tabControl = UISegmentedControl()
  private let randomButton = UIButton(configuration: .plain())
  private let removeButton = UIButton(configuration: .plain())
  private let message = UILabel()
  private lazy var grid = UICollectionView(frame: .zero, collectionViewLayout: makeLayout())
  /// Custom icon cells shown without their image, reported together once a scroll settles.
  private var needed: [String] = []
  private var needScheduled = false

  init(_ configuration: PopoverConfiguration) {
    icons = configuration.icons!
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { nil }

  /// The side of one emoji cell: 44 points at the default text size, larger with larger text.
  private var cellSide: CGFloat {
    min(96, max(44, UIFontMetrics(forTextStyle: .title1).scaledValue(for: 44, compatibleWith: traitCollection)))
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    search.placeholder = icons.searchPrompt
    search.accessibilityLabel = icons.searchPrompt
    search.returnKeyType = .done
    search.autocorrectionType = .no
    search.autocapitalizationType = .none
    search.clearButtonMode = .whileEditing
    search.delegate = self
    search.addTarget(self, action: #selector(searched), for: .editingChanged)

    var random = UIButton.Configuration.plain()
    random.image = UIImage(systemName: "shuffle", withConfiguration: UIImage.SymbolConfiguration(textStyle: .body))
    randomButton.configuration = random
    randomButton.accessibilityLabel = icons.random
    randomButton.toolTip = icons.random
    randomButton.isPointerInteractionEnabled = true
    randomButton.addAction(UIAction { [weak self] _ in self?.pickRandom() }, for: .primaryActionTriggered)

    var remove = UIButton.Configuration.plain()
    remove.baseForegroundColor = .systemRed
    remove.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var attributes = incoming
      attributes.font = UIFont.preferredFont(forTextStyle: .body)
      return attributes
    }
    remove.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
    removeButton.configuration = remove
    removeButton.titleLabel?.adjustsFontForContentSizeCategory = true
    removeButton.isPointerInteractionEnabled = true
    removeButton.addAction(UIAction { [weak self] _ in self?.pickRemove() }, for: .primaryActionTriggered)

    tabControl.addAction(UIAction { [weak self] _ in self?.switchTab() }, for: .valueChanged)
    // The spacer beside it takes the free width.
    tabControl.setContentHuggingPriority(.required, for: .horizontal)

    let searchRow = UIStackView(arrangedSubviews: [search, randomButton])
    searchRow.spacing = 4
    searchRow.alignment = .center
    let removeRow = UIStackView(arrangedSubviews: [tabControl, UIView(), removeButton])
    removeRow.alignment = .center
    let header = UIStackView(arrangedSubviews: [removeRow, searchRow])
    header.axis = .vertical
    header.spacing = 4
    header.translatesAutoresizingMaskIntoConstraints = false
    header.isLayoutMarginsRelativeArrangement = true
    header.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 12)
    view.addSubview(header)

    grid.backgroundColor = .clear
    grid.dataSource = self
    grid.delegate = self
    grid.keyboardDismissMode = .onDrag
    grid.allowsFocus = true
    grid.register(EmojiCell.self, forCellWithReuseIdentifier: EmojiCell.reuse)
    grid.register(IconSectionHeader.self, forSupplementaryViewOfKind: UICollectionView.elementKindSectionHeader, withReuseIdentifier: IconSectionHeader.reuse)
    grid.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(grid)

    message.font = .preferredFont(forTextStyle: .body)
    message.adjustsFontForContentSizeCategory = true
    message.textColor = .secondaryLabel
    message.textAlignment = .center
    message.numberOfLines = 0

    NSLayoutConstraint.activate([
      header.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      header.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      header.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      randomButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 44),
      randomButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
      removeButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
      search.heightAnchor.constraint(greaterThanOrEqualToConstant: 36),
      grid.topAnchor.constraint(equalTo: header.bottomAnchor),
      grid.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      grid.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      grid.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    ])

    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: IconPopoverController, _: UITraitCollection) in
      controller.grid.setCollectionViewLayout(controller.makeLayout(), animated: false)
      controller.resize()
    }
    apply()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    if navigationController != nil { view.backgroundColor = .systemBackground }
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // With a hardware keyboard the search takes focus, as on the web; on touch alone the keyboard would hide the grid.
    if GCKeyboard.coalesced != nil { search.becomeFirstResponder() }
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    // Leave no keyboard behind for the screen underneath.
    search.resignFirstResponder()
  }

  override var keyCommands: [UIKeyCommand]? {
    [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close))]
  }

  @objc private func close() { finish?() }

  override func update(_ configuration: PopoverConfiguration) {
    guard let next = configuration.icons, next != icons else { return }
    // An image arriving for a cell is not a new result: the grid stays where it is.
    let resultsChanged = next.sections.map { $0.items.map(\.id) } != icons.sections.map { $0.items.map(\.id) }
    icons = next
    guard isViewLoaded else { return }
    apply()
    if resultsChanged, grid.numberOfSections > 0, grid.numberOfItems(inSection: 0) > 0 {
      grid.scrollToItem(at: IndexPath(item: 0, section: 0), at: .top, animated: false)
    }
  }

  private func apply() {
    removeButton.configuration?.title = icons.remove
    removeButton.isHidden = icons.remove == nil
    applyTabs()
    removeButton.superview?.isHidden = icons.remove == nil && icons.tabs == nil
    search.placeholder = icons.searchPrompt
    search.accessibilityLabel = icons.searchPrompt
    randomButton.isHidden = icons.random == nil
    randomButton.accessibilityLabel = icons.random
    randomButton.toolTip = icons.random
    randomButton.isEnabled = icons.loading != true
    if let text = icons.message, icons.sections.allSatisfy({ $0.items.isEmpty }) {
      message.text = text
      grid.backgroundView = message
    } else {
      grid.backgroundView = nil
    }
    grid.reloadData()
    resize()
  }

  private func resize() {
    let side = cellSide
    // Eight columns at the default text size; fewer, larger cells as the text grows.
    let width = min(560, max(360, side * 8 + 32))
    preferredContentSize = CGSize(width: width, height: 520)
  }

  private func makeLayout() -> UICollectionViewCompositionalLayout {
    UICollectionViewCompositionalLayout { [weak self] index, environment in
      let side = self?.cellSide ?? 44
      let item = NSCollectionLayoutItem(layoutSize: NSCollectionLayoutSize(widthDimension: .absolute(side), heightDimension: .absolute(side)))
      let available = environment.container.effectiveContentSize.width - 24
      let columns = max(1, Int(available / side))
      let group = NSCollectionLayoutGroup.horizontal(
        layoutSize: NSCollectionLayoutSize(widthDimension: .absolute(side * CGFloat(columns)), heightDimension: .absolute(side)),
        repeatingSubitem: item,
        count: columns
      )
      let section = NSCollectionLayoutSection(group: group)
      section.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 12, bottom: 12, trailing: 12)
      let header = NSCollectionLayoutBoundarySupplementaryItem(
        layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(32)),
        elementKind: UICollectionView.elementKindSectionHeader,
        alignment: .top
      )
      header.pinToVisibleBounds = true
      let sections = self?.icons.sections ?? []
      if sections.indices.contains(index), let title = sections[index].title, !title.isEmpty {
        section.boundarySupplementaryItems = [header]
      } else {
        section.contentInsets.top = 8
      }
      return section
    }
  }

  private func applyTabs() {
    let tabs = icons.tabs ?? []
    tabControl.isHidden = tabs.isEmpty
    let titles = (0..<tabControl.numberOfSegments).map { tabControl.titleForSegment(at: $0) }
    if titles != tabs.map(\.title) {
      tabControl.removeAllSegments()
      for (index, tab) in tabs.enumerated() { tabControl.insertSegment(withTitle: tab.title, at: index, animated: false) }
    }
    tabControl.selectedSegmentIndex = tabs.firstIndex { $0.id == icons.tab } ?? (tabs.isEmpty ? UISegmentedControl.noSegment : 0)
  }

  // MARK: Actions

  private func switchTab() {
    guard let tabs = icons.tabs, tabs.indices.contains(tabControl.selectedSegmentIndex) else { return }
    // Each tab searches its own names: start empty.
    search.text = ""
    send?(["type": "tab", "id": tabs[tabControl.selectedSegmentIndex].id])
  }

  @objc private func searched() {
    send?(["type": "query", "text": search.text ?? ""])
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    let typed = (search.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !typed.isEmpty, let first = icons.sections.first(where: { !$0.items.isEmpty })?.items.first {
      pick(first.id)
    } else {
      textField.resignFirstResponder()
    }
    return false
  }

  private func pick(_ id: String) {
    choose(["type": "select", "id": id, "selected": true])
  }

  private func pickRandom() {
    choose(["type": "random"])
  }

  private func pickRemove() {
    choose(["type": "remove"])
  }

  /// One choice per popover: a tap reaches both didSelect and the primary action, and a second finish would dismiss
  /// the sheet underneath.
  private func choose(_ event: [String: Any]) {
    guard !chosen else { return }
    chosen = true
    send?(event)
    finish?()
  }

  // MARK: Grid

  func numberOfSections(in collectionView: UICollectionView) -> Int { icons.sections.count }

  func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int { icons.sections[section].items.count }

  func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
    let cell = collectionView.dequeueReusableCell(withReuseIdentifier: EmojiCell.reuse, for: indexPath) as! EmojiCell
    cell.configure(icons.sections[indexPath.section].items[indexPath.item], side: cellSide)
    return cell
  }

  func collectionView(_ collectionView: UICollectionView, viewForSupplementaryElementOfKind kind: String, at indexPath: IndexPath) -> UICollectionReusableView {
    let header = collectionView.dequeueReusableSupplementaryView(ofKind: kind, withReuseIdentifier: IconSectionHeader.reuse, for: indexPath) as! IconSectionHeader
    header.configure(icons.sections[indexPath.section].title ?? "")
    return header
  }

  func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
    guard icons.sections.indices.contains(indexPath.section) else { return }
    let items = icons.sections[indexPath.section].items
    guard items.indices.contains(indexPath.item) else { return }
    let item = items[indexPath.item]
    guard item.custom == true, item.image == nil, !needed.contains(item.id) else { return }
    needed.append(item.id)
    guard !needScheduled else { return }
    needScheduled = true
    // One request for the cells a scroll brings into view, not one per cell.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
      guard let self else { return }
      self.needScheduled = false
      let ids = self.needed
      self.needed.removeAll()
      if !ids.isEmpty { self.send?(["type": "need", "ids": ids]) }
    }
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    collectionView.deselectItem(at: indexPath, animated: false)
    pick(icons.sections[indexPath.section].items[indexPath.item].id)
  }

  func collectionView(_ collectionView: UICollectionView, performPrimaryActionForItemAt indexPath: IndexPath) {
    pick(icons.sections[indexPath.section].items[indexPath.item].id)
  }
}

private final class EmojiCell: UICollectionViewCell {
  static let reuse = "emoji"
  private let glyph = UILabel()
  private let picture = UIImageView()
  private var pictureURL: URL?
  private let tip = UIToolTipInteraction()

  override init(frame: CGRect) {
    super.init(frame: frame)
    glyph.textAlignment = .center
    glyph.isAccessibilityElement = false
    glyph.translatesAutoresizingMaskIntoConstraints = false
    contentView.addSubview(glyph)
    picture.contentMode = .scaleAspectFit
    picture.tintColor = .tertiaryLabel
    picture.layer.cornerRadius = 4
    picture.clipsToBounds = true
    picture.isAccessibilityElement = false
    picture.translatesAutoresizingMaskIntoConstraints = false
    contentView.addSubview(picture)
    NSLayoutConstraint.activate([
      glyph.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
      glyph.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
      picture.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
      picture.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
      picture.widthAnchor.constraint(equalTo: contentView.widthAnchor, multiplier: 0.64),
      picture.heightAnchor.constraint(equalTo: picture.widthAnchor)
    ])
    isAccessibilityElement = true
    accessibilityTraits = .button
    var background = UIBackgroundConfiguration.listCell()
    background.cornerRadius = 8
    backgroundConfiguration = background
    focusEffect = UIFocusHaloEffect()
    addInteraction(tip)
  }

  required init?(coder: NSCoder) { nil }

  override func updateConfiguration(using state: UICellConfigurationState) {
    var background = UIBackgroundConfiguration.listCell().updated(for: state)
    background.cornerRadius = 8
    background.backgroundColor = state.isHighlighted || state.isSelected ? .tertiarySystemFill : .clear
    backgroundConfiguration = background
  }

  func configure(_ item: IconItem, side: CGFloat) {
    accessibilityLabel = item.label
    tip.defaultToolTip = item.label
    let custom = item.custom == true
    glyph.isHidden = custom
    picture.isHidden = !custom
    guard custom else {
      pictureURL = nil
      glyph.font = .systemFont(ofSize: side * 0.62)
      glyph.text = item.id
      return
    }
    glyph.text = nil
    let url = item.image.flatMap(URL.init(string:)).flatMap { $0.isFileURL ? $0 : nil }
    pictureURL = url
    let pixels = side * 0.64 * traitCollection.displayScale
    if let url, let image = IconImages.cached(url, pixels: pixels) {
      picture.image = image
      return
    }
    // Until the image is on this device: a picture placeholder.
    picture.image = UIImage(systemName: "photo")
    guard let url else { return }
    IconImages.load(url, pixels: pixels) { [weak self] image in
      guard let self, self.pictureURL == url, let image else { return }
      self.picture.image = image
    }
  }
}

/// A group's name. VoiceOver announces it as a heading, so rotor heading navigation jumps between groups.
private final class IconSectionHeader: UICollectionReusableView {
  static let reuse = "iconSection"
  private let label = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    // Pinned headers stay readable over the emojis scrolling beneath them.
    backgroundColor = .clear
    let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
    blur.translatesAutoresizingMaskIntoConstraints = false
    addSubview(blur)
    label.font = .preferredFont(forTextStyle: .footnote)
    label.adjustsFontForContentSizeCategory = true
    label.textColor = .secondaryLabel
    label.numberOfLines = 0
    label.translatesAutoresizingMaskIntoConstraints = false
    addSubview(label)
    NSLayoutConstraint.activate([
      blur.topAnchor.constraint(equalTo: topAnchor),
      blur.bottomAnchor.constraint(equalTo: bottomAnchor),
      blur.leadingAnchor.constraint(equalTo: leadingAnchor),
      blur.trailingAnchor.constraint(equalTo: trailingAnchor),
      label.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -4),
      label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
      label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16)
    ])
    isAccessibilityElement = true
    accessibilityTraits = .header
  }

  required init?(coder: NSCoder) { nil }

  func configure(_ title: String) {
    label.text = title
    accessibilityLabel = title
  }
}

/// Thumbnails of cached custom icon images, decoded off the main thread. Only local files are read.
private enum IconImages {
  private static let images = NSCache<NSString, UIImage>()
  private static let queue = DispatchQueue(label: "nibloft.popover.icons", qos: .userInitiated)

  private static func key(_ url: URL, _ pixels: CGFloat) -> NSString { "\(Int(pixels.rounded()))|\(url.path)" as NSString }

  static func cached(_ url: URL, pixels: CGFloat) -> UIImage? { images.object(forKey: key(url, pixels)) }

  static func load(_ url: URL, pixels: CGFloat, done: @escaping (UIImage?) -> Void) {
    let cacheKey = key(url, pixels)
    queue.async {
      let options = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: max(1, pixels),
      ] as CFDictionary
      let image = url.isFileURL
        ? CGImageSourceCreateWithURL(url as CFURL, nil)
          .flatMap { CGImageSourceCreateThumbnailAtIndex($0, 0, options) }
          .map { UIImage(cgImage: $0) }
        : nil
      if let image { images.setObject(image, forKey: cacheKey) }
      DispatchQueue.main.async { done(image) }
    }
  }
}
