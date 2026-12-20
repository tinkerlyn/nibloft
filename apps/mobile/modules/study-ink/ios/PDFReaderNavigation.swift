import PDFKit
import UIKit

/// The File page's Find marks and outline jumps on the PDF view (src/ink/navigation). The search runs off the main
/// thread (PDFNavigation.swift); here its matches are marked with `highlightedSelections`, which PDFKit draws on the
/// page under the ink. The marks are display only: never an annotation, never stored or sent.
@MainActor final class PDFReaderNavigation {
  private weak var pdfView: PDFView?
  private let search = PDFFindSearch()
  private var url: URL?
  /// The page's token of the running search and the search's own generation.
  private var token: Int?
  private var generation: Int?
  private var matches: [PDFFindMatch] = []
  private var selections: [PDFSelection] = []
  /// The match the page asked to show, for `token`; it may arrive before the match does.
  private var focus: (token: Int, index: Int)?
  private var shown: (token: Int, index: Int)?
  private var lastGoTo: Int?
  private let others = UIColor.systemYellow.withAlphaComponent(0.45)
  private let current = UIColor.systemOrange.withAlphaComponent(0.75)
  /// How far down the find bar reaches over the view, from the page; the keyboard's frame on screen while it is up.
  private var covered: CGFloat = 120
  private var keyboard: CGRect?
  nonisolated(unsafe) private var keyboardObserver: NSObjectProtocol?
  var send: ([String: Any]) -> Void = { _ in }
  var isOpen: Bool { token != nil }

