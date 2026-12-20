import PDFKit
import UIKit

/// A highlight, underline or strike-through of the File page, as JavaScript sends it (src/ink/marks): stored boxes per
/// page (fractions of the crop box before rotation, from its top-left corner), the solid colour, and what VoiceOver
/// reads for it.
struct PDFTextMarkSpec: Decodable, Equatable {
  struct Page: Decodable, Equatable {
    let page: Int
    let rects: [[Double]]
  }

  let id: String
  let kind: String
  let color: String
  let label: String
  let pages: [Page]
}

/// The File page's stored text marks on the PDF view, drawn as PDF markup annotations of the view's own document in
/// memory (highlight, underline, strike-out): PDFKit draws them with the page, under the ink, turned and cropped with
/// it. They are never written to the file and are told apart from the PDF's own annotations by their name. Find's
/// marks (PDFReaderNavigation.swift) are display-only selections and never pass through here.
@MainActor final class PDFReaderMarks {
  static let namePrefix = "nibloft-mark:"
  static let selectionName = "nibloft-selection"
  private weak var pdfView: PDFView?
  private(set) var marks: [PDFTextMarkSpec] = []
  /// What is drawn for each mark, with the spec it was drawn from.
  private var drawn: [String: (spec: PDFTextMarkSpec, annotations: [(PDFPage, PDFAnnotation)])] = [:]
  private weak var document: PDFDocument?
  /// The VoiceOver elements handed out, kept while the marks and the pages on screen stay the same: VoiceOver and
  /// the accessibility tree hold on to the elements they were given, and a new set on every read loses its place.
  private var elements: (key: [String], list: [UIAccessibilityElement])?
  /// The text selected with a finger, drawn in the system's selection colour: PDFKit doesn't draw its own selection
  /// while the view is in markup mode, which the ink needs.
  private var selectionDrawn: [(PDFPage, PDFAnnotation)] = []

  init(pdfView: PDFView) { self.pdfView = pdfView }

  /// `[PDFTextMarkSpec]` as JSON; anything else leaves the marks as they are.
  func set(_ json: String?) {
    guard let data = (json ?? "[]").data(using: .utf8), let specs = try? JSONDecoder().decode([PDFTextMarkSpec].self, from: data) else { return }
    marks = specs
    elements = nil
    redraw()
  }

  /// Draws a selection, or none, in place of what was drawn for the last one.
  func showSelection(_ selection: PDFSelection?) {
    for (page, annotation) in selectionDrawn { page.removeAnnotation(annotation) }
    selectionDrawn = []
    guard let selection else { return }
    let tint = UIColor.tintColor.withAlphaComponent(0.3)
    for line in selection.selectionsByLine() {
      for page in line.pages {
        let bounds = line.bounds(for: page)
        guard bounds.width > 0, bounds.height > 0 else { continue }
        let annotation = PDFAnnotation(bounds: bounds, forType: .highlight, withProperties: nil)
        annotation.color = tint
        annotation.setValue(PDFReaderMarks.selectionName, forAnnotationKey: .name)
        annotation.isReadOnly = true
        annotation.shouldPrint = false
        page.addAnnotation(annotation)
        selectionDrawn.append((page, annotation))
      }
    }
  }

  /// Another document: what was drawn belongs to the old one.
  func documentChanged() {
    drawn = [:]
    elements = nil
    selectionDrawn = []
    redraw()
  }

  private func redraw() {
    guard let pdfView, let document = pdfView.document else { return }
    if document !== self.document {
      drawn = [:]
      self.document = document
    }
    let wanted = Dictionary(marks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    for (id, entry) in drawn where wanted[id] != entry.spec {
      for (page, annotation) in entry.annotations { page.removeAnnotation(annotation) }
      drawn[id] = nil
    }
    for spec in marks where drawn[spec.id] == nil {
      drawn[spec.id] = (spec, add(spec, to: document))
    }
  }

  private func add(_ spec: PDFTextMarkSpec, to document: PDFDocument) -> [(PDFPage, PDFAnnotation)] {
    let type: PDFAnnotationSubtype = spec.kind == "underline" ? .underline : spec.kind == "strike" ? .strikeOut : .highlight
    let solid = PDFReaderMarks.color(spec.color)
    var made: [(PDFPage, PDFAnnotation)] = []
    for entry in spec.pages {
      guard (0..<document.pageCount).contains(entry.page), let page = document.page(at: entry.page) else { continue }
      let box = page.bounds(for: .cropBox)
      let rects = entry.rects.compactMap { PDFTextGeometry.pageRect($0, box: box) }.filter { $0.width > 0 && $0.height > 0 }
      guard let first = rects.first else { continue }
      let bounds = rects.dropFirst().reduce(first) { $0.union($1) }
      let annotation = PDFAnnotation(bounds: bounds, forType: type, withProperties: nil)
      // One quadrilateral per line, relative to the annotation's origin: top left, top right, bottom left, bottom right.
      annotation.quadrilateralPoints = rects.flatMap { rect in
        [CGPoint(x: rect.minX, y: rect.maxY), CGPoint(x: rect.maxX, y: rect.maxY), CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY)]
          .map { NSValue(cgPoint: CGPoint(x: $0.x - bounds.minX, y: $0.y - bounds.minY)) }
      }
      // As the browser: a highlight at 42 % of its colour, multiplied with the page; a line in the solid colour.
      annotation.color = type == .highlight ? solid.withAlphaComponent(0.42) : solid
      annotation.setValue(PDFReaderMarks.namePrefix + spec.id, forAnnotationKey: .name)
      annotation.isReadOnly = true
      annotation.shouldPrint = false
      page.addAnnotation(annotation)
      made.append((page, annotation))
    }
    return made
  }

