import UIKit

struct InputAppearance: Decodable {
  struct Typography: Decodable {
    var size: CGFloat
    var lineHeight: CGFloat
    var weight: String
    var textStyle: String

    var metrics: UIFontMetrics { UIFontMetrics(forTextStyle: [
      "body": .body, "title1": .title1, "title2": .title2, "title3": .title3, "subheadline": .subheadline, "footnote": .footnote,
    ][textStyle] ?? .body) }
  }
  struct Palette: Decodable {
    var text: String
    var background: String
  }
  /// Space above each kind of block that follows another one.
  struct SpaceAbove: Decodable {
    var heading1: CGFloat
    var heading2: CGFloat
    var heading3: CGFloat
    var item: CGFloat
    var block: CGFloat
  }

  var body: Typography
  var heading1: Typography
  var heading2: Typography
  var heading3: Typography
  var code: Typography
  var caption: Typography
  var label: String
  var secondary: String
  var done: String
  var tint: String
  var fill: String
  var separator: String
  var checkbox: String
  var quoteBar: String
  var quoteText: String
  var inlineCode: String
  var linkUnderline: String
  var cardRadius: CGFloat
  var cardPadding: CGFloat
  var indent: CGFloat
  var quoteIndent: CGFloat
  var spaceAbove: SpaceAbove
  var palette: [String: Palette]
}

/// Every user-visible string, localized in JavaScript: Swift holds no text of its own.
struct InputLabels: Decodable {
  let values: [String: String]

  init(from decoder: Decoder) throws { values = try [String: String](from: decoder) }
  init() { values = [:] }

  subscript(_ key: String) -> String { values[key] ?? "" }
}

extension UIColor {
  /// "#rrggbb" or "rgba(r, g, b, a)", as the design tokens write colours.
  convenience init?(token: String) {
    if token.first == "#" {
      let digits = token.dropFirst()
      guard digits.count == 6, let value = Int(digits, radix: 16) else { return nil }
      self.init(red: CGFloat(value >> 16) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
      return
    }
    guard token.hasPrefix("rgba("), token.hasSuffix(")") else { return nil }
    let parts = token.dropFirst(5).dropLast().split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4 else { return nil }
    self.init(red: parts[0] / 255, green: parts[1] / 255, blue: parts[2] / 255, alpha: parts[3])
  }
}

struct InputRenderer {
  let appearance: InputAppearance?
  let traits: UITraitCollection
  let width: CGFloat
  var labels = InputLabels()
  /// Called when a card's View button is tapped, with the card's block ref.
  var open: ((String) -> Void)?

  var label: UIColor { color(appearance?.label, fallback: .label) }
  var secondary: UIColor { color(appearance?.secondary, fallback: .secondaryLabel) }
  var tint: UIColor { color(appearance?.tint, fallback: .tintColor) }
  var checkbox: UIColor { color(appearance?.checkbox, fallback: .systemBlue) }
  var quoteBar: UIColor { color(appearance?.quoteBar, fallback: .separator) }
  var done: UIColor { color(appearance?.done, fallback: .tertiaryLabel) }
  var fill: UIColor { color(appearance?.fill, fallback: .secondarySystemFill) }
  var indent: CGFloat { appearance?.indent ?? 16 }
  var quoteIndent: CGFloat { appearance?.quoteIndent ?? 20 }
  var markerWidth: CGFloat { max(28, font(appearance?.body).pointSize * 1.6) }

  func color(_ string: String?, fallback: UIColor) -> UIColor {
    string.flatMap(UIColor.init(token:)) ?? fallback
  }

  func palette(_ name: String?, background: Bool = false) -> UIColor? {
    guard let name, let entry = appearance?.palette[name] else { return name.flatMap(UIColor.init(token:)) }
    return UIColor(token: background ? entry.background : entry.text)
  }

  private func type(_ block: InputBlock) -> InputAppearance.Typography? {
    switch block.kind {
    case .heading1: return appearance?.heading1
    case .heading2: return appearance?.heading2
    case .heading3: return appearance?.heading3
    default: return appearance?.body
    }
  }

