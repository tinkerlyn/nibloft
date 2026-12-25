import UIKit

/// The colour behind a block just shown. It never takes a touch, and VoiceOver passes over it.
final class RevealHighlight: UIView {
  let ref: String
  /// The scroll offset the block was shown at: once it is another, the person has scrolled on.
  var offset: CGFloat = 0

  init(ref: String, color: UIColor) {
    self.ref = ref
    super.init(frame: .zero)
    backgroundColor = color.withAlphaComponent(0.28)
    layer.cornerRadius = 4
    layer.cornerCurve = .continuous
    isUserInteractionEnabled = false
    isAccessibilityElement = false
  }

  required init?(coder: NSCoder) { fatalError("Highlights are not archived") }
}

/// Showing a block: a search result, a task, an entry of the page's contents or a link leads to it.
extension DocumentInputView {
  /// How long the block stays coloured, and when its place is measured again meanwhile: a page that has just opened can
  /// still take changes, its width or its labels.
  private static var highlightTime: TimeInterval { 2.5 }
  private static var settling: [TimeInterval] { [0.1, 0.3, 0.7, 1.5] }

  /// Scrolls to a block and colours it for a moment. `refs` name it, the best first (`displayRefs` in places.ts): the
  /// first one on display is it. The selection stays where it is, unless VoiceOver needs it, and no keyboard opens.
  func show(_ refs: [String], attempts: Int = 40) {
    // A page that has just been mounted is laid out first.
    guard window != nil, bounds.height > 0, input.contentSize.height > 0 else {
      guard attempts > 0 else { return }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.show(refs, attempts: attempts - 1) }
      return
    }
    guard let ref = refs.first(where: { coordinates.index(of: $0) != nil }) else { return }
    for case let old as RevealHighlight in input.subviews { old.removeFromSuperview() }
    let highlight = RevealHighlight(ref: ref, color: renderer.tint)
    guard place(highlight, scrolling: true) else { return }
    if isCard(ref) { input.addSubview(highlight) } else { input.insertSubview(highlight, at: 0) }
    for delay in Self.settling {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self, weak highlight] in
        guard let self, let highlight, highlight.superview != nil else { return }
        let resting = !self.input.isTracking && !self.input.isDecelerating && abs(self.input.contentOffset.y - highlight.offset) < 1
        if !self.place(highlight, scrolling: resting) { highlight.removeFromSuperview() }
      }
    }
    if UIAccessibility.isReduceMotionEnabled {
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.highlightTime) { [weak highlight] in highlight?.removeFromSuperview() }
    } else {
      UIView.animate(withDuration: Self.highlightTime, delay: 0, options: [.curveEaseIn, .allowUserInteraction]) {
        highlight.alpha = 0
      } completion: { [weak highlight] _ in
        highlight?.removeFromSuperview()
      }
    }
    if UIAccessibility.isVoiceOverRunning { focus(ref) }
  }

  private func isCard(_ ref: String) -> Bool {
    coordinates.index(of: ref).map { projection.blocks[$0].kind == .card } ?? false
  }

  /// Puts the highlight behind its block, scrolled to first. False when the block has gone.
  private func place(_ highlight: RevealHighlight, scrolling: Bool) -> Bool {
    if scrolling { scroll(to: highlight.ref) }
    guard let index = coordinates.index(of: highlight.ref), let frame = frame(at: index) else { return false }
    let block = projection.blocks[index]
    let left = input.textContainerInset.left + (block.kind.atom ? 0 : renderer.leading(block))
    let right = bounds.width - input.textContainerInset.right
    highlight.offset = input.contentOffset.y
    highlight.frame = CGRect(x: left - 2, y: frame.minY, width: max(1, right - left + 2), height: frame.height)
    return true
  }

  /// A block's lines in the text view, from the layout of its own text alone: TextKit 2 estimates what is above it.
  private func frame(at index: Int) -> CGRect? {
    guard let layout = input.textLayoutManager, let content = layout.textContentManager else { return nil }
    let offset = coordinates.entries[index].range.location
    guard let start = content.location(content.documentRange.location, offsetBy: offset) else { return nil }
    // A code block has a fragment for each line.
    let end = content.location(start, offsetBy: coordinates.entries[index].range.length) ?? start
    layout.ensureLayout(for: NSTextRange(location: start, end: end) ?? NSTextRange(location: start))
    if let fragment = layout.textLayoutFragment(for: start), let first = fragment.textLineFragments.first {
      let closing = layout.textLayoutFragment(for: end) ?? fragment
      let top = fragment.layoutFragmentFrame.minY + first.typographicBounds.minY
      let bottom = closing.layoutFragmentFrame.minY + (closing.textLineFragments.last ?? first).typographicBounds.maxY
      return CGRect(x: 0, y: input.textContainerInset.top + top, width: 1, height: max(1, bottom - top))
    }
    // An empty last block has no layout fragment of its own.
    guard let position = input.position(from: input.beginningOfDocument, offset: offset) else { return nil }
    let caret = input.caretRect(for: position)
    return caret.isNull || caret.isInfinite ? nil : caret
  }

  /// Scrolls a block to a fifth of the visible height. TextKit 2 places text it has not laid out by estimate and moves it
  /// once the viewport lays it out, so the block is measured again until it stays; where the estimate and the viewport
  /// keep disagreeing, the offset is searched by the range the viewport laid out.
  func scroll(to ref: String) {
    guard let index = coordinates.index(of: ref), let layout = input.textLayoutManager, let content = layout.textContentManager,
          let start = content.location(content.documentRange.location, offsetBy: coordinates.entries[index].range.location) else { return }
    let controller = layout.textViewportLayoutController
    let visible = input.bounds.height - input.adjustedContentInset.bottom
    func move(_ y: CGFloat) -> ComparisonResult {
      let end = max(0, input.contentSize.height - visible)
      input.setContentOffset(CGPoint(x: 0, y: min(max(0, y), end)), animated: false)
      input.layoutIfNeeded()
      controller.layoutViewport()
      guard let viewport = controller.viewportRange else { return .orderedSame }
      if start.compare(viewport.location) == .orderedAscending { return .orderedAscending }
      // The end of the page belongs to the viewport that ends there.
      let inside = start.compare(viewport.endLocation) == .orderedAscending || viewport.endLocation.compare(content.documentRange.endLocation) == .orderedSame
      return inside ? .orderedSame : .orderedDescending
    }
    var found = ComparisonResult.orderedSame
    var last: CGFloat?
    for _ in 0..<8 {
      guard let top = frame(at: index)?.minY else { return }
      if let last, abs(last - top) < 0.5 { break }
      last = top
      found = move(top - visible / 5)
    }
    if found != .orderedSame {
      var low: CGFloat = 0
      var high = input.contentSize.height
      for _ in 0..<40 where high - low >= 1 {
        let middle = (low + high) / 2
        switch move(middle) {
        case .orderedSame: high = low
        case .orderedAscending: high = middle
        case .orderedDescending: low = middle
        }
      }
      if let top = frame(at: index)?.minY { _ = move(top - visible / 5) }
    }
    refreshDecorations()
  }

  /// Moves VoiceOver to the block: a card or a to-do is an element of its own; other text is part of the page's one text
  /// element, so the insertion point goes to the block and its words are read out. After a sheet closes, UIKit moves the
  /// focus back by itself: wait until none is up.
  private func focus(_ ref: String, attempts: Int = 40) {
    guard window != nil, attempts > 0 else { return }
    guard window?.rootViewController?.presentedViewController == nil else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.focus(ref, attempts: attempts - 1) }
      return
    }
    guard let index = coordinates.index(of: ref) else { return }
    let entry = coordinates.entries[index]
    input.selectedRange = NSRange(location: entry.range.location, length: 0)
    let card = input.subviews.lazy.compactMap { $0 as? CardView }.first { $0.ref == ref }
    if let element = card?.accessibilityElements?.first ?? checkbox(ref) {
      UIAccessibility.post(notification: .layoutChanged, argument: element)
      return
    }
    UIAccessibility.post(notification: .layoutChanged, argument: input)
    let words = entry.block.plainText(0, entry.range.length)
    guard !words.isEmpty else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
      let spoken = NSAttributedString(string: words, attributes: [.accessibilitySpeechAnnouncementPriority: UIAccessibilityPriority.high])
      UIAccessibility.post(notification: .announcement, argument: spoken)
    }
  }
}
