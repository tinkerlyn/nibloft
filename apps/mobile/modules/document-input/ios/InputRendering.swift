import UIKit

struct InputAppearance: Decodable {
  struct Typography: Decodable {
    var size: CGFloat
    var lineHeight: CGFloat
    var weight: String
    var textStyle: String

    var metrics: UIFontMetrics { UIFontMetrics(forTextStyle: [
      "body": .body, "title1": .title1, "title2": .title2, "title3": .title3, "subheadline": .subheadline,
    ][textStyle] ?? .body) }
  }
  struct Palette: Decodable {
    var text: String
    var background: String
  }

  var body: Typography
  var heading1: Typography
  var heading2: Typography
  var heading3: Typography
  var code: Typography
  var label: String
  var secondary: String
  var done: String
  var tint: String
  var fill: String
  var separator: String
  var cardRadius: CGFloat
  var cardPadding: CGFloat
  var indent: CGFloat
  var paragraphSpacing: CGFloat
  var palette: [String: Palette]
}

private extension UIColor {
  convenience init?(hex: String) {
    guard hex.first == "#" else { return nil }
    let digits = hex.dropFirst()
    guard digits.count == 6, let value = Int(digits, radix: 16) else { return nil }
    self.init(red: CGFloat(value >> 16) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
  }
}

struct InputRenderer {
  let appearance: InputAppearance?
  let traits: UITraitCollection
  let width: CGFloat

  var label: UIColor { color(appearance?.label, fallback: .label) }
  var secondary: UIColor { color(appearance?.secondary, fallback: .secondaryLabel) }
  var tint: UIColor { color(appearance?.tint, fallback: .tintColor) }
  var indent: CGFloat { appearance?.indent ?? 16 }

  func color(_ string: String?, fallback: UIColor) -> UIColor {
    string.flatMap(UIColor.init(hex:)) ?? fallback
  }

  private func type(_ block: InputBlock) -> InputAppearance.Typography? {
    switch block.kind {
    case .heading1: return appearance?.heading1
    case .heading2: return appearance?.heading2
    case .heading3: return appearance?.heading3
    default: return appearance?.body
    }
  }

  func font(_ type: InputAppearance.Typography?, marks: [InputMark] = []) -> UIFont {
    let code = marks.contains(where: { $0.type == .code })
    let token = code ? appearance?.code : type
    let size = token?.size ?? 17
    let weight: UIFont.Weight
    if marks.contains(where: { $0.type == .bold }) || type?.weight == "700" { weight = .bold }
    else if type?.weight == "600" { weight = .semibold }
    else { weight = .regular }
    var font = code ? UIFont.monospacedSystemFont(ofSize: size, weight: weight) : UIFont.systemFont(ofSize: size, weight: weight)
    if marks.contains(where: { $0.type == .italic }),
       let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
      font = UIFont(descriptor: descriptor, size: size)
    }
    return (token?.metrics ?? UIFontMetrics(forTextStyle: .body)).scaledFont(for: font, compatibleWith: traits)
  }

  func leading(_ block: InputBlock) -> CGFloat {
    let markerWidth = max(34, font(type(block)).pointSize * 2)
    if block.kind.list { return markerWidth + indent * CGFloat(block.depth ?? 0) }
    return block.kind == .quote ? indent : 0
  }

  func attributes(_ block: InputBlock, marks: [InputMark] = []) -> [NSAttributedString.Key: Any] {
    let token = type(block)
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = (token?.metrics ?? UIFontMetrics(forTextStyle: .body)).scaledValue(for: token?.lineHeight ?? 29, compatibleWith: traits)
    paragraph.paragraphSpacing = appearance?.paragraphSpacing ?? 4
    paragraph.firstLineHeadIndent = leading(block)
    paragraph.headIndent = leading(block)
    var result: [NSAttributedString.Key: Any] = [
      .font: font(token, marks: marks),
      .foregroundColor: block.checked == true ? color(appearance?.done, fallback: secondary) : block.kind == .quote ? secondary : label,
      .paragraphStyle: paragraph,
    ]
    for mark in marks {
      switch mark.type {
      case .bold, .italic: break
      case .underline: result[.underlineStyle] = NSUnderlineStyle.single.rawValue
      case .strike: result[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
      case .code: result[.backgroundColor] = color(appearance?.fill, fallback: .secondarySystemFill)
      case .link:
        if let href = mark.href, let url = URL(string: href), ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
          result[.link] = url
        }
        result[.foregroundColor] = tint
        result[.underlineStyle] = NSUnderlineStyle.single.rawValue
      case .color:
        result[.foregroundColor] = color(appearance?.palette[mark.color ?? ""]?.text ?? mark.color, fallback: label)
      case .highlight:
        result[.backgroundColor] = color(appearance?.palette[mark.color ?? ""]?.background ?? mark.color, fallback: .systemYellow.withAlphaComponent(0.28))
      }
    }
    return result
  }

  func runs(_ runs: [InputRun], in block: InputBlock) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    for run in runs {
      result.append(NSAttributedString(string: run.text, attributes: attributes(block, marks: run.marks ?? [])))
    }
    return result
  }

  func blocks(_ blocks: ArraySlice<InputBlock>, trailingSeparator: Bool) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    for (index, block) in blocks.enumerated() {
      if block.kind.atom {
        var attrs = attributes(block)
        attrs[.attachment] = attachment(block)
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

  private func attachment(_ block: InputBlock) -> NSTextAttachment {
    let attachment = NSTextAttachment()
    let availableWidth = max(1, width - 2)
    let padding = appearance?.cardPadding ?? 12
    let radius = appearance?.cardRadius ?? 12
    let title = block.label ?? "Unsupported block"
    let subtitle = "Edit this on the web"
    let regular = font(appearance?.body)
    let small = font(appearance?.code)
    let textX = padding + 25
    let cardHeight = ceil(regular.lineHeight + small.lineHeight + 2 * padding + 3)
    let size = CGSize(width: availableWidth, height: block.kind == .divider ? 14 : cardHeight)
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      if block.kind == .divider {
        color(appearance?.separator, fallback: .separator).setFill()
        UIBezierPath(rect: .init(x: 0, y: 7, width: availableWidth, height: 1)).fill()
        return
      }
      color(appearance?.fill, fallback: .secondarySystemFill).setFill()
      UIBezierPath(roundedRect: .init(origin: .zero, size: size), cornerRadius: radius).fill()
      UIImage(systemName: "square.dashed")?.withTintColor(secondary, renderingMode: .alwaysOriginal)
        .draw(in: .init(x: padding, y: padding + 2, width: 18, height: 18))
      let paragraph = NSMutableParagraphStyle()
      paragraph.lineBreakMode = .byTruncatingTail
      let lineWidth = max(1, availableWidth - textX - padding)
      (title as NSString).draw(with: CGRect(x: textX, y: padding, width: lineWidth, height: regular.lineHeight),
        options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: [.font: regular, .foregroundColor: label, .paragraphStyle: paragraph], context: nil)
      (subtitle as NSString).draw(with: CGRect(x: textX, y: padding + regular.lineHeight + 3, width: lineWidth, height: small.lineHeight),
        options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: [.font: small, .foregroundColor: secondary, .paragraphStyle: paragraph], context: nil)
    }
    attachment.image = image
    attachment.bounds = CGRect(x: 0, y: 0, width: size.width, height: size.height)
    attachment.accessibilityLabel = block.kind == .divider ? "Divider" : "\(title). \(subtitle)."
    return attachment
  }
}