  /// TextKit leaves it out above the Document's first block.
  private func spaceAbove(_ block: InputBlock) -> CGFloat {
    guard let space = appearance?.spaceAbove else { return 8 }
    switch block.kind {
    case .heading1: return space.heading1
    case .heading2: return space.heading2
    case .heading3: return space.heading3
    default: return block.kind.list ? space.item : space.block
    }
  }

  /// The font of a block's text before marks.
  func font(of block: InputBlock) -> UIFont { font(type(block)) }

  func font(_ type: InputAppearance.Typography?, marks: [InputMark] = []) -> UIFont {
    let code = marks.contains(where: { $0.type == .code })
    let token = code ? appearance?.code : type
    let size = token?.size ?? 17
    let weight: UIFont.Weight
    if marks.contains(where: { $0.type == .bold }) || type?.weight == "700" { weight = .bold }
    else if type?.weight == "600" { weight = .semibold }
    else if type?.weight == "500" { weight = .medium }
    else { weight = .regular }
    var font = code ? UIFont.monospacedSystemFont(ofSize: size, weight: weight) : UIFont.systemFont(ofSize: size, weight: weight)
    if marks.contains(where: { $0.type == .italic }),
       let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
      font = UIFont(descriptor: descriptor, size: size)
    }
    return (token?.metrics ?? UIFontMetrics(forTextStyle: .body)).scaledFont(for: font, compatibleWith: traits)
  }

  /// Where the text of a block starts: one step per enclosing quote, then the list marker column and its nesting.
  func leading(_ block: InputBlock) -> CGFloat {
    let quotes = quoteIndent * CGFloat(block.quote ?? 0)
    guard block.listIndented else { return quotes }
    return quotes + markerWidth + indent * CGFloat(block.depth ?? 0)
  }

  /// The colour of a block's text before marks: its own colour, a checked to-do's, or a quote's.
  func textColor(_ block: InputBlock) -> UIColor {
    if block.kind == .task && block.checked == true { return done }
    if let colour = palette(block.color) { return colour }
    return (block.quote ?? 0) > 0 ? color(appearance?.quoteText, fallback: secondary) : label
  }

  func attributes(_ block: InputBlock, marks: [InputMark] = []) -> [NSAttributedString.Key: Any] {
    let token = type(block)
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = (token?.metrics ?? UIFontMetrics(forTextStyle: .body)).scaledValue(for: token?.lineHeight ?? 29, compatibleWith: traits)
    paragraph.paragraphSpacingBefore = spaceAbove(block)
    paragraph.firstLineHeadIndent = leading(block)
    paragraph.headIndent = leading(block)
    paragraph.alignment = switch block.align {
    case .center: .center
    case .right: .right
    case .justify: .justified
    default: .natural
    }
    let base = textColor(block)
    var result: [NSAttributedString.Key: Any] = [.font: font(token, marks: marks), .foregroundColor: base, .paragraphStyle: paragraph]
    if block.kind == .task && block.checked == true {
      result[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
      result[.strikethroughColor] = base
    }
    for mark in marks {
      switch mark.type {
      case .bold, .italic: break
      case .underline: result[.underlineStyle] = NSUnderlineStyle.single.rawValue
      case .strike: result[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
      case .code:
        result[.backgroundColor] = fill
        if mark.color == nil, !marks.contains(where: { $0.type == .color }) {
          result[.foregroundColor] = color(appearance?.inlineCode, fallback: .systemPink)
        }
      case .link:
        if let href = mark.href, let url = URL(string: href) { result[.link] = url }
        if !marks.contains(where: { $0.type == .color }) { result[.foregroundColor] = tint }
        result[.underlineStyle] = NSUnderlineStyle.single.rawValue
        result[.underlineColor] = color(appearance?.linkUnderline, fallback: tint)
      case .color:
        result[.foregroundColor] = palette(mark.color) ?? label
      case .highlight:
        result[.backgroundColor] = palette(mark.color, background: true) ?? .systemYellow.withAlphaComponent(0.28)
      }
    }
    return result
  }

  func runs(_ runs: [InputRun], in block: InputBlock) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    for run in runs {
      var attrs = attributes(block, marks: run.marks ?? [])
      if let atom = run.atom { attrs[.attachment] = inlineAtom(atom, attributes: attrs) }
      result.append(NSAttributedString(string: run.text, attributes: attrs))
    }
    return result
  }

  func blocks(_ blocks: ArraySlice<InputBlock>, trailingSeparator: Bool) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    for (index, block) in blocks.enumerated() {
      if block.kind.atom {
        var attrs = attributes(block)
        attrs[.attachment] = block.kind == .divider ? divider() : CardAttachment(block: block, renderer: self)
        result.append(NSAttributedString(string: block.text, attributes: attrs))
      } else {
        result.append(runs(block.runs, in: block))
      }
      if index < blocks.count - 1 || trailingSeparator {
        result.append(NSAttributedString(string: "\n", attributes: attributes(block)))
      }
    }
    return result
  }

