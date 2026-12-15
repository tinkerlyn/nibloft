import ExpoModulesCore
import PDFKit
import PencilKit

@MainActor private protocol StudyInkEvents: AnyObject {
  var onCommit: EventDispatcher { get }
  var onInkError: EventDispatcher { get }
  var onReady: EventDispatcher { get }
}

@MainActor class StudyInkView: ExpoView, InkUndoTarget, InkViewHost {
  private var events: (any StudyInkEvents)? { self as? any StudyInkEvents }
  /// The items, updates, commits and undo history (InkViewModel.swift).
  private lazy var model: InkViewModel = {
    let model = InkViewModel()
    model.host = self
    return model
  }()
  var items: [InkItem] { model.items }
  private var ready = false
  private var scriptIndex: Int?
  private var submittedIndex: Int?
  /// Apple's tool picker, when the page asked for one (`palette`).
  private(set) var picker: InkToolPickerController?
  private(set) var paletteConfig: InkPaletteConfig?
  /// Where commits go while the view leaves the screen (src/ink/channel.ts).
  var channel: String?

  var canvases: [InkCanvas] { [] }
  var scriptCanvas: InkCanvas? { canvases.first }
  /// The canvas the tool picker belongs to: the one on screen.
  var activeCanvas: InkCanvas? { canvases.first }
  var toolState = InkToolState() {
    didSet { for canvas in canvases { canvas.currentTool = toolState }; toolChanged() }
  }
  var navigating = false {
    didSet { updateDrawing() }
  }
  var readOnly = false {
    didSet { model.readOnly = readOnly; updateDrawing() }
  }
  /// The app's appearance (it can differ from the system's).
  var dark = false {
    didSet { if oldValue != dark { appearanceChanged() } }
  }
  /// Whether this view's pane is focused. Only a focused view takes the tool picker and the undo target by itself; a
  /// view in the other pane takes them when the Pencil touches it.
  var paneFocused = true {
    didSet {
      guard oldValue != paneFocused else { return }
      if paneFocused { showPicker() } else { for canvas in canvases where canvas.isFirstResponder { canvas.resignFirstResponder() } }
    }
  }

  func paletteConfigured() {}
  func updateDrawing() {
    for canvas in canvases { canvas.drawingAllowed = !navigating && !readOnly }
    showPicker()
  }
  func toolChanged() {}
  func appearanceChanged() {}

  func setTool(_ json: String?) {
    guard paletteConfig == nil else { return }
    guard let json else { toolState = InkToolState(); return }
    do { toolState = try JSONDecoder().decode(InkToolState.self, from: Data(json.utf8)) }
    catch { report(error) }
  }

  func setPalette(_ json: String?) {
    guard let json else {
      paletteConfig = nil
      for canvas in canvases { picker?.picker.setVisible(false, forFirstResponder: canvas) }
      picker = nil
      return
    }
    do {
      let config = try JSONDecoder().decode(InkPaletteConfig.self, from: Data(json.utf8))
      guard config != paletteConfig else { return }
      paletteConfig = config
      model.requiresSettlement = config.settles
      if let picker, picker.file == config.isFile {
        picker.config = config
      } else {
        let picker = InkToolPickerController(config: config)
        picker.onChange = { [weak self] state in self?.toolState = state }
        picker.onFingerDrawing = { [weak self] value in self?.toolState.fingerDrawing = value }
        picker.onRuler = { [weak self] active in self?.canvases.forEach { $0.isRulerActive = active } }
        picker.onUndo = { [weak self] in self?.undo() }
        picker.onRedo = { [weak self] in self?.redo() }
        picker.canUndo = { [weak self] in self?.canUndoInk ?? false }
        picker.canRedo = { [weak self] in self?.canRedoInk ?? false }
        self.picker = picker
        toolState = picker.initialState
        for canvas in canvases { canvas.isRulerActive = picker.picker.isRulerActive }
      }
      paletteConfigured()
      readOnly = !config.editable
    } catch { report(error) }
  }

  /// Shows the picker whenever one of this view's canvases is first responder, and makes the visible one first
  /// responder when this view's pane is focused. Hidden on a read-only page. A view appearing in the other pane (a PDF
  /// page scrolled into view, a page opened beside) leaves the picker and the undo target where they are.
  func showPicker() {
    guard let picker else { return }
    let visible = !readOnly
    for canvas in canvases { picker.picker.setVisible(visible, forFirstResponder: canvas) }
    guard visible, paneFocused, let canvas = activeCanvas, canvas.window != nil, !canvas.isFirstResponder else { return }
    canvas.becomeFirstResponder()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { DispatchQueue.main.async { [weak self] in self?.showPicker() } }
  }

