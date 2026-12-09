import ExpoModulesCore
import PDFKit
import PencilKit

@MainActor private protocol StudyInkEvents: AnyObject {
  var onCommit: EventDispatcher { get }
  var onInkError: EventDispatcher { get }
  var onReady: EventDispatcher { get }
}

@MainActor class StudyInkView: ExpoView {
  private var events: (any StudyInkEvents)? { self as? any StudyInkEvents }
  private(set) var items = [InkItem]()
  private var pending = [InkUpdate]()
  private var lastUpdate: String?
  private var ready = false
  private var scriptIndex: Int?
  private var submittedIndex: Int?

  var canvases: [InkCanvas] { [] }
  var scriptCanvas: InkCanvas? { canvases.first }
  var toolState = InkToolState() {
    didSet { for canvas in canvases { canvas.currentTool = toolState } }
  }
  var navigating = false {
    didSet { for canvas in canvases { canvas.isDrawingEnabled = !navigating } }
  }

  func setTool(_ json: String?) {
    guard let json else { toolState = InkToolState(); return }
    do { toolState = try JSONDecoder().decode(InkToolState.self, from: Data(json.utf8)) }
    catch { report(error) }
  }

  func setUpdate(_ json: String?) {
    guard let json else { return }
    do {
      let update = try JSONDecoder().decode(InkUpdate.self, from: Data(json.utf8))
      guard update.id != lastUpdate else { return }
      lastUpdate = update.id
      pending.append(update)
      applyPending()
    } catch { report(error) }
  }

  private func applyPending() {
    guard !canvases.contains(where: \.busy) else { return }
    let updates = pending
    pending = []
    for update in updates {
      do {
        let next = try applyInkEdits(update.edits, to: update.clear == true ? [] : items)
        for item in next {
          if let anchor = item.anchor { try anchor.validate() }
          else if let payload = item.payload {
            try payload.validate()
            _ = try InkCodec.decodeBase64(payload.data)
          } else { throw InkFailure("Missing study ink item") }
        }
        items = next
        refresh()
      } catch { report(error) }
    }
  }

  func bind(_ canvas: InkCanvas) {
    canvas.currentTool = toolState
    canvas.isDrawingEnabled = !navigating
    canvas.onError = { [weak self] in self?.report($0) }
    canvas.onIdle = { [weak self] in self?.applyPending() }
    canvas.onEdit = { [weak self] commit in
      guard let self else { return }
      let changedIDs = Set(commit.edits.compactMap(\.replace))
      if !changedIDs.isEmpty, self.pending.contains(where: { update in
        update.clear == true || update.edits.contains { edit in
          edit.replace.map(changedIDs.contains) == true || edit.items.contains { changedIDs.contains($0.id) }
        }
      }) { throw InkFailure("Ink changed while erasing. Retry on the latest drawing.") }
      let next = try applyInkEdits(commit.edits, to: self.items)
      let encoded = try JSONEncoder().encode(commit)
      self.items = next
      self.events?.onCommit(["json": String(decoding: encoded, as: UTF8.self)])
      self.didCommit()
    }
  }

  func refresh() {}
  func didCommit() {}

  func markReady() {
    if !ready { ready = true; events?.onReady() }
    DispatchQueue.main.async { [weak self] in self?.attemptScript() }
  }

  func setScript(_ index: Int?) {
    #if targetEnvironment(simulator)
    scriptIndex = index
    DispatchQueue.main.async { [weak self] in self?.attemptScript() }
    #endif
  }

  private func attemptScript() {
    guard ready, let scriptIndex, submittedIndex != scriptIndex,
          let canvas = scriptCanvas, canvas.window != nil, !canvas.busy, !canvas.bounds.isEmpty else { return }
    submittedIndex = scriptIndex
    let dimensions = canvas.bounds.size
    let x = dimensions.width * 0.18
    let y = dimensions.height * (0.25 + 0.025 * Double(scriptIndex % 18))
    let samples = (0..<40).map { index in
      let t = Double(index) / 39
      let location = CGPoint(x: x + t * dimensions.width * 0.58, y: y + sin(t * 11) * min(13, dimensions.height / 18))
      let diameter = 3.0 + 1.1 * sin(t * 5)
      return PKStrokePoint(location: location, timeOffset: t / 4, size: CGSize(width: diameter, height: diameter),
                           opacity: 1, force: 0.55 + 0.3 * sin(t * 5), azimuth: t, altitude: 1.1)
    }
    let path = PKStrokePath(controlPoints: samples, creationDate: Date())
    let color = scriptIndex % 2 == 0 ? "#2563eb" : "#db2777"
    let stroke = PKStroke(ink: PKInk(.pen, color: PencilInk.color(color)), path: path)
    do { try canvas.submitScripted(stroke, tool: InkToolState(color: color, width: 4)) }
    catch { report(error) }
  }

