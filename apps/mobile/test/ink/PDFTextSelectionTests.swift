import CoreText
import Foundation
import PDFKit

// Selections in PDFs made here (never checked in): the same lines on pages turned 0, 90, 180 and 270 degrees, one
// cropped, and a passage across pages. Prints each payload, and writes the PDF where PDF_TEXT_SELECTION_OUT says, for
// test/ink/text-selection.test.ts: it makes the anchors with the browser's own code (packages/shared
// `textAnchorFromSelection`) and compares them with what pdf.js, the browser's reader, finds in the same file.
let directory = FileManager.default.temporaryDirectory.appendingPathComponent("pdf-text-selection-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: directory) }

func check(_ condition: Bool, _ message: String) {
  if !condition { print("FAILED: \(message)"); exit(1) }
}

let lines = ["Plants turn light into sugar.", "The leaf takes in carbon dioxide.", "Photosynthesis happens in the chloroplast."]
let url = directory.appendingPathComponent("selection.pdf")
var media = CGRect(x: 0, y: 0, width: 612, height: 792)
let context = CGContext(url as CFURL, mediaBox: &media, nil)!
let font = CTFontCreateWithName("Helvetica" as CFString, 14, nil)
for _ in 0..<6 {
  context.beginPDFPage(nil)
  for (index, text) in lines.enumerated() {
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font]))
    context.textPosition = CGPoint(x: 72, y: 700 - CGFloat(index) * 24)
    CTLineDraw(line, context)
  }
  context.endPDFPage()
}
context.closePDF()

let document = PDFDocument(url: url)!
for (index, rotation) in [0, 90, 180, 270].enumerated() { document.page(at: index)!.rotation = rotation }
// Page 4: cropped away from the origin, as scanned books often are.
let crop = CGRect(x: 50, y: 40, width: 500, height: 700)
document.page(at: 4)!.setBounds(crop, for: .cropBox)

// From the start of `from` to the end of `to`, as a finger drag selects them.
func selection(_ page: Int, from: String, to: String) -> PDFSelection {
  let pdfPage = document.page(at: page)!
  let string = pdfPage.string! as NSString
  let start = string.range(of: from), end = string.range(of: to)
  check(start.location != NSNotFound && end.location != NSNotFound, "\(from)…\(to) on page \(page): \(string)")
  return pdfPage.selection(for: NSRange(location: start.location, length: NSMaxRange(end) - start.location))!
}

var payloads: [String: PDFTextSelectionPayload] = [:]
let passage = "light into sugar. The leaf takes"
for page in 0..<5 {
  let payload = PDFTextGeometry.payload(selection(page, from: "light", to: "leaf takes"), in: document)!
  check(payload.pages.count == 1 && payload.pages[0].page == page, "one page \(page)")
  check(payload.pages[0].rotation == (page < 4 ? [0, 90, 180, 270][page] : 0), "rotation of page \(page)")
  check(payload.pages[0].rects.count == 2, "two lines on page \(page)")
  check(payload.text.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ") == passage, "text on page \(page): \(payload.text)")
  check(payload.before == "Plants turn ", "text before on page \(page): \(payload.before)")
  check(payload.after.hasPrefix(" in carbon dioxide."), "text after on page \(page)")
  for rect in payload.pages[0].rects { check(rect.allSatisfy { $0 >= 0 && $0 <= 1 }, "fractions on page \(page)") }
  payloads["page\(page)"] = payload
}

// Turning a page changes nothing stored: the boxes are fractions of the page before rotation.
for page in 1..<4 { check(payloads["page\(page)"]!.pages[0].rects == payloads["page0"]!.pages[0].rects, "rotation \(page) stores the same boxes") }
// The first line starts 72 pt from the left of the 612 pt page and sits about 92 pt from its top.
let first = payloads["page0"]!.pages[0].rects[0]
check(abs(first[0] - 0.2) < 0.1 && first[1] > 0.08 && first[1] < 0.14, "first line where it was drawn: \(first)")
// Cropped: fractions of the crop box, from its top-left corner.
let cropped = payloads["page4"]!.pages[0].rects[0]
let expectedX = (first[0] * 612 - 50) / 500
let expectedY = (first[1] * 792 - (792 - 740)) / 700
check(abs(cropped[0] - expectedX) < 0.002 && abs(cropped[1] - expectedY) < 0.002, "crop box \(cropped) vs \(expectedX), \(expectedY)")
check(abs(cropped[2] - first[2] * 612 / 500) < 0.002 && abs(cropped[3] - first[3] * 792 / 700) < 0.002, "crop box size")

// Back from stored fractions to the page: the same rectangle.
let box = document.page(at: 4)!.bounds(for: .cropBox)
let rect = CGRect(x: 120, y: 300, width: 80, height: 14)
let there = PDFTextGeometry.pageRect(PDFTextGeometry.stored(rect, box: box)!, box: box)!
check(abs(there.minX - rect.minX) < 0.001 && abs(there.minY - rect.minY) < 0.001 && abs(there.width - rect.width) < 0.001, "round trip")
check(PDFTextGeometry.stored(CGRect(x: 0, y: 0, width: 10, height: 10), box: box) == nil, "outside the crop box")

// Across two pages: from the last line of page 0 to the first of page 1, in page order.
let start = document.page(at: 0)!
let end = document.page(at: 5)!
let startIndex = (start.string! as NSString).range(of: "the chloroplast").location
let endRange = (end.string! as NSString).range(of: "Plants turn")
let across = document.selection(from: start, atCharacterIndex: startIndex, to: end, atCharacterIndex: NSMaxRange(endRange) - 1)!
let acrossPayload = PDFTextGeometry.payload(across, in: document)!
check(acrossPayload.pages.map(\.page).first == 0 && acrossPayload.pages.map(\.page).last == 5, "pages of a passage across pages: \(acrossPayload.pages.map(\.page))")
check(acrossPayload.before.hasSuffix("happens in "), "before, on its first page")
check(acrossPayload.after.hasPrefix(" light into sugar."), "after, on its last page: \(acrossPayload.after)")
payloads["across"] = acrossPayload

// Nothing selected but space: no payload.
let blank = start.selection(for: NSRange(location: (start.string! as NSString).range(of: " ").location, length: 1))!
check(PDFTextGeometry.payload(blank, in: document) == nil, "only a space")

if let out = ProcessInfo.processInfo.environment["PDF_TEXT_SELECTION_OUT"] { check(document.write(to: URL(fileURLWithPath: out)), "PDF written") }

let encoder = JSONEncoder()
encoder.outputFormatting = .sortedKeys
print("PAYLOADS " + String(data: try! encoder.encode(payloads), encoding: .utf8)!)
print("all checks passed")
