import Foundation
import PDFKit

/// A File page's PDF outline and "Find in the document", read from the local file only. Display only: nothing here is
/// stored or sent. Foundation and PDFKit only, so the logic is checked on macOS (test/ink/PDFNavigationTests.swift).

/// One entry of the PDF's outline (table of contents). `page` is nil for an entry that goes nowhere in this file (a
/// web link, a broken destination); `x` and `y` are the destination in page space when the PDF names one.
struct PDFOutlineNode: Codable, Equatable {
  var title: String
  var page: Int?
  var x: Double?
  var y: Double?
  var children: [PDFOutlineNode]
}

enum PDFOutlineReader {
  /// Entries deeper than this or beyond `limit` in all are left out: a malformed outline can loop or be huge.
  static let maxDepth = 12
  static let limit = 5_000

  static func read(_ document: PDFDocument) -> [PDFOutlineNode] {
    guard let root = document.outlineRoot else { return [] }
    var budget = limit
    return children(of: root, in: document, depth: 0, budget: &budget)
  }

  private static func children(of outline: PDFOutline, in document: PDFDocument, depth: Int, budget: inout Int) -> [PDFOutlineNode] {
    guard depth < maxDepth else { return [] }
    var nodes: [PDFOutlineNode] = []
    for index in 0..<outline.numberOfChildren {
      guard budget > 0, let child = outline.child(at: index) else { break }
      budget -= 1
      var node = PDFOutlineNode(title: clean(child.label), page: nil, x: nil, y: nil, children: [])
      if let destination = child.destination ?? (child.action as? PDFActionGoTo)?.destination, let page = destination.page {
        let index = document.index(for: page)
        if index != NSNotFound, index >= 0, index < document.pageCount {
          node.page = index
          let point = destination.point
          if let x = specified(point.x) { node.x = x }
          if let y = specified(point.y) { node.y = y }
        }
      }
      node.children = children(of: child, in: document, depth: depth + 1, budget: &budget)
      nodes.append(node)
    }
    return nodes
  }

  /// PDFKit marks a coordinate the destination leaves open with `kPDFDestinationUnspecifiedValue` (FLT_MAX).
  private static func specified(_ value: CGFloat) -> Double? {
    value.isFinite && abs(value) < 1e30 ? Double(value) : nil
  }

  private static func clean(_ label: String?) -> String {
    (label ?? "").components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
  }

  static func json(_ nodes: [PDFOutlineNode]) throws -> String {
    String(decoding: try JSONEncoder().encode(nodes), as: UTF8.self)
  }
}

/// A match of Find: a range of its page's text (`PDFPage.string`), in UTF-16 units as PDFKit counts them.
struct PDFFindMatch: Equatable {
  let page: Int
  let range: NSRange
}

/// The browser's Find (apps/web/src/reader/text.ts `findAll`): letters compared without case, accents or width, and a
/// run of spaces in the text or the query matches any run of spaces.
enum PDFFindText {
  static func foldQuery(_ query: String) -> String {
    let folded = query.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    return folded.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
  }

  /// The folded text, and for each of its UTF-16 units the range of `text` it came from.
  static func fold(_ text: String) -> (folded: String, from: [NSRange]) {
    let source = text as NSString
    var units: [unichar] = []
    var from: [NSRange] = []
    units.reserveCapacity(source.length)
    from.reserveCapacity(source.length)
    source.enumerateSubstrings(in: NSRange(location: 0, length: source.length), options: .byComposedCharacterSequences) { piece, range, _, _ in
      guard let piece else { return }
      if piece.unicodeScalars.allSatisfy({ CharacterSet.whitespacesAndNewlines.contains($0) }) {
        // A run of spaces is one.
        if units.last == 0x20 { return }
        units.append(0x20)
        from.append(range)
        return
      }
      let folded = piece.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
      for unit in folded.utf16 {
        units.append(unit)
        from.append(range)
      }
    }
    return (String(utf16CodeUnits: units, count: units.count), from)
  }

  /// Where the folded `query` is in `text`, as ranges of `text`, at most `limit`.
  static func matches(in text: String, query: String, limit: Int = 1_000) -> [NSRange] {
    let needle = foldQuery(query)
    guard !needle.isEmpty, !text.isEmpty, limit > 0 else { return [] }
    let (folded, from) = fold(text)
    let haystack = folded as NSString
    let length = (needle as NSString).length
    var found: [NSRange] = []
    var start = 0
    while start < haystack.length, found.count < limit {
      let at = haystack.range(of: needle, options: .literal, range: NSRange(location: start, length: haystack.length - start))
      guard at.location != NSNotFound else { break }
      let first = from[at.location]
      let last = from[at.location + at.length - 1]
      found.append(NSRange(location: first.location, length: NSMaxRange(last) - first.location))
      start = at.location + max(1, length)
    }
    return found
  }

