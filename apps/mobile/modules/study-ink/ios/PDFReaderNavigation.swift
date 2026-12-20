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
  var send: ([String: Any]) -> Void = { _ in }
  var isOpen: Bool { token != nil }

  init(pdfView: PDFView) { self.pdfView = pdfView }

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

  /// `{ token, index }`: the match to show as current, scrolled into view.
  func setFocus(_ json: String?) {
    guard let json, let value = decode(json), let token = value["token"] as? Int, let index = value["index"] as? Int else {
      focus = nil
      return
    }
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
    if let shown, shown.token == token, selections.indices.contains(shown.index) { selections[shown.index].color = others }
    let selection = selections[focus.index]
    selection.color = current
    pdfView.highlightedSelections = selections
    shown = focus
    reveal(selection)
  }

  /// Scrolls the current match into view, with room above it for the find bar, unless it is well in view already.
  private func reveal(_ selection: PDFSelection) {
    guard let pdfView, let page = selection.pages.first else { return }
    let bounds = selection.bounds(for: page)
    let onScreen = pdfView.convert(bounds, from: page)
    let comfortable = pdfView.bounds.inset(by: UIEdgeInsets(top: 120, left: 0, bottom: 60, right: 0))
    if comfortable.contains(onScreen) { return }
    let margin = max(bounds.height, 12) * 8
    pdfView.go(to: bounds.insetBy(dx: -margin / 2, dy: -margin), on: page)
  }

  private func clearMarks() {
    matches = []
    selections = []
    shown = nil
    pdfView?.highlightedSelections = nil
  }

  private func clear() {
    search.cancel()
    token = nil
    generation = nil
    focus = nil
    clearMarks()
  }

  private func decode(_ json: String) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any]
  }
}
