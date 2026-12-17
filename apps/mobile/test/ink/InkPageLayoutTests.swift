import CoreGraphics

// Resize the same notebook and PDF from a narrow split through portrait to a wide landscape window.
var pdf = PDFWidthFit()
precondition(pdf.needsFit)
var pdfScale: CGFloat = 1
for (width, height) in [(320, 600), (510, 744), (834, 1194), (1366, 1024), (320, 760)] {
  let bounds = CGRect(x: 0, y: 0, width: width, height: height)
  let sheet = NotebookLayout(bounds: bounds, sheetHeight: 1414.2, zoom: 1, pan: CGPoint(x: 100, y: 0))
  precondition(sheet.frame.minX == 0 && sheet.frame.maxX == bounds.maxX)
  precondition(abs(sheet.frame.height / sheet.frame.width - 1.4142) < 0.00001)
  precondition(abs(sheet.scale * 1000 - bounds.width) < 0.00001)
  for direction in [-1, 1] {
    let drag = CGPoint(x: direction * 9999, y: -9999)
    let enlarged = NotebookLayout(bounds: bounds, sheetHeight: 1414.2, zoom: 2, pan: drag)
    precondition(enlarged.scale == sheet.scale * 2)
    precondition(direction == 1 ? enlarged.frame.minX == 0 : enlarged.frame.maxX == bounds.maxX)
    precondition(abs(enlarged.frame.maxY - bounds.maxY) < 0.00001)
  }
  let fit = bounds.width / 612
  pdfScale = pdf.resize(fit: fit, currentScale: pdfScale)
  precondition(!pdf.needsFit && abs(pdfScale * 612 - bounds.width) < 0.00001)
}
let previousScale = pdfScale
precondition(pdf.resize(fit: 2, currentScale: previousScale * 2.5) == 5)
precondition(pdf.resize(fit: 1, currentScale: 1.5) == 0.75)

// A PDF page's canvas and what is on screen of its page. Rects are in the page's coordinates (a Letter page at 4×).
let page = CGRect(x: 0, y: 0, width: 2448, height: 3168)
let screen = CGSize(width: 834, height: 1100)
func shown(_ x: CGFloat, _ y: CGFloat) -> CGRect { CGRect(origin: CGPoint(x: x, y: y), size: screen) }
let region = CGRect(x: 0, y: 1000, width: 1400, height: 1800)
// A canvas that waited because nothing of its page was on screen: it stays waiting while nothing is, and lays itself
// out as soon as some of the page shows, whatever brought it there (a jump by search, outline or thumbnail, a rotation,
// a resize: the decision depends only on what is on screen now).
for away in [nil, shown(0, -1200), shown(0, 3200), shown(2500, 0), CGRect(x: 0, y: 3168, width: 834, height: 0)] as [CGRect?] {
  precondition(PDFCanvasFollow.decide(visible: away, page: page, region: nil, waiting: true, busy: false) == .stay)
  precondition(PDFCanvasFollow.decide(visible: away, page: page, region: region, waiting: true, busy: false) == .stay)
}
for jump in [shown(0, 2000), shown(0, -1099), shown(2447, 3000), shown(-800, 0)] {
  precondition(PDFCanvasFollow.decide(visible: jump, page: page, region: nil, waiting: true, busy: false) == .layOut)
  precondition(PDFCanvasFollow.decide(visible: jump, page: page, region: region, waiting: true, busy: false) == .layOut)
  // A canvas still capturing a stroke lays itself out once it is quiet.
  precondition(PDFCanvasFollow.decide(visible: jump, page: page, region: nil, waiting: true, busy: true) == .whenQuiet)
}
// A laid-out canvas stays while what is on screen is well inside it, and follows when it nears an edge the page goes on
// beyond or leaves it; a canvas spanning the whole page never moves.
precondition(PDFCanvasFollow.decide(visible: shown(280, 1350), page: page, region: region, waiting: false, busy: false) == .stay)
precondition(PDFCanvasFollow.decide(visible: shown(0, 1010), page: page, region: region, waiting: false, busy: false) == .layOut)
precondition(PDFCanvasFollow.decide(visible: shown(0, 2500), page: page, region: region, waiting: false, busy: false) == .layOut)
precondition(PDFCanvasFollow.decide(visible: shown(0, 2500), page: page, region: region, waiting: false, busy: true) == .whenQuiet)
precondition(PDFCanvasFollow.decide(visible: shown(0, 0), page: page, region: page, waiting: false, busy: false) == .stay)
// At the page's top edge there is nothing beyond: no need to follow.
let top = CGRect(x: 0, y: 0, width: 1400, height: 1800)
precondition(PDFCanvasFollow.decide(visible: shown(280, 0), page: page, region: top, waiting: false, busy: false) == .stay)
// Nothing of the page on screen: a laid-out canvas keeps its region (no layout into nothing).
precondition(PDFCanvasFollow.decide(visible: shown(0, 5000), page: page, region: region, waiting: false, busy: false) == .stay)

// The scroll view PDFKit pans is observed until PDFKit replaces it.
final class Scroll {}
var observed = ObservedScrollView<Scroll>()
var first: Scroll? = Scroll()
precondition(!observed.needsObserving(nil))
precondition(observed.needsObserving(first) && observed.view === first)
precondition(!observed.needsObserving(first), "the same scroll view is observed once")
let replacement = Scroll()
precondition(observed.needsObserving(replacement) && observed.view === replacement, "a replaced scroll view is observed anew")
precondition(!observed.needsObserving(nil) && observed.view === replacement, "none found: keep the one observed")
precondition(observed.needsObserving(first), "back to the first")
first = nil
precondition(observed.view == nil)
let third = Scroll()
precondition(observed.needsObserving(third), "the observed one gone: observe the new one")

print("all checks passed")
