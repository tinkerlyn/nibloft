import UIKit

// What a code block looks like, and the keyboard in one.

extension InputRenderer {
  var codePadding: CGFloat { appearance?.codePadding ?? 16 }

  /// The read view's font for code.
  var codeFont: UIFont {
    let size = appearance?.code.size ?? 15
    let font = UIFont(name: "Menlo-Regular", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular)
    return (appearance?.code.metrics ?? UIFontMetrics(forTextStyle: .subheadline)).scaledFont(for: font, compatibleWith: traits)
  }

  /// What the box takes above the first line of code, which is the line with the language, and below the last one. Nothing
  /// for any other block.
  func codeInsets(_ block: InputBlock) -> (top: CGFloat, bottom: CGFloat) {
    guard block.kind == .codeBlock else { return (0, 0) }
    return ((appearance?.codeLanguageTop ?? 8) + ceil(lineHeight(appearance?.caption)) + (appearance?.codeTop ?? 4), codePadding)
  }

  // Each line of code is a paragraph of the text view's: TextKit lays a paragraph out whole at every key, and one of a
  // thousand lines takes it half a second. The first line makes room for the upper edge of the box, the last one for the lower.

  /// A code block's text as the view holds it, at the same length.
  func code(_ block: InputBlock, trailingSeparator: Bool) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    result.append(runs(block.runs, in: block))
    if trailingSeparator { result.append(NSAttributedString(string: "\n", attributes: attributes(block))) }
    let whole = NSRange(location: 0, length: result.length)
    placeLines(in: whole, of: block, at: whole, of: result)
    return result
  }

  /// Styles the lines that an edit touched by where they are now. `whole`: the block with its separator.
  func placeLines(in edited: NSRange, of block: InputBlock, at whole: NSRange, of text: NSMutableAttributedString) {
    guard whole.length > 0, let only = attributes(block)[.paragraphStyle] as? NSParagraphStyle else { return }
    let string = text.mutableString
    // With the character behind it: after a line break put before the first line, that is not the first one any more.
    let touched = NSRange(location: edited.location, length: min(edited.length + 1, NSMaxRange(whole) - edited.location))
    let lines = NSIntersectionRange(string.paragraphRange(for: touched), whole)
    let first = string.paragraphRange(for: NSRange(location: whole.location, length: 0))
    let last = string.paragraphRange(for: NSRange(location: NSMaxRange(whole) - 1, length: 0))
    func style(_ range: NSRange) {
      let style = only.mutableCopy() as! NSMutableParagraphStyle
      if range != first { style.paragraphSpacingBefore = 0 }
      if range != last { style.paragraphSpacing = 0 }
      text.addAttribute(.paragraphStyle, value: style, range: range)
    }
    guard lines.length > 0 else { return }
    style(lines)
    for line in [first, last] where NSIntersectionRange(line, lines).length > 0 { style(line) }
  }

  /// Makes room for the box around the text of a code block.
  func inset(_ paragraph: NSMutableParagraphStyle, for block: InputBlock) {
    let insets = codeInsets(block)
    paragraph.paragraphSpacingBefore += insets.top
    paragraph.paragraphSpacing += insets.bottom
    paragraph.firstLineHeadIndent += codePadding
    paragraph.headIndent += codePadding
    paragraph.tailIndent -= codePadding
    // The read view has the system's tab stops, 28 points apart, from where the code starts. Large type needs wider ones.
    let step = max(28, ceil(("  " as NSString).size(withAttributes: [.font: codeFont]).width))
    let stops = stride(from: paragraph.headIndent + step, to: max(paragraph.headIndent + step * 2, width), by: step)
    paragraph.tabStops = stops.map { NSTextTab(textAlignment: .natural, location: $0) }
    paragraph.defaultTabInterval = step
  }
}

/// The box behind a code block, with its language above the code. Like a callout's, it covers the lines in the viewport.
final class CodeBox: UIView {
  private let language = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    layer.cornerCurve = .continuous
    addSubview(language)
  }

  required init?(coder: NSCoder) { fatalError("Code blocks are not archived") }

  /// Behind the text, and in front of the callouts around it. `starts`: the first line is in the viewport.
  func show(_ block: InputBlock, from top: CGFloat, to bottom: CGFloat, left: CGFloat, starts: Bool, renderer: InputRenderer) {
    let callouts = CGFloat(block.callouts?.count ?? 0)
    let leading = renderer.leading(block)
    layer.zPosition = callouts - 1_000
    layer.cornerRadius = renderer.appearance?.calloutRadius ?? 12
    backgroundColor = renderer.fill
    frame = CGRect(x: left + leading, y: top, width: max(1, renderer.width - leading - renderer.calloutPadding * callouts), height: max(1, bottom - top))
    language.isHidden = !starts
    language.text = block.label ?? renderer.labels["plainText"]
    language.font = renderer.font(renderer.appearance?.caption)
    language.textColor = renderer.secondary
    language.frame = CGRect(x: renderer.codePadding, y: renderer.appearance?.codeLanguageTop ?? 8,
                            width: max(1, bounds.width - renderer.codePadding * 2), height: ceil(renderer.lineHeight(renderer.appearance?.caption)))
  }
}

extension DocumentInputView {
  /// Code is typed as it is: nothing in it is corrected, completed, capitalized, or given typographic quotes and dashes.
  /// In a comment, the keyboard's Return says whether it sends.
  func refreshTraits() {
    guard !composing, let block = selection?.from.block, let index = coordinates.index(of: block) else { return }
    if comment, let sends = returnSends, sends != (input.returnKeyType == .send) {
      input.returnKeyType = sends ? .send : .default
      if input.isFirstResponder { input.reloadInputViews() }
    }
    let code = projection.blocks[index].kind == .codeBlock
    guard code != (input.autocorrectionType == .no) else { return }
    input.autocorrectionType = code ? .no : .default
    input.spellCheckingType = code ? .no : .default
    input.autocapitalizationType = code ? .none : .sentences
    input.smartQuotesType = code ? .no : .default
    input.smartDashesType = code ? .no : .default
    input.smartInsertDeleteType = code ? .no : .default
    input.inlinePredictionType = code ? .no : .default
    input.mathExpressionCompletionType = code ? .no : .default
    // The keyboard reads them as it opens, and when it is told to.
    if input.isFirstResponder { input.reloadInputViews() }
  }
}