  static func hasText(_ text: String) -> Bool {
    text.unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) && !CharacterSet.controlCharacters.contains($0) }
  }
}

/// What a search has found so far. `matches` are all of them, in document order.
struct PDFFindProgress {
  let generation: Int
  let matches: [PDFFindMatch]
  /// Every page was read (or the cap was reached).
  let done: Bool
  /// The search stopped at `PDFFindSearch.cap` matches: there are more.
  let capped: Bool
  /// Some page read has text. False once done means the PDF has no text layer (a scan).
  let hasText: Bool
  /// The first match on or after the page that was shown when the search began, once one is known.
  let start: Int?
}

/// Reads the pages' text on its own queue, from its own `PDFDocument` of the same file (the view's document stays with
/// the main thread), and keeps it for the next query. A new query or `cancel` stops the previous search between pages.
final class PDFFindSearch: @unchecked Sendable {
  static let cap = 1_000
  private let queue = DispatchQueue(label: "com.nibloft.study-ink.pdf-find", qos: .userInitiated)
  private let lock = NSLock()
  private var current = 0
  // Confined to `queue`.
  private var url: URL?
  private var document: PDFDocument?
  private var texts: [Int: String] = [:]

  private var generation: Int {
    lock.lock(); defer { lock.unlock() }
    return current
  }

  /// Stops the running search; its last progress is never delivered.
  func cancel() {
    lock.lock(); current += 1; lock.unlock()
  }

  /// Starts a search for `query` (an empty query only finds out whether the PDF has text) and returns its generation.
  /// `update` is called on the search queue, and never after a newer `start` or `cancel`.
  @discardableResult
  func start(url: URL, query: String, startPage: Int, cap: Int = PDFFindSearch.cap, interval: TimeInterval = 0.15,
             update: @escaping @Sendable (PDFFindProgress) -> Void) -> Int {
    lock.lock(); current += 1; let generation = current; lock.unlock()
    queue.async { [self] in run(generation, url: url, query: query, startPage: startPage, cap: cap, interval: interval, update: update) }
    return generation
  }

  /// Waits until the work queued so far has run (tests).
  func drain() { queue.sync {} }

  private func run(_ generation: Int, url: URL, query: String, startPage: Int, cap: Int, interval: TimeInterval,
                   update: @escaping @Sendable (PDFFindProgress) -> Void) {
    guard self.generation == generation else { return }
    if self.url != url {
      self.url = url
      document = PDFDocument(url: url)
      texts = [:]
    }
    guard let document else {
      return update(PDFFindProgress(generation: generation, matches: [], done: true, capped: false, hasText: false, start: nil))
    }
    let presenceOnly = PDFFindText.foldQuery(query).isEmpty
    var matches: [PDFFindMatch] = []
    var hasText = false
    var start: Int?
    var lastSent = Date.distantPast
    var sentCount = -1
    let deliver = { (done: Bool, capped: Bool) in
      guard self.generation == generation else { return }
      update(PDFFindProgress(generation: generation, matches: matches, done: done, capped: capped, hasText: hasText, start: start))
      lastSent = Date()
      sentCount = matches.count
    }
    for index in 0..<document.pageCount {
      if self.generation != generation { return }
      let text = autoreleasepool { () -> String in
        if let text = texts[index] { return text }
        let text = document.page(at: index)?.string ?? ""
        texts[index] = text
        return text
      }
      if !hasText, PDFFindText.hasText(text) { hasText = true }
      if presenceOnly {
        if hasText { break }
        continue
      }
      for range in PDFFindText.matches(in: text, query: query, limit: cap - matches.count) {
        matches.append(PDFFindMatch(page: index, range: range))
      }
      if start == nil, let first = matches.firstIndex(where: { $0.page >= startPage }) { start = first }
      if matches.count >= cap { return deliver(true, true) }
      // The first matches quickly, then a few times a second.
      if matches.count != sentCount, sentCount <= 0 || Date().timeIntervalSince(lastSent) >= interval { deliver(false, false) }
    }
    if start == nil, !matches.isEmpty { start = 0 }
    deliver(true, false)
  }
}
