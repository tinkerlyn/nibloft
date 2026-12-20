import Foundation
import PDFKit

/// Text selected in a PDF, as the File page turns it into a text anchor (src/ink/marks, with the browser's
/// `textAnchorFromSelection` in packages/shared): each page's line boxes in fractions of the page box before rotation
/// from its top-left corner, the page's rotation, the selected text, and the text before it on its first page and
/// after it on its last. The page box is the crop box, as for File ink (FileInk.swift `PDFInkSpace`) and the browser.
struct PDFTextSelectionPage: Codable, Equatable {
  let page: Int
  let rotation: Int
  let rects: [[Double]]
}

struct PDFTextSelectionPayload: Codable, Equatable {
  let pages: [PDFTextSelectionPage]
  let text: String
  let before: String
  let after: String
}

enum PDFTextGeometry {
  /// A rectangle of a page (PDF space: points, y upwards) as stored fractions of `box`, clipped to it; nil when nothing
  /// of it is inside.
  static func stored(_ rect: CGRect, box: CGRect) -> [Double]? {
    guard box.width > 0, box.height > 0 else { return nil }
    let clipped = rect.standardized.intersection(box)
    guard !clipped.isNull, clipped.width > 0, clipped.height > 0 else { return nil }
    return [
      Double((clipped.minX - box.minX) / box.width),
      Double((box.maxY - clipped.maxY) / box.height),
      Double(clipped.width / box.width),
      Double(clipped.height / box.height),
    ]
  }

  /// Stored fractions of `box` back to a rectangle of the page.
  static func pageRect(_ stored: [Double], box: CGRect) -> CGRect? {
    guard stored.count == 4, stored.allSatisfy(\.isFinite) else { return nil }
    let (x, y, w, h) = (CGFloat(stored[0]), CGFloat(stored[1]), CGFloat(stored[2]), CGFloat(stored[3]))
    return CGRect(x: box.minX + x * box.width, y: box.maxY - (y + h) * box.height, width: w * box.width, height: h * box.height)
  }

  /// A point of the page as stored fractions of `box`.
  static func storedPoint(_ point: CGPoint, box: CGRect) -> CGPoint {
    CGPoint(x: (point.x - box.minX) / max(box.width, 1), y: (box.maxY - point.y) / max(box.height, 1))
  }

  /// The selection as the File page needs it to make an anchor; nil when it holds no text of a page.
  static func payload(_ selection: PDFSelection, in document: PDFDocument) -> PDFTextSelectionPayload? {
    let text = selection.string ?? ""
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    var byPage: [Int: (rotation: Int, rects: [[Double]])] = [:]
    for line in selection.selectionsByLine() {
      for page in line.pages {
        let index = document.index(for: page)
        guard index != NSNotFound else { continue }
        let box = page.bounds(for: .cropBox)
        guard let rect = stored(line.bounds(for: page), box: box) else { continue }
        byPage[index, default: (rotation: normalized(page.rotation), rects: [])].rects.append(rect)
      }
    }
    guard !byPage.isEmpty else { return nil }
    let pages = byPage.keys.sorted().map { PDFTextSelectionPage(page: $0, rotation: byPage[$0]!.rotation, rects: byPage[$0]!.rects) }
    let ordered = selection.pages.sorted { document.index(for: $0) < document.index(for: $1) }
    var before = "", after = ""
    if let first = ordered.first, let string = first.string as NSString?, selection.numberOfTextRanges(on: first) > 0 {
      let range = selection.range(at: 0, on: first)
      if range.location != NSNotFound, range.location <= string.length { before = string.substring(to: range.location) }
    }
    if let last = ordered.last, let string = last.string as NSString? {
      let count = selection.numberOfTextRanges(on: last)
      if count > 0 {
        let range = selection.range(at: count - 1, on: last)
        let end = range.location == NSNotFound ? NSNotFound : NSMaxRange(range)
        if end != NSNotFound, end <= string.length { after = string.substring(from: end) }
      }
    }
    return PDFTextSelectionPayload(pages: pages, text: text, before: before, after: after)
  }

  static func normalized(_ rotation: Int) -> Int { ((rotation % 360) + 360) % 360 }

  static func json(_ payload: PDFTextSelectionPayload) -> String? {
    (try? JSONEncoder().encode(payload)).flatMap { String(data: $0, encoding: .utf8) }
  }
}