  /// The mark under a point of the view, the most recent first, and where it is in the view.
  func mark(at point: CGPoint) -> (id: String, rect: CGRect)? {
    guard let pdfView, let page = pdfView.page(for: point, nearest: false), let document = pdfView.document else { return nil }
    let index = document.index(for: page)
    let box = page.bounds(for: .cropBox)
    let onPage = pdfView.convert(point, to: page)
    // A finger is wide: a few points of slack at the current zoom.
    let slack = 6 / max(pdfView.scaleFactor, 0.01)
    for spec in marks.reversed() {
      for entry in spec.pages where entry.page == index {
        let rects = entry.rects.compactMap { PDFTextGeometry.pageRect($0, box: box) }
        if rects.contains(where: { $0.insetBy(dx: -slack, dy: -slack).contains(onPage) }), let rect = frame(of: spec) { return (spec.id, rect) }
      }
    }
    return nil
  }

  /// Where a mark is in the view: its boxes on the first of its pages on screen; nil when none is.
  func frame(of spec: PDFTextMarkSpec) -> CGRect? {
    guard let pdfView, let document = pdfView.document else { return nil }
    let visible = Set(pdfView.visiblePages.map { document.index(for: $0) })
    for entry in spec.pages where visible.contains(entry.page) {
      guard let page = document.page(at: entry.page) else { continue }
      let box = page.bounds(for: .cropBox)
      let rects = entry.rects.compactMap { PDFTextGeometry.pageRect($0, box: box) }.map { pdfView.convert($0, from: page) }
      if let first = rects.first { return rects.dropFirst().reduce(first) { $0.union($1) } }
    }
    return nil
  }

  func frame(of id: String) -> CGRect? { marks.first { $0.id == id }.flatMap(frame(of:)) }

  /// One VoiceOver element per mark on a page on screen, reading its kind, colour and quoted text; activating it opens
  /// it as a tap would.
  func accessibilityElements(in container: UIView, activate: @escaping (String) -> Void) -> [UIAccessibilityElement] {
    guard let pdfView, let document = pdfView.document else { return [] }
    let visible = Set(pdfView.visiblePages.map { document.index(for: $0) })
    let shown = marks.filter { spec in spec.pages.contains { visible.contains($0.page) } }
    let key = shown.map { "\($0.id) \($0.label)" }
    if let elements, elements.key == key { return elements.list }
    let list = shown.map { spec in
      let element = PDFMarkAccessibilityElement(accessibilityContainer: container)
      element.accessibilityLabel = spec.label
      element.accessibilityTraits = .button
      element.frameInView = { [weak self, weak container, weak pdfView] in
        guard let self, let container, let pdfView, let rect = self.frame(of: spec) else { return .zero }
        return container.convert(rect, from: pdfView)
      }
      element.activate = { activate(spec.id) }
      return element
    }
    elements = (key, list)
    return list
  }

  /// `#rrggbb`; anything else is the browser's yellow.
  static func color(_ hex: String) -> UIColor {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return UIColor(red: 0.98, green: 0.8, blue: 0.08, alpha: 1) }
    return UIColor(red: CGFloat((value >> 16) & 0xff) / 255, green: CGFloat((value >> 8) & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
  }
}

/// A mark for VoiceOver, placed where the mark is on screen whenever it is asked.
final class PDFMarkAccessibilityElement: UIAccessibilityElement {
  var frameInView: () -> CGRect = { .zero }
  var activate: () -> Void = {}

  override var accessibilityFrameInContainerSpace: CGRect {
    get { frameInView() }
    set {}
  }

  override func accessibilityActivate() -> Bool {
    activate()
    return true
  }
}