  /// A mention, date, page link, chip or equation: its label in a rounded box, one character wide in the text.
  private func inlineAtom(_ atom: InputAtom, attributes: [NSAttributedString.Key: Any]) -> NSTextAttachment {
    let font = attributes[.font] as? UIFont ?? self.font(appearance?.body)
    let opaque = atom.kind == .opaque
    let text = NSAttributedString(string: atom.label, attributes: [
      .font: font, .foregroundColor: opaque ? secondary : (attributes[.foregroundColor] as? UIColor ?? label),
    ])
    let padding: CGFloat = 4
    let textSize = text.size()
    let size = CGSize(width: ceil(textSize.width) + padding * 2, height: ceil(font.lineHeight))
    let background = fill
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      let box = UIBezierPath(roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5), cornerRadius: 4)
      if opaque {
        secondary.setStroke()
        box.setLineDash([3, 2], count: 2, phase: 0)
        box.stroke()
      } else {
        background.setFill()
        box.fill()
      }
      text.draw(at: CGPoint(x: padding, y: (size.height - textSize.height) / 2))
    }
    let attachment = NSTextAttachment(image: image)
    attachment.bounds = CGRect(x: 0, y: font.descender, width: size.width, height: size.height)
    attachment.accessibilityLabel = opaque ? "\(atom.label), \(labels["protected"])" : atom.label
    return attachment
  }

  private func divider() -> NSTextAttachment {
    let availableWidth = max(1, width - 2)
    let size = CGSize(width: availableWidth, height: 17)
    let rule = color(appearance?.separator, fallback: .separator)
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      rule.setFill()
      UIBezierPath(rect: .init(x: 0, y: 8, width: availableWidth, height: 1)).fill()
    }
    let attachment = NSTextAttachment(image: image)
    attachment.bounds = CGRect(origin: .zero, size: size)
    attachment.accessibilityLabel = labels["divider"]
    return attachment
  }
}

/// A block the input cannot edit, drawn as a card in its one character: icon, name, up to three lines and View.
/// The one character of a card: it only holds the card's place in the text. The card itself is a view the input lays over it
/// (UIKit loaded `NSTextAttachmentViewProvider` views for an editable TextKit 2 text view but never put them on screen).
final class CardAttachment: NSTextAttachment {
  let block: InputBlock

  init(block: InputBlock, renderer: InputRenderer) {
    self.block = block
    super.init(data: nil, ofType: nil)
    let size = CGSize(width: max(1, renderer.width - 2), height: CardView.height(block, renderer: renderer, width: max(1, renderer.width - 2)))
    image = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }
    bounds = CGRect(origin: .zero, size: size)
    accessibilityLabel = CardView.accessibilityText(block, labels: renderer.labels)
  }

  required init?(coder: NSCoder) { fatalError("Cards are not archived") }
}

final class CardView: UIView {
  let ref: String
  let block: InputBlock
  let button = UIButton(type: .system)
  private let open: ((String) -> Void)?

  static func accessibilityText(_ block: InputBlock, labels: InputLabels) -> String {
    let name = block.label ?? labels["unsupportedBlock"]
    let preview = block.preview?.split(separator: "\n").first.map(String.init)
    return [name, preview].compactMap { $0 }.joined(separator: ", ")
  }

