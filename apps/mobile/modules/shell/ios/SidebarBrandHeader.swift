import UIKit

struct SidebarBrand: Decodable, Equatable {
  let name: String
  let icon: String?
  let fallbackIcon: String?
  let credit: String?
}

final class SidebarBrandHeader: UIStackView {
  private enum Layout {
    static let markSize: CGFloat = 40
    static let spacing: CGFloat = 12
    static let margins = NSDirectionalEdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 12)
  }

  private let mark = UIImageView()
  private let name = UILabel()
  private let credit = UILabel()
  private var imageTask: Task<Void, Never>?

  override init(frame: CGRect) {
    super.init(frame: frame)
    alignment = .center
    spacing = Layout.spacing
    isLayoutMarginsRelativeArrangement = true
    directionalLayoutMargins = Layout.margins
    isAccessibilityElement = true
    accessibilityTraits = [.header, .staticText]
    accessibilityIdentifier = "sidebar-brand"
    mark.contentMode = .scaleAspectFit
    name.font = .preferredFont(forTextStyle: .title2)
    name.adjustsFontForContentSizeCategory = true
    name.numberOfLines = 2
    credit.font = .preferredFont(forTextStyle: .caption1)
    credit.adjustsFontForContentSizeCategory = true
    credit.textColor = .secondaryLabel
    credit.numberOfLines = 2
    let labels = UIStackView(arrangedSubviews: [name, credit])
    labels.axis = .vertical
    addArrangedSubview(mark)
    addArrangedSubview(labels)
    let size = Layout.markSize
    let markHeight = mark.heightAnchor.constraint(equalToConstant: size)
    markHeight.priority = .defaultHigh
    NSLayoutConstraint.activate([mark.widthAnchor.constraint(equalToConstant: size), markHeight])
  }

  required init(coder: NSCoder) { fatalError("Programmatic header") }

  func configure(_ brand: SidebarBrand?) {
    isHidden = brand == nil
    imageTask?.cancel()
    guard let brand else { return }
    name.text = brand.name
    credit.text = brand.credit
    credit.isHidden = brand.credit == nil
    accessibilityLabel = [brand.name, brand.credit].compactMap { $0 }.joined(separator: ", ")
    mark.image = UIImage(systemName: "pencil.tip")
    imageTask = Task { [weak self] in
      let paths = brand.icon == brand.fallbackIcon ? [brand.icon] : [brand.icon, brand.fallbackIcon]
      for url in paths.compactMap({ $0.flatMap(URL.init(string:)) }) {
        let image = await SidebarIconCache.shared.image(at: url)
        guard !Task.isCancelled else { return }
        if let image {
          self?.mark.image = image
          return
        }
      }
    }
  }
}
