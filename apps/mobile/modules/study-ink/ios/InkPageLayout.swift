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