  /// Leaving the screen (another sheet, the page closed): commits JavaScript has not confirmed are sent again and a
  /// finished eraser change or a stroke not yet captured is committed now. React has usually unmounted the view by then, so
  /// they go through the module (`channel`); JavaScript keeps each commit once.
  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil, window != nil {
      model.detach { for canvas in canvases { canvas.flushPendingEdits() } }
    }
    super.willMove(toWindow: newWindow)
  }

  func setUpdate(_ json: String?) {
    guard let json else { return }
    model.setUpdate(json)
  }

  func bind(_ canvas: InkCanvas) {
    canvas.currentTool = toolState
    canvas.drawingAllowed = !navigating && !readOnly
    canvas.inkUndo.target = self
    canvas.isRulerActive = picker?.picker.isRulerActive ?? false
    picker?.picker.setVisible(!readOnly, forFirstResponder: canvas)
    canvas.onError = { [weak self] in self?.report($0) }
    canvas.onIdle = { [weak self] in self?.model.idle() }
    canvas.onReproject = { [weak self] in self?.refresh() }
    canvas.onVisualChange = { [weak self] in self?.didCommit() }
    canvas.onEdit = { [weak self] commit in try self?.model.edit(commit) }
  }

  var canUndoInk: Bool { model.canUndo }
  var canRedoInk: Bool { model.canRedo }

  func undo() { model.undo() }
  func redo() { model.redo() }

  // MARK: InkViewHost

  var inkBusy: Bool { canvases.contains(where: \.busy) }
  var inkOffScreen: Bool { window == nil }
  var inkClockMs: Double { InkCanvas.clockMs() }
  var inkUndoDropped: String { (paletteConfig ?? InkPaletteConfig(kind: .notebook)).label("undoDropped") }

  func inkSend(_ json: String, detached: Bool) {
    if let channel, detached {
      // The view's own events no longer reach JavaScript once React unmounted it.
      StudyInkModule.detachedCommit(channel: channel, json: json)
    } else {
      events?.onCommit(["json": json])
    }
  }

  func inkResend(_ json: String) {
    if let channel { StudyInkModule.detachedCommit(channel: channel, json: json) }
  }

  func inkRefresh() { refresh() }

  func inkUndoChanged() {
    for canvas in canvases { canvas.inkUndo.announce() }
  }

  func inkReport(_ error: Error) { report(error) }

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
    NotificationCenter.default.addObserver(self, selector: #selector(pageChanged), name: .PDFViewPageChanged, object: pdfView)
  }

  override var activeCanvas: InkCanvas? { pdfView.currentPage.flatMap { active[$0]?.canvas } ?? canvases.first }

  /// The picker follows the page on screen: its canvas becomes first responder.
  @objc private func pageChanged() { showPicker() }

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
    pdfView.backgroundColor = dark ? UIColor(white: 0.16, alpha: 1) : UIColor(white: 0.88, alpha: 1)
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
    overlay.canvas.currentTool = toolState
    overlay.canvas.onLayout = { [weak self, weak page] in if let page { self?.sync(page, force: false) } }
    return overlay
  }

  func pdfView(_ pdfView: PDFView, willDisplayOverlayView overlayView: UIView, for page: PDFPage) {
    // PDFKit attaches and rotates the overlay during its layout pass.
    DispatchQueue.main.async { [weak self, weak page] in
      if let page { self?.sync(page, force: false) }
      self?.showPicker()
    }
  }

  func pdfView(_ pdfView: PDFView, willEndDisplayingOverlayView overlayView: UIView, for page: PDFPage) {
    guard let overlay = active[page], overlay === overlayView else { return }
    // A finished eraser change or a stroke still to be captured is committed before the canvas of a page scrolled away goes.
    overlay.canvas.flushPendingEdits()
    active[page] = nil
    spaces[page] = nil
  }

  override func refresh() { for page in active.keys { sync(page, force: true) } }

  override func appearanceChanged() { setNeedsLayout() }

  /// A File page scrolls through its pages; the prototype shows one page at a time.
  override func paletteConfigured() {
    guard pdfView.displayMode != .singlePageContinuous else { return }
    pdfView.displayMode = .singlePageContinuous
    pdfView.displayDirection = .vertical
    needsFit = true
    setNeedsLayout()
  }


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
      overlay.canvas.toolScale = space.pageWidth / max(1, page.bounds(for: .cropBox).width)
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


