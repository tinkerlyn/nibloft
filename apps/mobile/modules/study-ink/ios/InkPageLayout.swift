import CoreGraphics

/// The sheet and PencilKit canvas share a frame and a uniform scale in the sheet's 1000-unit coordinate space.
struct NotebookLayout {
  let scale: CGFloat
  let pan: CGPoint
  let frame: CGRect

  init(bounds: CGRect, sheetHeight: CGFloat, zoom: CGFloat, pan: CGPoint) {
    let width = bounds.width * zoom
    scale = width / 1000
    let height = sheetHeight * scale
    let overhang = max(0, width - bounds.width) / 2
    let x = min(overhang, max(-overhang, pan.x))
    let y = min(0, max(bounds.height - height, pan.y))
    self.pan = CGPoint(x: x, y: y)
    frame = CGRect(x: bounds.midX - width / 2 + x, y: bounds.minY + y, width: width, height: height)
  }
}

/// Preserve user zoom relative to PDFKit's fit width when the pane changes size.
struct PDFWidthFit {
  private var previous: CGFloat?
  var needsFit: Bool { previous == nil }

  mutating func resize(fit: CGFloat, currentScale: CGFloat) -> CGFloat {
    let zoom = previous.map { currentScale / $0 } ?? 1
    previous = fit
    return fit * min(8, max(0.6, zoom))
  }
}

/// Whether a PDF page's ink canvas lays itself out again for what is on screen of its page (`PDFInkOverlay`).
enum PDFCanvasFollow: Equatable {
  /// Nothing to do: the canvas spans what is on screen and a margin, or nothing of its page is on screen.
  case stay
  /// Lay the canvas out for what is on screen now.
  case layOut
  /// Lay it out once the canvas is quiet.
  case whenQuiet

  /// `visible` is what is on screen, `page` the page and `region` what the canvas spans, all in the page's coordinates;
  /// `region` is nil before the canvas was laid out. A canvas that waited because nothing of its page was on screen
  /// lays itself out as soon as some of it is, however that came about: a scroll, a jump to another page, a rotation
  /// or a resize.
  static func decide(visible: CGRect?, page: CGRect, region: CGRect?, waiting: Bool, busy: Bool) -> PDFCanvasFollow {
    guard let seen = visible?.intersection(page), !seen.isNull, !seen.isEmpty else { return .stay }
    if !waiting {
      guard let region, region != page, leaving(seen, region, page: page) else { return .stay }
    }
    return busy ? .whenQuiet : .layOut
  }

  /// Whether `visible` left `region`, or came within a quarter of its margin of an edge the page goes on beyond.
  static func leaving(_ visible: CGRect, _ region: CGRect, page: CGRect) -> Bool {
    guard region.contains(visible) else { return true }
    let slackX = (region.width - visible.width) / 4, slackY = (region.height - visible.height) / 4
    return (visible.minX < region.minX + slackX && region.minX > page.minX + 0.5)
      || (visible.maxX > region.maxX - slackX && region.maxX < page.maxX - 0.5)
      || (visible.minY < region.minY + slackY && region.minY > page.minY + 0.5)
      || (visible.maxY > region.maxY - slackY && region.maxY < page.maxY - 0.5)
  }
}

/// The scroll view PDFKit pans, observed until PDFKit replaces it (another document or display mode can bring a new one).
struct ObservedScrollView<View: AnyObject> {
  private(set) weak var view: View?

  /// Whether `current` is not the view observed (or the observed one is gone): it becomes the one observed.
  mutating func needsObserving(_ current: View?) -> Bool {
    guard let current, current !== view else { return false }
    view = current
    return true
  }
}
