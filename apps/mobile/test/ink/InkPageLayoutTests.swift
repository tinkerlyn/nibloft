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
print("all checks passed")