/// A Notebook sheet's paper (docs/SURFACE_SYNC.md "Scopes"), as apps/web/src/surface/notebook/paper.ts draws it.
struct SheetPaper: Decodable, Equatable {
  var kind = "ruled"
  var spacing: Double?
  var margin: Double?
  var color: String?
  var height: Double = 1414.2

  private enum CodingKeys: String, CodingKey { case kind, spacing, margin, color, height }

  init() {}

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "blank"
    spacing = try? container.decodeIfPresent(Double.self, forKey: .spacing)
    margin = try? container.decodeIfPresent(Double.self, forKey: .margin)
    color = try? container.decodeIfPresent(String.self, forKey: .color)
    height = (try? container.decodeIfPresent(Double.self, forKey: .height)) ?? 1414.2
  }

  static let defaultSpacing = ["ruled": 33.33, "grid": 23.81, "dotted": 23.81]

  /// `paperGeometry` of the web: rows and columns in sheet units, whether they are dots, and a ruled margin.
  func geometry(width: Double = 1000) -> (rows: [Double], columns: [Double], dots: Bool, margin: Double?) {
    guard let fallback = Self.defaultSpacing[kind] else { return ([], [], false, nil) }
    let gap = min(500, max(5, spacing.flatMap { $0.isFinite ? $0 : nil } ?? fallback))
    if kind == "ruled" {
      let rows = Array(stride(from: gap * 3, through: height - gap + 1e-6, by: gap))
      let rule = margin.flatMap { $0 > 0 && $0 < width ? $0 : nil }
      return (rows, [], false, rule)
    }
    func along(_ length: Double) -> [Double] {
      let remainder = length.truncatingRemainder(dividingBy: gap) / 2
      let start = remainder == 0 ? gap : remainder
      return Array(stride(from: start, to: length - 1e-6, by: gap)).filter { $0 > 1e-6 }
    }
    return (along(height), along(width), kind == "dotted", nil)
  }
}