  func report(_ error: Error) { events?.onInkError(["message": error.localizedDescription]) }
}

@MainActor final class StudyPDFView: StudyInkView, @preconcurrency PDFPageOverlayViewProvider, StudyInkEvents {
  // Expo looks up event dispatchers on the concrete view with Mirror.
  let onCommit = EventDispatcher()
  let onInkError = EventDispatcher()
  let onReady = EventDispatcher()
  private let pdfView = PDFView()
  private var active = [PDFPage: PDFInkOverlay]()
  private var spaces = [PDFPage: PDFInkSpace]()
  private var selectedPage = 0
  private var loadedURL: URL?
  private var needsFit = true
  override var canvases: [InkCanvas] { active.values.map(\.canvas) }
  override var scriptCanvas: InkCanvas? {
    guard let page = pdfView.currentPage, pdfView.document?.index(for: page) == selectedPage,
          spaces[page] != nil else { return nil }
    return active[page]?.canvas
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    pdfView.displayMode = .singlePage
    pdfView.displayBox = .cropBox
    pdfView.pageOverlayViewProvider = self
    pdfView.isInMarkupMode = true
    pdfView.backgroundColor = UIColor(white: 0.88, alpha: 1)
    addSubview(pdfView)
  }

  func setPDF(_ localFile: String?) {
    let url = localFile.map { URL(string: $0) } ?? StudyInkResources.url("Sample", extension: "pdf")
    guard loadedURL != url || pdfView.document == nil else { return }
    guard let url, url.isFileURL, let document = PDFDocument(url: url), document.pageCount > 0 else {
      report(InkFailure("Could not load a local PDF")); return
    }
    loadedURL = url
    active.removeAll()
    spaces.removeAll()
    pdfView.document = document
    needsFit = true
    goToSelectedPage()
    setNeedsLayout()
  }

  func select(_ page: Int) { selectedPage = page; goToSelectedPage() }

  private func goToSelectedPage() {
    guard let document = pdfView.document, (0..<document.pageCount).contains(selectedPage),
          let page = document.page(at: selectedPage), pdfView.currentPage != page else { return }
    pdfView.go(to: page)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let changed = pdfView.bounds.size != bounds.size
    pdfView.frame = bounds
    if pdfView.document == nil { setPDF(nil) }
    if (changed || needsFit), !bounds.isEmpty {
      pdfView.layoutIfNeeded()
      let fit = pdfView.scaleFactorForSizeToFit
      if fit > 0 {
        pdfView.minScaleFactor = fit * 0.6
        pdfView.maxScaleFactor = fit * 8
        pdfView.scaleFactor = fit
        needsFit = false
      }
    }
    for page in active.keys { sync(page, force: false) }
  }

  func pdfView(_ view: PDFView, overlayViewFor page: PDFPage) -> UIView? {
    if let overlay = active[page] { return overlay }
    let overlay = PDFInkOverlay(page: page)
    active[page] = overlay
    bind(overlay.canvas)
    overlay.canvas.onLayout = { [weak self, weak page] in if let page { self?.sync(page, force: false) } }
    return overlay
  }

  func pdfView(_ pdfView: PDFView, willDisplayOverlayView overlayView: UIView, for page: PDFPage) {
    // PDFKit attaches and rotates the overlay during its layout pass.
    DispatchQueue.main.async { [weak self, weak page] in if let page { self?.sync(page, force: false) } }
  }

  func pdfView(_ pdfView: PDFView, willEndDisplayingOverlayView overlayView: UIView, for page: PDFPage) {
    if active[page] === overlayView { active[page] = nil; spaces[page] = nil }
  }

  override func refresh() { for page in active.keys { sync(page, force: true) } }

  override func didCommit() {
    guard let document = pdfView.document else { return }
    for (page, overlay) in active {
      if let space = spaces[page] { overlay.projectFile(itemsOnPage(document.index(for: page)), space: space) }
    }
  }

  private func itemsOnPage(_ index: Int) -> [InkItem] {
    items.filter { $0.anchor?.pages.first?.page == index }
  }