  init(pdfView: PDFView) {
    self.pdfView = pdfView
    keyboardObserver = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) {
      [weak self] note in
      let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
      MainActor.assumeIsolated { self?.keyboard = frame }
    }
  }

  deinit {
    if let keyboardObserver { NotificationCenter.default.removeObserver(keyboardObserver) }
  }

  /// Another file: whatever was found in the previous one goes.
  func documentChanged(_ url: URL?) {
    guard url != self.url else { return }
    self.url = url
    let restart = token
    clear()
    // A search the page already asked for runs again in the new file.
    if let restart, let query = lastQuery { start(token: restart, query: query) }
  }

  private var lastQuery: String?

  /// `{ token, query }`: a new token starts a search (an empty query only asks whether the PDF has text); nil closes Find.
  func setFind(_ json: String?) {
    guard let json, let value = decode(json), let token = value["token"] as? Int else {
      if token != nil { clear() }
      return
    }
    guard token != self.token else { return }
    start(token: token, query: value["query"] as? String ?? "")
  }

  /// `{ token, index, covered? }`: the match to show as current, scrolled into view below the find bar, which reaches
  /// `covered` points down the view.
  func setFocus(_ json: String?) {
    guard let json, let value = decode(json), let token = value["token"] as? Int, let index = value["index"] as? Int else {
      focus = nil
      return
    }
    if let covered = value["covered"] as? Double, covered > 0 { self.covered = CGFloat(covered) }
    focus = (token, index)
    applyFocus()
  }

  /// `{ token, page, x?, y? }`: go to an outline entry's place, once per token.
  func goTo(_ json: String?) {
    guard let json, let value = decode(json), let token = value["token"] as? Int, token != lastGoTo,
          let index = value["page"] as? Int, let pdfView, let document = pdfView.document,
          (0..<document.pageCount).contains(index), let page = document.page(at: index) else { return }
    lastGoTo = token
    if let y = value["y"] as? Double {
      let x = value["x"] as? Double ?? Double(page.bounds(for: pdfView.displayBox).minX)
      pdfView.go(to: PDFDestination(page: page, at: CGPoint(x: x, y: y)))
    } else {
      pdfView.go(to: page)
    }
  }

  private func start(token: Int, query: String) {
    clearMarks()
    self.token = token
    lastQuery = query
    guard let url, let pdfView else { return }
    let startPage = pdfView.currentPage.flatMap { pdfView.document?.index(for: $0) }.flatMap { $0 == NSNotFound ? nil : $0 } ?? 0
    generation = search.start(url: url, query: query, startPage: startPage) { [weak self] progress in
      DispatchQueue.main.async { self?.received(progress, token: token) }
    }
  }

  private func received(_ progress: PDFFindProgress, token: Int) {
    guard progress.generation == generation, token == self.token, let pdfView, let document = pdfView.document else { return }
    if progress.matches.count > matches.count {
      for match in progress.matches[matches.count...] {
        // The view's own page of the same file: the range is the same in its text.
        guard let selection = document.page(at: match.page)?.selection(for: match.range) else { continue }
        selection.color = others
        selections.append(selection)
        matches.append(match)
      }
      pdfView.highlightedSelections = selections
    }
    var event: [String: Any] = ["token": token, "total": matches.count, "done": progress.done, "capped": progress.capped, "hasText": progress.hasText]
    if let start = progress.start { event["start"] = start }
    send(event)
    applyFocus()
  }

  private func applyFocus() {
    guard let token, let focus, focus.token == token, selections.indices.contains(focus.index), let pdfView else { return }
    if let shown, shown.token == token, shown.index == focus.index { return }
    // PDFKit redraws only for selections it has not drawn yet: the current match and the one before it are given back
    // as fresh copies, and the array is set anew.
    if let shown, shown.token == token, selections.indices.contains(shown.index) {
      selections[shown.index] = recoloured(selections[shown.index], others)
    }
    let selection = recoloured(selections[focus.index], current)
    selections[focus.index] = selection
    pdfView.highlightedSelections = nil
    pdfView.highlightedSelections = selections
    shown = focus
    reveal(selection)
  }

  private func recoloured(_ selection: PDFSelection, _ color: UIColor) -> PDFSelection {
    let copy = (selection.copy() as? PDFSelection) ?? selection
    copy.color = color
    return copy
  }

  /// Scrolls the current match into view, a third of the way down the part of the view between the find bar and the
  /// keyboard, unless it is in that part already.
  private func reveal(_ selection: PDFSelection) {
    guard let pdfView, let page = selection.pages.first else { return }
    let bounds = selection.bounds(for: page)
    var bottom: CGFloat = 24
    if let keyboard, let window = pdfView.window {
      let onWindow = window.convert(keyboard, from: window.screen.coordinateSpace)
      let overlap = pdfView.bounds.intersection(pdfView.convert(onWindow, from: window))
      if !overlap.isNull, !overlap.isEmpty { bottom = max(bottom, pdfView.bounds.maxY - overlap.minY + 24) }
    }
    let clear = pdfView.bounds.inset(by: UIEdgeInsets(top: covered + 16, left: 0, bottom: bottom, right: 0))
    if clear.contains(pdfView.convert(bounds, from: page)) { return }
    // First to the match's page and place (PDFKit lays the page out), then the exact offset on the scroll view.
    let pageBox = page.bounds(for: pdfView.displayBox)
    let scale = max(pdfView.scaleFactor, 0.01)
    let x = bounds.maxX - pageBox.minX <= pdfView.bounds.width / scale ? pageBox.minX : bounds.minX - 24 / scale
    pdfView.go(to: PDFDestination(page: page, at: CGPoint(x: x, y: min(bounds.maxY + 48 / scale, pageBox.maxY))))
    guard let scroll = scrollView() else { return }
    pdfView.layoutIfNeeded()
    let onScreen = pdfView.convert(bounds, from: page)
    let target = clear.minY + max(clear.height - onScreen.height, 0) / 3
    var offset = scroll.contentOffset
    offset.y += onScreen.minY - target
    // A match in the first lines of the document: room above the first page so it can come out from under the bar.
    let lowest = -scroll.adjustedContentInset.top
    if offset.y < lowest {
      if insetAdded == nil { insetAdded = (scroll.contentInset.top, 0) }
      let extra = lowest - offset.y
      scroll.contentInset.top += extra
      insetAdded?.added += extra
    }
    let highest = max(scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom, -scroll.adjustedContentInset.top)
    offset.y = min(offset.y, highest)
    scroll.setContentOffset(offset, animated: false)
  }

  /// The top inset this added to the PDF's scroll view for a match at the top of the document, taken off again when
  /// Find closes (unless PDFKit has set its own since).
  private var insetAdded: (base: CGFloat, added: CGFloat)?

  private func restoreInset() {
    guard let insetAdded else { return }
    self.insetAdded = nil
    guard let scroll = scrollView(), abs(scroll.contentInset.top - (insetAdded.base + insetAdded.added)) < 0.5 else { return }
    scroll.contentInset.top = insetAdded.base
  }

  private func scrollView() -> UIScrollView? {
    guard let pdfView else { return nil }
    return pdfView.documentView?.superview as? UIScrollView ?? pdfView.subviews.lazy.compactMap({ $0 as? UIScrollView }).first
  }

  private func clearMarks() {
    matches = []
    selections = []
    shown = nil
    pdfView?.highlightedSelections = nil
  }

  private func clear() {
    search.cancel()
    restoreInset()
    token = nil
    generation = nil
    focus = nil
    clearMarks()
  }

  private func decode(_ json: String) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any]
  }
}
