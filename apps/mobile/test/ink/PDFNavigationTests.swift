import CoreText
import Foundation
import PDFKit

// PDFs made here, never checked in: text pages (with and without an outline) and a "scan" with no text layer.
let directory = FileManager.default.temporaryDirectory.appendingPathComponent("pdf-navigation-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: directory) }

func makePDF(_ name: String, pages: [String?]) -> URL {
  let url = directory.appendingPathComponent(name)
  var box = CGRect(x: 0, y: 0, width: 612, height: 792)
  let context = CGContext(url as CFURL, mediaBox: &box, nil)!
  for text in pages {
    context.beginPDFPage(nil)
    if let text {
      let font = CTFontCreateWithName("Helvetica" as CFString, 14, nil)
      let attributed = NSAttributedString(string: text, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
      let frame = CTFramesetterCreateFrame(CTFramesetterCreateWithAttributedString(attributed), CFRange(location: 0, length: 0),
                                           CGPath(rect: CGRect(x: 72, y: 72, width: 468, height: 648), transform: nil), nil)
      CTFrameDraw(frame, context)
    } else {
      // A scanned page: only shapes, no text.
      context.setFillColor(gray: 0.4, alpha: 1)
      for row in 0..<20 { context.fill(CGRect(x: 72, y: 100 + row * 30, width: 400, height: 12)) }
    }
    context.endPDFPage()
  }
  context.closePDF()
  return url
}

func check(_ condition: Bool, _ message: String) {
  if !condition { print("FAILED: \(message)"); exit(1) }
}

// Folding: case, accents and width are ignored, spaces collapse, ranges point into the original text.
check(PDFFindText.foldQuery("  Éclair  au\tCAFÉ ") == "eclair au cafe", "query folding")
let accented = "Un éclair au café, ÉCLAIR."
let found = PDFFindText.matches(in: accented, query: "eclair")
check(found.count == 2, "two accented matches")
check((accented as NSString).substring(with: found[0]) == "éclair", "range of a decomposed match")
check((accented as NSString).substring(with: found[1]) == "ÉCLAIR", "range of an upper-case match")
let spaced = "Chapter\n   two   begins"
let spacedMatch = PDFFindText.matches(in: spaced, query: "chapter two")
check(spacedMatch.count == 1 && (spaced as NSString).substring(with: spacedMatch[0]) == "Chapter\n   two", "spaces match runs of spaces")
check(PDFFindText.matches(in: "aaaa", query: "aa").count == 2, "matches do not overlap")
check(PDFFindText.matches(in: "aaaa", query: "aa", limit: 1).count == 1, "limit")
check(PDFFindText.matches(in: "text", query: "   ").isEmpty, "blank query")
let emoji = "😀 Résumé 😀 resume"
let emojiMatches = PDFFindText.matches(in: emoji, query: "resume")
check(emojiMatches.count == 2 && (emoji as NSString).substring(with: emojiMatches[0]) == "Résumé", "UTF-16 ranges after surrogate pairs")
check(!PDFFindText.hasText(" \n\t") && PDFFindText.hasText(" a "), "text presence")

// Outline: nesting, destinations and the PDF without one.
let plainURL = makePDF("plain.pdf", pages: ["Alpha page one. The needle is here.", "Beta page two has no match.", "Gamma page three: needle, NEEDLE and Needle."])
let plain = PDFDocument(url: plainURL)!
check(PDFOutlineReader.read(plain).isEmpty, "no outline")

let root = PDFOutline()
let chapter = PDFOutline()
chapter.label = "  Chapter\n1 "
chapter.destination = PDFDestination(page: plain.page(at: 0)!, at: CGPoint(x: 72, y: 700))
let section = PDFOutline()
section.label = "Section 1.1"
section.destination = PDFDestination(page: plain.page(at: 1)!, at: CGPoint(x: 72, y: 400))
chapter.insertChild(section, at: 0)
let appendix = PDFOutline()
appendix.label = "Appendix"
appendix.destination = PDFDestination(page: plain.page(at: 2)!, at: CGPoint(x: CGFloat(kPDFDestinationUnspecifiedValue), y: CGFloat(kPDFDestinationUnspecifiedValue)))
let web = PDFOutline()
web.label = "Website"
web.action = PDFActionURL(url: URL(string: "https://example.com")!)
root.insertChild(chapter, at: 0)
root.insertChild(appendix, at: 1)
root.insertChild(web, at: 2)
plain.outlineRoot = root
let outlinedURL = directory.appendingPathComponent("outlined.pdf")
check(plain.write(to: outlinedURL), "write outlined PDF")
let outline = PDFOutlineReader.read(PDFDocument(url: outlinedURL)!)
check(outline.count == 3, "three top-level entries")
check(outline[0].title == "Chapter 1" && outline[0].page == 0, "title cleaned, first page")
check(outline[0].y.map { abs($0 - 700) < 1 } == true, "destination point kept")
check(outline[0].children.count == 1 && outline[0].children[0].title == "Section 1.1" && outline[0].children[0].page == 1, "nesting")
check(outline[1].page == 2 && outline[1].y == nil, "unspecified point left out")
check(outline[2].page == nil && outline[2].children.isEmpty, "an entry that goes nowhere in the file")
let json = try! PDFOutlineReader.json(outline)
check(json.contains("\"children\"") && json.contains("Section 1.1"), "outline JSON")

// Searching: across pages, in document order, from the page shown, capped, cancelled, and a scan without text.
final class Collector: @unchecked Sendable {
  private let lock = NSLock()
  private var updates: [PDFFindProgress] = []
  func add(_ update: PDFFindProgress) { lock.lock(); updates.append(update); lock.unlock() }
  var all: [PDFFindProgress] { lock.lock(); defer { lock.unlock() }; return updates }
}

func search(_ engine: PDFFindSearch, _ url: URL, _ query: String, startPage: Int = 0, cap: Int = PDFFindSearch.cap) -> [PDFFindProgress] {
  let collector = Collector()
  engine.start(url: url, query: query, startPage: startPage, cap: cap, interval: 0) { collector.add($0) }
  engine.drain()
  return collector.all
}

let engine = PDFFindSearch()
let needles = search(engine, plainURL, "needle")
check(needles.last?.done == true && needles.last?.capped == false, "search finishes")
check(needles.last?.matches.map(\.page) == [0, 2, 2, 2], "matches across pages in order")
check(needles.last?.hasText == true && needles.last?.start == 0, "text and first match")
check(needles.filter(\.done).count == 1, "one final update")
let page = PDFDocument(url: plainURL)!.page(at: 2)!
let third = needles.last!.matches[3]
check(page.selection(for: third.range)?.string == "Needle", "a match maps onto the view's page")
check(search(engine, plainURL, "needle", startPage: 1).last?.start == 1, "first match from the page shown")
check(search(engine, plainURL, "needle", startPage: 2).last?.start == 1, "first match on the page shown")
let none = search(engine, plainURL, "zebra")
check(none.last?.done == true && none.last?.matches.isEmpty == true && none.last?.hasText == true && none.last?.start == nil, "no match")
let capped = search(engine, plainURL, "e", cap: 5)
check(capped.last?.capped == true && capped.last?.matches.count == 5 && capped.last?.done == true, "capped")
check(search(engine, plainURL, "").last?.hasText == true, "presence check on a text PDF")

let scanURL = makePDF("scan.pdf", pages: [nil, nil, nil])
let scan = search(engine, scanURL, "needle")
check(scan.last?.done == true && scan.last?.hasText == false && scan.last?.matches.isEmpty == true, "a scan has no text")
check(search(engine, scanURL, "").last?.hasText == false, "presence check on a scan")

// A new query stops the previous one: its updates stop and only the new one finishes.
var longPages: [String?] = []
for index in 0..<60 { longPages.append("Page \(index) with the word needle and filler text to read.") }
let longURL = makePDF("long.pdf", pages: longPages)
func waitFor(_ condition: () -> Bool) {
  let deadline = Date().addingTimeInterval(20)
  while !condition() { check(Date() < deadline, "timed out"); Thread.sleep(forTimeInterval: 0.002) }
}
let slow = PDFFindSearch()
let first = Collector()
let second = Collector()
// The first search holds on its first update until the second has started, so the replacement lands mid-search.
let held = DispatchSemaphore(value: 0)
let firstGeneration = slow.start(url: longURL, query: "needle", startPage: 0, interval: 0) { update in
  if first.all.isEmpty { first.add(update); held.wait() } else { first.add(update) }
}
waitFor { !first.all.isEmpty }
let secondGeneration = slow.start(url: longURL, query: "filler", startPage: 0, interval: 0) { second.add($0) }
held.signal()
slow.drain()
check(secondGeneration > firstGeneration, "generations grow")
check(first.all.count == 1 && first.all.allSatisfy { !$0.done }, "the replaced search stops and never finishes")
check(second.all.last?.done == true && second.all.last?.matches.count == 60, "the new search finishes")
let cancelled = Collector()
let cancelHeld = DispatchSemaphore(value: 0)
slow.start(url: longURL, query: "needle", startPage: 0, interval: 0) { update in
  if cancelled.all.isEmpty { cancelled.add(update); cancelHeld.wait() } else { cancelled.add(update) }
}
waitFor { !cancelled.all.isEmpty }
slow.cancel()
cancelHeld.signal()
slow.drain()
check(cancelled.all.count == 1 && cancelled.all.allSatisfy { !$0.done }, "a cancelled search stops and never finishes")
check(search(slow, longURL, "missing").last?.done == true, "page texts kept for the next query")

print("all checks passed")
