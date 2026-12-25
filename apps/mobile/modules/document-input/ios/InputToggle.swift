import UIKit

// Toggles: the arrow beside a title, and what opens and closes them. Which are open is kept in JavaScript, which sends the
// lines of an open one as blocks like any other.

extension InputRenderer {
  private var arrowSize: CGFloat { UIFontMetrics(forTextStyle: .body).scaledValue(for: appearance?.toggleArrow ?? 10, compatibleWith: traits) }

  /// The arrow's column, by which a toggle indents its title and its content. It grows with the arrow.
  var toggleIndent: CGFloat { max(appearance?.toggleIndent ?? 28, ceil(arrowSize * 1.5)) }

  /// What the toggles that `matches` accepts indent a block by.
  func toggleIndent(_ block: InputBlock, where matches: (InputToggle) -> Bool = { _ in true }) -> CGFloat {
    toggleIndent * CGFloat(block.toggles?.filter(matches).count ?? 0)
  }

  /// The read view's arrow: a filled triangle that points at the title, and down to what an open toggle shows. The symbol
  /// is drawn larger than the read view's character of the same size.
  func arrow(open: Bool) -> UIImage? {
    UIImage(systemName: open ? "arrowtriangle.down.fill" : "arrowtriangle.right.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: arrowSize * 0.77))
  }
  var arrowColor: UIColor { color(appearance?.toggleArrowColor, fallback: .tertiaryLabel) }
}

/// The arrow of a toggle, reused for whichever title comes into view. Its hit area is larger than the column it stands in.
final class DisclosureButton: UIButton {
  var ref = ""
  let arrow = UIImageView()

  override init(frame: CGRect) {
    super.init(frame: frame)
    arrow.contentMode = .center
    addSubview(arrow)
  }

  required init?(coder: NSCoder) { fatalError("Toggles are not archived") }
}

/// What an empty title shows. VoiceOver reads it as the arrow's name.
final class TitlePlaceholder: UILabel {}

extension DocumentInputView {
  /// Draws the arrow of a title, whose text starts at `textStart` and has its middle at `middle`.
  func layoutArrow(_ button: DisclosureButton, of block: InputBlock, textStart: CGFloat, middle: CGFloat, renderer: InputRenderer) {
    let open = block.toggle == .open
    button.ref = block.ref
    button.arrow.image = renderer.arrow(open: open)
    button.arrow.tintColor = renderer.arrowColor
    let name = block.plainText(0, block.length)
    button.accessibilityLabel = name.isEmpty ? labels["toggle"] : name
    button.accessibilityHint = labels[open ? "collapse" : "expand"]
    button.accessibilityExpandedStatus = open ? .expanded : .collapsed
    // As wide as a finger, over the margin on the left where there is one.
    let left = max(0, min(textStart - renderer.toggleIndent, textStart - 44))
    let height = max(44, ceil(renderer.font(of: block).lineHeight))
    button.frame = CGRect(x: left, y: middle - height / 2, width: max(44, textStart - left), height: height)
    button.arrow.frame = CGRect(x: textStart - renderer.toggleIndent - left, y: 0, width: renderer.toggleIndent, height: height)
  }

  /// The arrow drawn for a title, for the scripted check.
  func arrow(_ ref: String) -> DisclosureButton? { checkbox(ref) as? DisclosureButton }

  /// Opens or closes the toggle with this title, also on a page that nobody may edit.
  func disclose(_ ref: String, attempts: Int = 40) {
    if composing { finishComposition() }
    // What was typed just before goes to its line first, which may be one that is put away now.
    guard idle || attempts == 0 else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.disclose(ref, attempts: attempts - 1) }
      return
    }
    guard let index = coordinates.index(of: ref), let state = projection.blocks[index].toggle else { return }
    if state == .open { leaveContents(of: index) }
    emit(NativeEvent(type: "disclose", block: ref, open: state == .closed))
  }

  /// A caret or a selection in what the toggle holds goes to the end of its title before that closes.
  private func leaveContents(of title: Int) {
    let blocks = projection.blocks
    let depth = blocks[title].toggles?.count ?? 0
    var end = title + 1
    while end < blocks.count, let toggles = blocks[end].toggles, toggles.count > depth || (toggles.count == depth && blocks[end].toggle == nil) { end += 1 }
    guard let selection, let from = coordinates.index(of: selection.from.block), let to = coordinates.index(of: selection.to.block),
          (title + 1..<end).contains(from) || (title + 1..<end).contains(to) else { return }
    input.selectedRange = NSRange(location: NSMaxRange(coordinates.entries[title].range), length: 0)
  }
}

/// Find on the page also looks in closed toggles: JavaScript opens them while its bar is up.
extension DocumentTextView {
  var findSession: DocumentFindSession? { findInteraction?.activeFindSession as? DocumentFindSession }

  override func findInteraction(_ interaction: UIFindInteraction, sessionFor view: UIView) -> UIFindSession? { DocumentFindSession(of: self) }

  override func findInteraction(_ interaction: UIFindInteraction, didBegin session: UIFindSession) {
    super.findInteraction(interaction, didBegin: session)
    owner?.find(true)
  }

  override func findInteraction(_ interaction: UIFindInteraction, didEnd session: UIFindSession) {
    super.findInteraction(interaction, didEnd: session)
    owner?.find(false)
  }
}

/// UIKit's session, which can repeat its last search. By itself it only forgets what it has found, and it keeps the places
/// of the other matches when text before them grows or shrinks: the next Replace would write over other text.
final class DocumentFindSession: UITextSearchingFindSession {
  private var last: (query: String, options: UITextSearchOptions?)?
  private var replacing = false
  private var replaced = false

  convenience init(of view: UITextView) { self.init(searchableObject: view) }

  override func performSearch(query: String, options: UITextSearchOptions?) {
    last = (query, options)
    super.performSearch(query: query, options: options)
  }

  override func performSingleReplacement(query: String, replacementString: String, options: UITextSearchOptions?) {
    replacing = true
    replaced = true
    super.performSingleReplacement(query: query, replacementString: replacementString, options: options)
    replacing = false
  }

  /// Whether Replace may write over this text: not if it is no longer what was searched for.
  func mayReplace(_ text: String) -> Bool {
    guard replacing, let last else { return true }
    if text.compare(last.query, options: last.options?.stringCompareOptions ?? .caseInsensitive) == .orderedSame { return true }
    replaced = false
    searchAgain(showing: true)
    return false
  }

  /// JavaScript has answered: a replacement is on the page now.
  func refreshReplaced() {
    guard replaced else { return }
    replaced = false
    searchAgain(showing: true)
  }

  func searchAgain(showing: Bool = false) {
    guard let last, !last.query.isEmpty else { return }
    invalidateFoundResults()
    performSearch(query: last.query, options: last.options)
    if showing { showNext() }
  }

  /// The matches arrive a moment after the search.
  private func showNext(attempts: Int = 20) {
    if resultCount > 0 { return highlightNextResult(in: .forward) }
    guard attempts > 0 else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.showNext(attempts: attempts - 1) }
  }
}

extension DocumentInputView {
  func find(_ active: Bool) {
    emit(NativeEvent(type: "find", block: active ? nil : selection?.from.block, active: active))
  }

  /// What Find has found stands elsewhere once blocks came or went. "Find Selection" searches before the toggles are open.
  func refreshFound() { input.findSession?.searchAgain() }
}