/// Notebook (one sheet, fitted to the width) and Whiteboard (an endless board). Fingers move and zoom: one finger
/// when fingers do not draw, two when they do; pinch always.
@MainActor final class StudySurfaceView: StudyInkView, UIGestureRecognizerDelegate, StudyInkEvents {
  let onCommit = EventDispatcher()
  let onInkError = EventDispatcher()
  let onReady = EventDispatcher()
  private let canvas = InkCanvas(frame: .zero)
  private let paper = InkPaperView()
  private var lastBounds = CGRect.zero
  private var zoom: CGFloat = 1
  private var pan = CGPoint.zero
  private var gestureStart: (zoom: CGFloat, pan: CGPoint, focus: CGPoint)?
  private var portableVisible = true
  private let panRecognizer = UIPanGestureRecognizer()
  private let pinchRecognizer = UIPinchGestureRecognizer()
  private var scale: CGFloat = 1
  private var origin = CGPoint.zero
  var isBoard = false {
    didSet { if oldValue != isBoard { zoom = 1; pan = .zero; lastBounds = .zero; setNeedsLayout() } }
  }
  var sheet = SheetPaper() {
    didSet { if oldValue != sheet { lastBounds = .zero; setNeedsLayout() } }
  }
  override var canvases: [InkCanvas] { [canvas] }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = true
    addSubview(paper)
    addSubview(canvas)
    canvas.rendersPortableInk = true
    canvas.onPortableVisibility = { [weak self] visible in
      guard let self else { return }
      self.portableVisible = visible
      self.paper.showsInk = visible || self.gestureStart != nil
      self.paper.setNeedsDisplay()
    }
    bind(canvas)
    for recognizer in [panRecognizer as UIGestureRecognizer, pinchRecognizer] {
      recognizer.delegate = self
      recognizer.allowedTouchTypes = [UITouch.TouchType.direct.rawValue as NSNumber]
      addGestureRecognizer(recognizer)
    }
    panRecognizer.addTarget(self, action: #selector(moved(_:)))
    pinchRecognizer.addTarget(self, action: #selector(moved(_:)))
    panRecognizer.maximumNumberOfTouches = 2
    toolChanged()
  }

  func setSheet(_ json: String?) {
    guard let json, let data = json.data(using: .utf8) else { return }
    do { sheet = try JSONDecoder().decode(SheetPaper.self, from: data) } catch { report(error) }
  }

  override func toolChanged() {
    panRecognizer.minimumNumberOfTouches = navigating || !canvas.fingerDraws ? 1 : 2
  }

  override var navigating: Bool {
    didSet { toolChanged() }
  }

  override func appearanceChanged() {
    canvas.dark = isBoard && dark
    paper.dark = dark
    paper.board = isBoard
    refresh()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds != lastBounds, !bounds.isEmpty, !canvas.busy else { return }
    lastBounds = bounds
    place()
    refresh()
    markReady()
  }

  private var fit: CGFloat { max(min(bounds.width - 32, 960), 100) / 1000 }

  /// Keeps the camera in range: a sheet stays on screen, a board within the web's zoom range (0.1–8).
  private func clamp() {
    if isBoard {
      zoom = min(8, max(0.1, zoom))
      return
    }
    zoom = min(4, max(1, zoom))
    let width = 1000 * fit * zoom, height = sheet.height * fit * zoom
    let spareX = max(0, width - (bounds.width - 32)) / 2
    pan.x = min(spareX, max(-spareX, pan.x))
    pan.y = min(0, max(min(0, bounds.height - 32 - height), pan.y))
  }

  /// Lays out the camera: screen = world × scale + origin, in canvas coordinates.
  private func place() {
    clamp()
    if isBoard {
      scale = zoom
      canvas.frame = bounds
      origin = CGPoint(x: bounds.midX + pan.x, y: bounds.midY + pan.y)
      paper.frame = bounds
    } else {
      scale = fit * zoom
      let width = 1000 * scale, height = sheet.height * scale
      canvas.frame = CGRect(x: bounds.midX - width / 2 + pan.x, y: 16 + pan.y, width: width, height: height)
      origin = .zero
      paper.frame = canvas.frame
    }
    paper.board = isBoard
    paper.sheet = sheet
    paper.origin = origin
    paper.worldScale = scale
    paper.setNeedsDisplay()
    canvas.toolScale = scale
  }

  override func refresh() {
    guard !canvas.bounds.isEmpty else { return }
    canvas.dark = isBoard && dark
    paper.dark = dark
    updatePaper()
    do { try canvas.project(items, space: .surface(scale: scale, origin: origin, dark: isBoard && dark)) }
    catch { report(error) }
  }

  override func didCommit() { updatePaper() }

  private func updatePaper() {
    do { try paper.setInk(items.compactMap(\.payload)) }
    catch { report(error) }
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === panRecognizer || gestureRecognizer === pinchRecognizer else { return true }
    // A second finger turns a finger stroke that just started into a move: drop the stroke.
    if canvas.busy {
      guard canvas.fingerDraws, gestureRecognizer.numberOfTouches >= 2 else { return false }
      canvas.drawingGestureRecognizer.isEnabled = false
      canvas.drawingGestureRecognizer.isEnabled = true
    }
    return true
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
    (gestureRecognizer === panRecognizer && other === pinchRecognizer) || (gestureRecognizer === pinchRecognizer && other === panRecognizer)
  }

  @objc private func moved(_ recognizer: UIGestureRecognizer) {
    switch recognizer.state {
    case .began:
      if gestureStart == nil {
        gestureStart = (zoom, pan, recognizer.location(in: self))
        panRecognizer.setTranslation(.zero, in: self)
        pinchRecognizer.scale = 1
        // Committed ink is drawn by the paper while moving; the canvas catches up when the fingers lift.
        canvas.isHidden = true
        paper.showsInk = true
      }
    case .changed:
      guard let start = gestureStart else { return }
      let translation = panRecognizer.translation(in: self)
      let factor = pinchRecognizer.state == .changed || pinchRecognizer.state == .began ? pinchRecognizer.scale : 1
      // Keep the world point under the gesture's first focus under the fingers.
      let nextZoom = start.zoom * factor
      let ratio = nextZoom / start.zoom
      if isBoard {
        let anchor = CGPoint(x: start.focus.x - bounds.midX, y: start.focus.y - bounds.midY)
        pan = CGPoint(x: anchor.x - (anchor.x - start.pan.x) * ratio + translation.x,
                      y: anchor.y - (anchor.y - start.pan.y) * ratio + translation.y)
      } else {
        let anchor = CGPoint(x: start.focus.x - bounds.midX, y: start.focus.y - 16)
        pan = CGPoint(x: anchor.x - (anchor.x - start.pan.x) * ratio + translation.x,
                      y: anchor.y - (anchor.y - start.pan.y) * ratio + translation.y)
      }
      zoom = nextZoom
      place()
    case .ended, .cancelled, .failed:
      let other = recognizer === panRecognizer ? pinchRecognizer as UIGestureRecognizer : panRecognizer
      guard ![.began, .changed].contains(other.state), gestureStart != nil else { return }
      gestureStart = nil
      canvas.isHidden = false
      paper.showsInk = portableVisible
      place()
      refresh()
    default: break
    }
  }
}

@MainActor private final class InkPaperView: UIView {
  var board = false
  var sheet = SheetPaper()
  var dark = false
  var origin = CGPoint.zero
  var showsInk = true
  var worldScale: CGFloat = 1
  private var ink: [(path: CGPath, color: String, transform: CGAffineTransform, multiply: Bool)] = []
  private var payloads = [InkItem.Payload]()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    contentMode = .redraw
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  func setInk(_ next: [InkItem.Payload]) throws {
    if next != payloads {
      ink = try next.map { payload in
        let stroke = try InkCodec.decodeBase64(payload.data)
        return (SurfaceOutline.path(stroke), stroke.color, payload.matrix, stroke.blend == .multiply)
      }
      payloads = next
    }
    setNeedsDisplay()
  }