  private func sync(_ page: PDFPage, force: Bool) {
    guard let overlay = active[page], overlay.canvas.window != nil, !overlay.canvas.busy, !overlay.canvas.bounds.isEmpty,
          let index = pdfView.document?.index(for: page), index != NSNotFound,
          let space = PDFInkSpace(page: page, viewer: pdfView, canvas: overlay.canvas) else { return }
    if !force, let previous = spaces[page], space.isClose(to: previous) { return }
    do {
      let pageItems = itemsOnPage(index)
      overlay.projectFile(pageItems, space: space)
      try overlay.canvas.project(pageItems, space: .pdf(page: index, space: space))
      spaces[page] = space
      if index == selectedPage { markReady() }
    } catch { report(error) }
  }
}


@MainActor private final class PDFInkOverlay: UIView {
  let canvas = InkCanvas(frame: .zero)
  private let page: PDFPage
  private var paths: [(path: CGPath, color: CGColor, highlight: Bool)] = []
  private var pdfToCanvas = CGAffineTransform.identity
  private var showsPortableInk = true

  init(page: PDFPage) {
    self.page = page
    super.init(frame: .zero)
    isOpaque = false
    backgroundColor = .clear
    clipsToBounds = true
    addSubview(canvas)
    canvas.rendersPortableInk = true
    canvas.onPortableVisibility = { [weak self] visible in
      self?.showsPortableInk = visible
      self?.setNeedsDisplay()
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func layoutSubviews() {
    super.layoutSubviews()
    canvas.frame = bounds
  }

  func projectFile(_ items: [InkItem], space: PDFInkSpace) {
    paths = items.flatMap { $0.anchor?.strokes ?? [] }.map { stroke in
      let highlight = stroke.tool == .highlighter
      let color = PencilInk.color(FileInkStroke.palette[stroke.color] ?? stroke.color)
      let fill = highlight ? color.withAlphaComponent(color.cgColor.alpha * 0.4) : color
      return (FileInkOutline.path(stroke, space: space), fill.cgColor, highlight)
    }
    let box = page.bounds(for: .cropBox)
    let pdfToNormalized = CGAffineTransform(a: 1 / box.width, b: 0, c: 0, d: -1 / box.height,
                                            tx: -box.minX / box.width, ty: box.maxY / box.height)
    pdfToCanvas = pdfToNormalized.concatenating(space.normalizedToCanvas)
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard showsPortableInk, !paths.isEmpty, let context = UIGraphicsGetCurrentContext() else { return }
    // UIKit composites this view over PDFKit. Redraw only the source beneath
    // highlighters so multiply also affects text and scanned pixels on the page.
    let highlights = paths.filter(\.highlight)
    if !highlights.isEmpty, let pageRef = page.pageRef {
      let coverage = CGMutablePath()
      for ink in highlights { coverage.addPath(ink.path) }
      context.saveGState()
      context.addPath(coverage)
      context.clip()
      context.setFillColor(UIColor.white.cgColor)
      context.fill(bounds)
      context.concatenate(pdfToCanvas)
      context.drawPDFPage(pageRef)
      context.restoreGState()
    }
    for ink in paths {
      context.addPath(ink.path)
      context.setFillColor(ink.color)
      context.setBlendMode(ink.highlight ? .multiply : .normal)
      context.fillPath()
    }
  }
}

@MainActor final class StudySurfaceView: StudyInkView, UIGestureRecognizerDelegate, StudyInkEvents {
  let onCommit = EventDispatcher()
  let onInkError = EventDispatcher()
  let onReady = EventDispatcher()
  private let canvas = InkCanvas(frame: .zero)
  private let paper = InkPaperView()
  private var lastBounds = CGRect.zero
  private var zoom: CGFloat = 1
  private var pan = CGPoint.zero
  var isBoard = false {
    didSet { if oldValue != isBoard { setNeedsLayout(); lastBounds = .zero } }
  }
  override var canvases: [InkCanvas] { [canvas] }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = UIColor(white: 0.9, alpha: 1)
    clipsToBounds = true
    addSubview(paper)
    addSubview(canvas)
    canvas.rendersPortableInk = true
    canvas.onPortableVisibility = { [weak self] visible in
      self?.paper.showsInk = visible
      self?.paper.setNeedsDisplay()
    }
    bind(canvas)
    let pan = UIPanGestureRecognizer(target: self, action: #selector(panCamera(_:)))
    pan.delegate = self
    addGestureRecognizer(pan)
    let pinch = UIPinchGestureRecognizer(target: self, action: #selector(magnify(_:)))
    pinch.delegate = self
    addGestureRecognizer(pinch)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds != lastBounds, !bounds.isEmpty, !canvas.busy else { return }
    lastBounds = bounds
    if isBoard { canvas.frame = bounds }
    else {
      let width = min(bounds.width, bounds.height * 1000 / 1414.2)
      let height = width * 1414.2 / 1000
      canvas.frame = CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
    }
    paper.frame = canvas.frame
    refresh()
    markReady()
  }

  override func refresh() {
    guard !canvas.bounds.isEmpty else { return }
    let scale = isBoard ? 0.6 * zoom : canvas.bounds.width / 1000
    let origin = isBoard ? CGPoint(x: canvas.bounds.midX + pan.x, y: canvas.bounds.midY + pan.y) : .zero
    paper.isBoard = isBoard
    paper.origin = origin
    paper.spacing = isBoard ? 50 * scale : 33.33 * scale
    paper.worldScale = scale
    updatePaper()
    do { try canvas.project(items, space: .surface(scale: scale, origin: origin)) }
    catch { report(error) }
  }

  override func didCommit() { updatePaper() }

  private func updatePaper() {
    do { try paper.setInk(items.compactMap(\.payload)) }
    catch { report(error) }
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    isBoard && navigating && !canvas.busy
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
    navigating && other.view === self
  }

  @objc private func panCamera(_ recognizer: UIPanGestureRecognizer) {
    let delta = recognizer.translation(in: self)
    pan.x += delta.x; pan.y += delta.y
    recognizer.setTranslation(.zero, in: self)
    refresh()
  }

  @objc private func magnify(_ recognizer: UIPinchGestureRecognizer) {
    let next = min(4, max(0.25, zoom * recognizer.scale))
    let ratio = next / zoom
    let focus = recognizer.location(in: canvas)
    pan.x = focus.x - canvas.bounds.midX + (canvas.bounds.midX + pan.x - focus.x) * ratio
    pan.y = focus.y - canvas.bounds.midY + (canvas.bounds.midY + pan.y - focus.y) * ratio
    zoom = next
    recognizer.scale = 1
    refresh()
  }
}

@MainActor private final class InkPaperView: UIView {
  var spacing: CGFloat = 20
  var origin = CGPoint.zero
  var isBoard = false
  var showsInk = true
  var worldScale: CGFloat = 1
  private var ink: [(path: CGPath, color: CGColor, transform: CGAffineTransform, mode: CGBlendMode)] = []
  private var payloads = [InkItem.Payload]()

  func setInk(_ next: [InkItem.Payload]) throws {
    if next != payloads {
      ink = try next.map { payload in
        let stroke = try InkCodec.decodeBase64(payload.data)
        return (SurfaceOutline.path(stroke), PencilInk.color(stroke.color).cgColor, payload.matrix,
                stroke.blend == .multiply ? .multiply : .normal)
      }
      payloads = next
    }
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext(), spacing >= 2 else { return }
    context.setFillColor(UIColor(white: 0.995, alpha: 1).cgColor)
    context.fill(bounds)
    let stroke = UIColor(red: 0.82, green: 0.86, blue: 0.91, alpha: 1).cgColor
    if isBoard {
      context.setFillColor(stroke)
      let x = origin.x - floor(origin.x / spacing) * spacing
      let y = origin.y - floor(origin.y / spacing) * spacing
      for row in stride(from: y, to: bounds.height, by: spacing) {
        for column in stride(from: x, to: bounds.width, by: spacing) {
          context.fillEllipse(in: CGRect(x: column - 0.7, y: row - 0.7, width: 1.4, height: 1.4))
        }
      }
    } else {
      context.setStrokeColor(stroke)
      context.setLineWidth(0.5)
      for row in stride(from: spacing, to: bounds.height, by: spacing) {
        context.move(to: CGPoint(x: 0, y: row))
        context.addLine(to: CGPoint(x: bounds.width, y: row))
      }
      context.strokePath()
    }
    if showsInk {
      context.translateBy(x: origin.x, y: origin.y)
      context.scaleBy(x: worldScale, y: worldScale)
      for item in ink {
        context.saveGState()
        context.concatenate(item.transform)
        context.addPath(item.path)
        context.setFillColor(item.color)
        context.setBlendMode(item.mode)
        context.fillPath()
        context.restoreGState()
      }
    }
  }
}