  private static func lines(_ block: InputBlock) -> String {
    (block.preview ?? "").split(separator: "\n", omittingEmptySubsequences: false).prefix(3).joined(separator: "\n")
  }

  static func height(_ block: InputBlock, renderer: InputRenderer, width: CGFloat) -> CGFloat {
    let padding = renderer.appearance?.cardPadding ?? 12
    let title = renderer.font(renderer.appearance?.caption)
    let body = renderer.font(renderer.appearance?.body)
    let preview = lines(block)
    let previewHeight = preview.isEmpty ? 0 : min(
      ceil((preview as NSString).boundingRect(with: CGSize(width: max(1, width - padding * 2 - 32), height: .greatestFiniteMagnitude),
                                              options: [.usesLineFragmentOrigin], attributes: [.font: body], context: nil).height),
      ceil(body.lineHeight * 3))
    return ceil(max(44, title.lineHeight + (preview.isEmpty ? 0 : 2 + previewHeight)) + padding * 2)
  }

  init(block: InputBlock, renderer: InputRenderer) {
    ref = block.ref
    self.block = block
    open = renderer.open
    super.init(frame: .zero)
    let padding = renderer.appearance?.cardPadding ?? 12
    backgroundColor = renderer.fill
    layer.cornerRadius = renderer.appearance?.cardRadius ?? 12
    layer.cornerCurve = .continuous

    let icon = UIImageView(image: UIImage(systemName: block.icon ?? "square.dashed") ?? UIImage(systemName: "square.dashed"))
    icon.tintColor = renderer.secondary
    icon.contentMode = .scaleAspectFit
    let title = UILabel()
    title.text = block.label ?? renderer.labels["unsupportedBlock"]
    title.font = renderer.font(renderer.appearance?.caption)
    title.textColor = renderer.secondary
    let preview = UILabel()
    preview.text = Self.lines(block)
    preview.numberOfLines = 3
    preview.lineBreakMode = .byTruncatingTail
    preview.font = renderer.font(renderer.appearance?.body)
    preview.textColor = renderer.label
    button.setTitle(renderer.labels["view"], for: .normal)
    button.titleLabel?.font = renderer.font(renderer.appearance?.body)
    button.tintColor = renderer.tint
    button.accessibilityLabel = "\(renderer.labels["view"]), \(title.text ?? "")"
    button.addAction(UIAction { [weak self] _ in
      guard let self else { return }
      self.open?(self.ref)
    }, for: .touchUpInside)

    let text = UIStackView(arrangedSubviews: [title, preview])
    text.axis = .vertical
    text.spacing = 2
    for view in [icon, text, button] {
      view.translatesAutoresizingMaskIntoConstraints = false
      addSubview(view)
    }
    button.setContentHuggingPriority(.required, for: .horizontal)
    button.setContentCompressionResistancePriority(.required, for: .horizontal)
    NSLayoutConstraint.activate([
      icon.leadingAnchor.constraint(equalTo: leadingAnchor, constant: padding),
      icon.topAnchor.constraint(equalTo: topAnchor, constant: padding + 1),
      icon.widthAnchor.constraint(equalToConstant: 20),
      icon.heightAnchor.constraint(equalToConstant: 20),
      text.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 12),
      text.topAnchor.constraint(equalTo: topAnchor, constant: padding),
      text.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -padding),
      button.leadingAnchor.constraint(greaterThanOrEqualTo: text.trailingAnchor, constant: 8),
      button.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -padding),
      button.centerYAnchor.constraint(equalTo: centerYAnchor),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
    ])
    // VoiceOver: the card reads as its name and first line; its View button is a separate element.
    isAccessibilityElement = false
    accessibilityElements = [text, button]
    text.isAccessibilityElement = true
    text.accessibilityLabel = Self.accessibilityText(block, labels: renderer.labels)
    text.accessibilityHint = renderer.labels["cardHint"]
  }

  required init?(coder: NSCoder) { fatalError("Cards are not archived") }

}