  private static func rgba(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat) -> CGColor {
    UIColor(red: r / 255, green: g / 255, blue: b / 255, alpha: a).cgColor
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext() else { return }
    // Notebook paper stays light, as the web's does unless dark paper is asked for (paper.ts `paperColors`).
    let inkDark = board && dark
    if board {
      context.setFillColor(dark ? Self.rgba(24, 24, 27, 1) : UIColor.white.cgColor)
      context.fill(bounds)
      // tiles.ts `dotSpacing`: 20 units, doubled or halved to stay 14–28 points apart.
      var spacing: CGFloat = 20
      while spacing * worldScale < 14 { spacing *= 2 }
      while spacing * worldScale >= 28 { spacing /= 2 }
      let step = spacing * worldScale
      context.setFillColor(dark ? Self.rgba(255, 255, 255, 0.14) : Self.rgba(24, 24, 27, 0.16))
      let x0 = origin.x - floor(origin.x / step) * step, y0 = origin.y - floor(origin.y / step) * step
      for y in stride(from: y0, to: bounds.height + 1, by: step) {
        for x in stride(from: x0, to: bounds.width + 1, by: step) {
          context.fill(CGRect(x: x - 0.9, y: y - 0.9, width: 1.8, height: 1.8))
        }
      }
    } else {
      context.setFillColor(UIColor.white.cgColor)
      context.fill(bounds)
      let geometry = sheet.geometry()
      let custom = sheet.color.map { PencilInk.color($0).cgColor }
      let line = max(1 / max(1, contentScaleFactor), 0.6 * worldScale)
      if geometry.dots {
        context.setFillColor(custom ?? Self.rgba(90, 100, 120, 0.45))
        let radius = max(0.9, 1.1 * worldScale)
        for y in geometry.rows {
          for x in geometry.columns {
            context.fillEllipse(in: CGRect(x: x * worldScale - radius, y: y * worldScale - radius, width: 2 * radius, height: 2 * radius))
          }
        }
      } else {
        context.setFillColor(custom ?? Self.rgba(96, 130, 180, 0.30))
        for y in geometry.rows { context.fill(CGRect(x: 0, y: y * worldScale - line / 2, width: bounds.width, height: line)) }
        for x in geometry.columns { context.fill(CGRect(x: x * worldScale - line / 2, y: 0, width: line, height: bounds.height)) }
        if let margin = geometry.margin {
          context.setFillColor(Self.rgba(214, 90, 90, 0.40))
          context.fill(CGRect(x: margin * worldScale - line / 2, y: 0, width: line, height: bounds.height))
        }
      }
    }
    if showsInk {
      context.translateBy(x: origin.x, y: origin.y)
      context.scaleBy(x: worldScale, y: worldScale)
      // As apps/web/src/surface/ink/render.ts: a Notebook draws its highlighters first and pen ink over them
      // (`renderItems`), a board keeps its z-order (`renderOrderedItems`). Multiply turns into screen on a dark board
      // (`strokeBlend`).
      let multiply: CGBlendMode = inkDark ? .screen : .multiply
      let passes: [Bool?] = board ? [nil] : [true, false]
      for pass in passes {
        for item in ink where pass == nil || item.multiply == pass {
          context.saveGState()
          context.concatenate(item.transform)
          context.addPath(item.path)
          context.setFillColor(PencilInk.color(item.color, dark: inkDark).cgColor)
          context.setBlendMode(item.multiply ? multiply : .normal)
          context.fillPath()
          context.restoreGState()
        }
      }
    }
  }
}
