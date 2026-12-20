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

  /// While a field of the page has the keyboard (the PDF's find field), a page turn or a page scrolled into view does
  /// not take it back for the canvas.
  var keyboardElsewhere = false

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
    guard visible, paneFocused, !keyboardElsewhere, let canvas = activeCanvas, canvas.window != nil, !canvas.isFirstResponder else { return }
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
  let onFind = EventDispatcher()
  let onPage = EventDispatcher()
  let onReaderKey = EventDispatcher()
  let onSelection = EventDispatcher()
  let onMarkTap = EventDispatcher()
  private let pdfView = PDFView()
  /// Stored highlights, underlines and strike-throughs (PDFReaderMarks.swift).
  private lazy var marks = PDFReaderMarks(pdfView: pdfView)
  /// Text selection with a finger, only while `selecting` (the File page's "Select text").
  private lazy var selectPress: UILongPressGestureRecognizer = {
    let press = UILongPressGestureRecognizer(target: self, action: #selector(pressed(_:)))
    press.minimumPressDuration = 0.35
    press.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    return press
  }()
  private lazy var markTap: UITapGestureRecognizer = {
    let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
    tap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    tap.delegate = self
    return tap
  }()
  private var selectionStart: (page: PDFPage, point: CGPoint)?
  /// Find marks and outline jumps (PDFReaderNavigation.swift).
  private(set) lazy var navigation: PDFReaderNavigation = {
    let navigation = PDFReaderNavigation(pdfView: pdfView)
    navigation.send = { [weak self] event in self?.onFind(event) }
    return navigation
  }()
  private var reportedPage: Int?
  private var active = [PDFPage: PDFInkOverlay]()
  private var spaces = [PDFPage: PDFInkSpace]()
  private var selectedPage = 0
  private var loadedURL: URL?
  private var widthFit = PDFWidthFit()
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
    pdfView.pageBreakMargins.left = 0
    pdfView.pageBreakMargins.right = 0
    pdfView.pageOverlayViewProvider = self
    pdfView.isInMarkupMode = true
    pdfView.backgroundColor = UIColor(white: 0.88, alpha: 1)
    addSubview(pdfView)
    NotificationCenter.default.addObserver(self, selector: #selector(pageChanged), name: .PDFViewPageChanged, object: pdfView)
    NotificationCenter.default.addObserver(self, selector: #selector(scaleChanged), name: .PDFViewScaleChanged, object: pdfView)
    for name in [Notification.Name.PDFViewVisiblePagesChanged, .PDFViewDocumentChanged, .PDFViewDisplayModeChanged] {
      NotificationCenter.default.addObserver(self, selector: #selector(visibleChanged), name: name, object: pdfView)
    }
  }

  override var activeCanvas: InkCanvas? { pdfView.currentPage.flatMap { active[$0]?.canvas } ?? canvases.first }

  // MARK: Text marks and selection

  /// The marks to draw, `[PDFTextMarkSpec]` as JSON.
  func setMarks(_ json: String?) { marks.set(json) }

  /// "Select text": a finger selects text (touch and hold, then drag) and a tap opens a mark; only the Pencil draws.
  /// Off, the page behaves exactly as before: no recognizer of this mode is attached.
  var selecting = false {
    didSet {
      guard oldValue != selecting else { return }
      for canvas in canvases { canvas.fingerDrawingBlocked = selecting }
      if selecting {
        addGestureRecognizer(selectPress)
        addGestureRecognizer(markTap)
      } else {
        removeGestureRecognizer(selectPress)
        removeGestureRecognizer(markTap)
        clearSelection()
      }
    }
  }

  /// A new token clears the selection (a highlight was made from it, or its menu closed).
  private var selectionResetToken: Int?
  func resetSelection(_ token: Int?) {
    guard token != selectionResetToken else { return }
    selectionResetToken = token
    clearSelection()
  }

  private func clearSelection() {
    selectionStart = nil
    marks.showSelection(nil)
    if pdfView.currentSelection != nil { pdfView.clearSelection() }
  }

  @objc private func pressed(_ press: UILongPressGestureRecognizer) {
    let point = press.location(in: pdfView)
    switch press.state {
    case .began:
      guard let page = pdfView.page(for: point, nearest: true) else { return }
      let start = pdfView.convert(point, to: page)
      selectionStart = (page, start)
      let word = page.selectionForWord(at: start)
      pdfView.setCurrentSelection(word, animate: false)
      marks.showSelection(word)
    case .changed:
      guard let start = selectionStart, let document = pdfView.document, let page = pdfView.page(for: point, nearest: true) else { return }
      let end = pdfView.convert(point, to: page)
      // Whole words at both ends, as text selection elsewhere on iPad.
      let selection = document.selection(from: start.page, at: start.point, to: page, at: end)
      for word in [start.page.selectionForWord(at: start.point), page.selectionForWord(at: end)] {
        if let word, let string = word.string, !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { selection?.add(word) }
      }
      pdfView.setCurrentSelection(selection, animate: false)
      marks.showSelection(selection)
    case .ended:
      selectionStart = nil
      guard let selection = pdfView.currentSelection, let document = pdfView.document,
            let payload = PDFTextGeometry.payload(selection, in: document), let json = PDFTextGeometry.json(payload) else {
        clearSelection()
        onSelection(["cleared": true])
        return
      }
      onSelection(["selection": json, "rect": frameDictionary(selectionFrame(selection))])
    default:
      clearSelection()
      onSelection(["cleared": true])
    }
  }

  @objc private func tapped(_ tap: UITapGestureRecognizer) {
    if let (id, rect) = marks.mark(at: tap.location(in: pdfView)) {
      onMarkTap(["id": id, "rect": frameDictionary(convert(rect, from: pdfView))])
    } else if pdfView.currentSelection != nil {
      clearSelection()
      onSelection(["cleared": true])
    }
  }

  /// Where a selection is in this view: its boxes on the pages on screen.
  private func selectionFrame(_ selection: PDFSelection) -> CGRect {
    let rects = selection.pages.filter { pdfView.visiblePages.contains($0) }.map { convert(pdfView.convert(selection.bounds(for: $0), from: $0), from: pdfView) }
    guard let first = rects.first else { return CGRect(x: bounds.midX, y: bounds.midY, width: 0, height: 0) }
    return rects.dropFirst().reduce(first) { $0.union($1) }.intersection(bounds)
  }

  private func frameDictionary(_ rect: CGRect) -> [String: Double] {
    let rect = rect.isNull ? .zero : rect
    return ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
  }

  /// VoiceOver reaches each mark on screen, with its kind, colour and quoted text (PDFReaderMarks).
  override var accessibilityElements: [Any]? {
    get {
      guard !marks.marks.isEmpty else { return nil }
      let elements = marks.accessibilityElements(in: self) { [weak self] id in
        guard let self, let rect = self.marks.frame(of: id) else { return }
        self.onMarkTap(["id": id, "rect": self.frameDictionary(self.convert(rect, from: self.pdfView))])
      }
      return elements.isEmpty ? nil : [pdfView] + elements
    }
    set {}
  }

  /// The picker follows the page on screen: its canvas becomes first responder. A jump to another page can bring a page
  /// that waited for its ink on screen without scrolling the observed scroll view.
  @objc private func pageChanged() {
    showPicker()
    recheckVisible()
    reportPage()
  }

  /// The page on screen, for the outline's current section.
  private func reportPage() {
    guard let page = pdfView.currentPage, let index = pdfView.document?.index(for: page), index != NSNotFound,
          index != reportedPage else { return }
    reportedPage = index
    onPage(["page": index])
  }

  /// With a hardware keyboard, while the page's canvas has the keyboard focus: ⌘F opens Find; while Find is open,
  /// ⌘G and ⇧⌘G step through the matches and Escape closes it. The find field handles its own keys.
  override var keyCommands: [UIKeyCommand]? {
    var keys: [(String, String, UIKeyModifierFlags)] = [("find", "f", .command)]
    if navigation.isOpen {
      keys += [("next", "g", .command), ("previous", "g", [.command, .shift]), ("close", UIKeyCommand.inputEscape, [])]
    }
    return (super.keyCommands ?? []) + keys.map { id, input, flags in
      let command = UIKeyCommand(title: "", action: #selector(readerKey), input: input, modifierFlags: flags, propertyList: id)
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }

  @objc private func readerKey(_ command: UIKeyCommand) {
    if let key = command.propertyList as? String { onReaderKey(["key": key]) }
  }

  func setFind(_ json: String?) {
    let wasOpen = navigation.isOpen
    navigation.setFind(json)
    // While Find is open its field keeps the keyboard, also when a match on another page turns the page; closing Find
    // gives the canvas back the keyboard focus and the tool picker.
    keyboardElsewhere = navigation.isOpen
    if wasOpen && !navigation.isOpen { showPicker() }
  }

  @objc private func visibleChanged() { recheckVisible() }

  private var resolutionWork: DispatchWorkItem?
  /// The pages as they are on screen, over them while PencilKit draws their ink at a new scale.
  private lazy var cover = InkCanvasCover(host: self) { [weak self] in
    guard let self, let still = self.pdfView.snapshotView(afterScreenUpdates: false) else { return nil }
    still.frame = self.pdfView.frame
    return still
  }
  private var scrollView = ObservedScrollView<UIScrollView>()
  private var scrollObservation: NSKeyValueObservation?
  private var recheckDue = false

  /// Zoomed in, a page's canvas covers what is on screen of it and a margin: it follows the scroll view PDFKit pans, the
  /// one it pans now (another document or display mode can bring a new one).
  private func observeScrolling() {
    let current = pdfView.documentView?.superview as? UIScrollView
      ?? pdfView.subviews.lazy.compactMap({ $0 as? UIScrollView }).first
    guard scrollView.needsObserving(current), let current else { return }
    scrollObservation?.invalidate()
    scrollObservation = current.observe(\.contentOffset) { [weak self] _, _ in
      MainActor.assumeIsolated { self?.scrolled() }
    }
  }

  private func scrolled() {
    cover.hide()
    followVisible()
  }

  /// Every page's canvas checks what is on screen of its page; a zoom lays them out once it has rested (`scaleChanged`).
  private func followVisible() {
    if let scroll = scrollView.view, scroll.isZooming || scroll.isZoomBouncing { return }
    for overlay in active.values { overlay.followVisible() }
  }

  /// Once PDFKit has laid out what an event changed (a jump to another page by search, outline or thumbnail, a rotation,
  /// a resize, another document or display mode), each canvas checks what is on screen of its page: not every such
  /// change scrolls the observed scroll view, and a page left without its ink until the next touch is what this avoids.
  private func recheckVisible() {
    guard !recheckDue else { return }
    recheckDue = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.recheckDue = false
      self.observeScrolling()
      self.followVisible()
    }
  }

  /// PDFKit zooms by scaling the page views, which stretches the ink canvases. Once the zoom has rested, each canvas is
  /// laid out at the new on-screen scale so PencilKit draws the ink as sharp as the page.
  @objc private func scaleChanged() {
    cover.hide()
    resolutionWork?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      for overlay in self.active.values { overlay.updateResolution() }
    }
    resolutionWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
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
    reportedPage = nil
    navigation.documentChanged(url)
    marks.documentChanged()
    clearSelection()
    widthFit = PDFWidthFit()
    goToSelectedPage()
    setNeedsLayout()
    DispatchQueue.main.async { [weak self] in self?.reportPage() }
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
    let currentScale = pdfView.scaleFactor
    pdfView.frame = bounds
    if pdfView.document == nil { setPDF(nil) }
    if (changed || widthFit.needsFit), !bounds.isEmpty {
      pdfView.layoutIfNeeded()
      let fit = pdfView.scaleFactorForSizeToFit
      if fit > 0 {
        pdfView.minScaleFactor = fit * 0.6
        pdfView.maxScaleFactor = fit * 8
        pdfView.scaleFactor = widthFit.resize(fit: fit, currentScale: currentScale)
      }
    }
    observeScrolling()
    for page in active.keys { sync(page, force: false) }
    // A rotation or a resize can bring a waiting page on screen without a scroll.
    recheckVisible()
  }

  func pdfView(_ view: PDFView, overlayViewFor page: PDFPage) -> UIView? {
    if let overlay = active[page] { return overlay }
    let overlay = PDFInkOverlay(page: page)
    active[page] = overlay
    cover.attach(overlay.canvas)
    overlay.cover = cover
    overlay.visibleRect = { [weak self, weak overlay] in
      guard let self, let overlay, overlay.window != nil else { return nil }
      return overlay.convert(self.pdfView.bounds, from: self.pdfView)
    }
    bind(overlay.canvas)
    overlay.canvas.fingerDrawingBlocked = selecting
    overlay.canvas.currentTool = toolState
    overlay.canvas.onLayout = { [weak self, weak page] in if let page { self?.sync(page, force: false) } }
    // A zoom that rested while the canvas was busy reaches it once it is quiet.
    let idle = overlay.canvas.onIdle
    overlay.canvas.onIdle = { [weak overlay] in
      idle?()
      overlay?.updateResolutionIfDue()
    }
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
    widthFit = PDFWidthFit()
    setNeedsLayout()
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
      overlay.canvas.toolScale = space.pageWidth / max(1, page.bounds(for: .cropBox).width)
      try overlay.canvas.project(pageItems, space: .pdf(page: index, space: space))
      spaces[page] = space
      if index == selectedPage { markReady() }
    } catch { report(error) }
  }
}


/// One page's ink. PencilKit draws it all, live and committed, in a canvas laid out at the page's on-screen scale and
/// scaled back down (`updateResolution`): PDFKit zooms by scaling the page views, and a canvas laid out in page points
/// was stretched to a blurry bitmap. The canvas's content is the page; the canvas itself spans the page, or once zoomed
/// in what is on screen of it and a margin (`InkCanvas.region`), and scrolls its content along as the page scrolls
/// (`followVisible`), so the strokes never move for it. It multiplies onto the page, so a highlighter tints the text
/// beneath without covering it.
@MainActor private final class PDFInkOverlay: UIView {
  let canvas = InkCanvas(frame: .zero)
  /// Covers the page while PencilKit draws the ink at a new scale (StudyPDFView's).
  weak var cover: InkCanvasCover?
  /// What is on screen of the page, in this view's coordinates; nil before it is known.
  var visibleRect: () -> CGRect? = { nil }
  /// The page's on-screen scale the canvas was laid out for.
  private var resolution: CGFloat = 0
  /// The part of the page the canvas spans, in this view's coordinates, and at what share of `resolution`.
  private var region = InkCanvas.Region(frame: .zero, scale: 1)
  /// A rested zoom or a scroll that reached a busy canvas.
  private var resolutionDue = false
  /// Nothing of the page was on screen when the canvas was to be laid out: it waits until some of it is.
  private var waiting = false

  init(page: PDFPage) {
    super.init(frame: .zero)
    isOpaque = false
    backgroundColor = .clear
    clipsToBounds = true
    canvas.layer.anchorPoint = .zero
    canvas.layer.compositingFilter = "multiplyBlendMode"
    addSubview(canvas)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  // A layout pass keeps the resolution and the region: PDFKit lays the page out on every frame of a pinch, and a canvas
  // laid out again on each of them showed no ink while PencilKit drew it anew.
  override func layoutSubviews() {
    super.layoutSubviews()
    layoutCanvas(rescale: false, follow: false)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { layoutCanvas(rescale: false, follow: false) }
  }

  /// Once the zoom has rested: lays the canvas out again if the page's on-screen scale changed by more than a percent.
  func updateResolution() {
    resolutionDue = true
    layoutCanvas(rescale: true, follow: true)
  }

  /// When the canvas is quiet again, the rested zoom or scroll it missed.
  func updateResolutionIfDue() {
    if resolutionDue { layoutCanvas(rescale: true, follow: true) }
  }

  /// What is on screen of the page may have changed (a scroll, a jump to another page, a rotation, a resize): the canvas
  /// moves along before what is on screen reaches its edge, and one that waited is laid out once some of its page shows.
  func followVisible() {
    guard window != nil else { return }
    switch PDFCanvasFollow.decide(visible: visibleRect(), page: bounds, region: resolution > 0 ? region.frame : nil,
                                  waiting: waiting, busy: canvas.busy) {
    case .stay: return
    case .whenQuiet: resolutionDue = true
    case .layOut: layoutCanvas(rescale: false, follow: true)
    }
  }

  private func layoutCanvas(rescale requested: Bool, follow requestedFollow: Bool) {
    guard window != nil, !bounds.isEmpty, !canvas.busy else { return }
    // A canvas that waited for its page to come on screen is laid out afresh: scale and region.
    let rescale = requested || waiting, follow = requestedFollow || waiting
    var next = resolution
    if rescale || resolution == 0 {
      let origin = convert(CGPoint.zero, to: nil), unit = convert(CGPoint(x: 1, y: 0), to: nil)
      let onScreen = hypot(unit.x - origin.x, unit.y - origin.y)
      guard onScreen.isFinite, onScreen > 0 else { return }
      if resolution == 0 || abs(onScreen / resolution - 1) > 0.01 { next = onScreen }
      resolutionDue = false
    }
    var area = region
    if follow || next != resolution || region.frame.isEmpty || !bounds.contains(region.frame) {
      // Nothing of the page on screen (scrolled past while zoomed in): the canvas waits, as it was, until some of the page
      // is (`followVisible`, a layout pass or a rested zoom). Spanning the whole page instead asked a zoomed page's canvas
      // for many times the pixel budget.
      guard let visible = visibleRect(),
            let fresh = InkCanvas.region(around: visible, within: bounds, pixelsPerPoint: next * max(1, traitCollection.displayScale))
      else { waiting = true; return }
      area = fresh
    }
    waiting = false
    // Canvas points per overlay point: the on-screen scale, less where what is visible alone is past the pixel budget.
    let density = next * area.scale, frame = area.frame
    let content = CGSize(width: bounds.width * density, height: bounds.height * density)
    let viewport = CGRect(x: frame.minX * density, y: frame.minY * density, width: frame.width * density, height: frame.height * density)
    let rescaled = next != resolution || area.scale != region.scale || abs(canvas.contentSize.width - content.width) > 0.5
      || abs(canvas.contentSize.height - content.height) > 0.5
    let resized = abs(canvas.bounds.width - viewport.width) > 0.5 || abs(canvas.bounds.height - viewport.height) > 0.5
    let moved = abs(canvas.bounds.minX - viewport.minX) > 0.5 || abs(canvas.bounds.minY - viewport.minY) > 0.5
    guard rescaled || resized || moved else { return }
    // The page shows the ink as it was until PencilKit has drawn it at the new scale. Scrolling the content needs no
    // cover: PencilKit draws what scrolls into the canvas as it does in any scrolling canvas.
    if rescaled || resized, !canvas.drawing.strokes.isEmpty { cover?.show(for: canvas) }
    resolution = next
    region = area
    canvas.transform = CGAffineTransform(scaleX: 1 / density, y: 1 / density)
    canvas.layer.position = frame.origin
    canvas.contentSize = content
    // Moved only: the size stays exactly as it was, so PencilKit keeps its drawing.
    canvas.bounds = resized || rescaled ? viewport : CGRect(origin: viewport.origin, size: canvas.bounds.size)
    // Project the ink at the new scale now (`onLayout`), before anything is drawn with the old strokes.
    canvas.layoutIfNeeded()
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
///
/// PencilKit draws all the ink, live and committed; the paper beneath draws only the sheet or the board's dots. The
/// canvas covers the screen and a margin (`InkCanvas.region`). While the fingers move, it is moved and scaled as a whole;
/// when they lift it is laid out in the new camera and its strokes follow by a transform, under a still of the paper
/// and ink until PencilKit has drawn them (InkCanvasCover).
@MainActor final class StudySurfaceView: StudyInkView, UIGestureRecognizerDelegate, StudyInkEvents, InkTextHost {
  let onCommit = EventDispatcher()
  let onInkError = EventDispatcher()
  let onReady = EventDispatcher()
  /// A text gesture to journal (InkTextLayer.swift, src/ink/objects/text.ts), and the selected text.
  let onTextEdit = EventDispatcher()
  let onTextSelection = EventDispatcher()
  private let canvas = InkCanvas(frame: .zero)
  /// The sheet's or board's texts over the ink (notes and shapes whole in its `underlay`, under the ink), and Text mode
  /// (InkTextLayer.swift).
  private let textLayer = InkTextLayer()
  private lazy var textTap: UITapGestureRecognizer = {
    let tap = UITapGestureRecognizer(target: self, action: #selector(textTapped(_:)))
    tap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    tap.delegate = self
    return tap
  }()
  private lazy var textDoubleTap: UITapGestureRecognizer = {
    let tap = UITapGestureRecognizer(target: self, action: #selector(textDoubleTapped(_:)))
    tap.numberOfTapsRequired = 2
    tap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    tap.delegate = self
    return tap
  }()
  private lazy var textDrag: UIPanGestureRecognizer = {
    let drag = UIPanGestureRecognizer(target: self, action: #selector(textDragged(_:)))
    drag.maximumNumberOfTouches = 1
    drag.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    drag.delegate = self
    return drag
  }()
  private lazy var cover = InkCanvasCover(host: self) { [weak self] in self?.still() }
  private let paper = InkPaperView()
  private var lastBounds = CGRect.zero
  private var zoom: CGFloat = 1
  private var pan = CGPoint.zero
  /// The camera and the canvas frame when the fingers came down.
  private var gestureStart: (zoom: CGFloat, pan: CGPoint, focus: CGPoint, camera: Camera)?
  private let panRecognizer = UIPanGestureRecognizer()
  private let pinchRecognizer = UIPinchGestureRecognizer()
  private var scale: CGFloat = 1
  private var origin = CGPoint.zero
  /// The canvas's transform at rest: identity, or a scale up where it is laid out smaller than its frame.
  private var canvasBase = CGAffineTransform.identity
  var isBoard = false {
    didSet { if oldValue != isBoard { zoom = 1; pan = .zero; lastBounds = .zero; setNeedsLayout() } }
  }
  var sheet = SheetPaper() {
    didSet { if oldValue != sheet { lastBounds = .zero; setNeedsLayout() } }
  }
  override var canvases: [InkCanvas] { [canvas] }

  /// Where the world is on screen: screen = world × scale + screenOrigin, in this view's coordinates; and the canvas
  /// frame. A Notebook canvas is the sheet; a board canvas reaches a view beyond each edge, so a pan or a zoom out shows
  /// the strokes there while the fingers move.
  private struct Camera {
    var scale: CGFloat
    var screenOrigin: CGPoint
    /// Notebook: the sheet, in view coordinates.
    var sheetFrame: CGRect?
    /// The screen and a margin around it (`InkCanvas.region`), on the sheet for a Notebook.
    var canvasFrame: CGRect
    /// Canvas points per view point: below 1 only where the screen alone is past the canvas pixel budget.
    var canvasScale: CGFloat
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = true
    addSubview(paper)
    // Notes, shapes and placeholders lie between the paper and the ink, so every stroke stays visible (PencilKit is
    // one layer).
    addSubview(textLayer.underlay)
    addSubview(canvas)
    addSubview(textLayer)
    textLayer.host = self
    cover.attach(canvas)
    bind(canvas)
    // PencilKit can add its recognizers when the canvas takes the picker.
    canvas.onFirstResponder = { [weak self] in self?.applyFingerMenu() }
    // A resize during a stroke waits for the old camera to finish capturing that stroke.
    let idle = canvas.onIdle
    canvas.onIdle = { [weak self] in
      idle?()
      if let self, self.bounds != self.lastBounds { self.setNeedsLayout() }
    }
    for recognizer in [panRecognizer as UIGestureRecognizer, pinchRecognizer] {
      recognizer.delegate = self
      recognizer.allowedTouchTypes = [UITouch.TouchType.direct.rawValue as NSNumber]
      addGestureRecognizer(recognizer)
    }
    panRecognizer.addTarget(self, action: #selector(moved(_:)))
    pinchRecognizer.addTarget(self, action: #selector(moved(_:)))
    panRecognizer.maximumNumberOfTouches = 2
    toolChanged()
    updateBlend()
  }

  func setSheet(_ json: String?) {
    guard let json, let data = json.data(using: .utf8) else { return }
    do { sheet = try JSONDecoder().decode(SheetPaper.self, from: data) } catch { report(error) }
  }

  override func toolChanged() {
    // With a note or shape tool a finger's drag makes one, so panning takes two fingers; it waits for the second
    // rather than failing on the first (`twoFingersTakeOver`).
    let placing = textMode && textTool != "text"
    panRecognizer.minimumNumberOfTouches = !placing && (navigating || !canvas.fingerDraws) ? 1 : 2
  }

  // MARK: Texts

  func setTexts(_ json: String?) {
    guard let json, let data = json.data(using: .utf8) else { return }
    do {
      textLayer.set(try JSONDecoder().decode(InkTextsUpdate.self, from: data))
    } catch { report(error) }
  }

  func setTextReply(_ json: String?) {
    guard let json else { return }
    textLayer.reply(json)
  }

  /// What a finger on an empty spot makes in Text mode: "text", "sticky", or "shape:rect" (ellipse, line, arrow).
  var textTool = "text" {
    didSet {
      textLayer.tool = textTool
      toolChanged()
    }
  }

  /// Text mode: a finger places, selects, moves, resizes and edits texts, notes and shapes, and pans elsewhere (two
  /// fingers with the note and shape tools, whose one-finger drag draws a new one); only the Pencil draws.
  /// Off, the view behaves exactly as before: none of this mode's recognizers is attached.
  var textMode = false {
    didSet {
      guard oldValue != textMode else { return }
      canvas.fingerDrawingBlocked = textMode
      applyFingerMenu()
      textLayer.mode = InkTextAccess.mode(textMode: textMode, readOnly: readOnly, textsEditable: textsEditable)
      for recognizer in [textTap, textDoubleTap, textDrag] as [UIGestureRecognizer] {
        if textMode { addGestureRecognizer(recognizer) } else { removeGestureRecognizer(recognizer) }
      }
      textTap.require(toFail: textDoubleTap)
      toolChanged()
    }
  }

  /// PencilKit's own recognizers given fewer touches while the tools are on, with what they allowed before.
  private var fingerMenuSaved: [(recognizer: UIGestureRecognizer, enabled: Bool, types: [NSNumber])] = []

  /// While the tools are on, a finger places and picks texts, notes and shapes, and PencilKit's own finger taps and
  /// presses are off: on a canvas where only the Pencil draws, a finger tap opens its "Select All / Insert Space" menu
  /// over the item just picked. The Pencil keeps every gesture, drawing included; with the tools off, PencilKit's
  /// recognizers get back exactly what they allowed.
  private func applyFingerMenu() {
    let direct = UITouch.TouchType.direct.rawValue as NSNumber
    guard textMode else {
      for saved in fingerMenuSaved {
        saved.recognizer.allowedTouchTypes = saved.types
        saved.recognizer.isEnabled = saved.enabled
      }
      fingerMenuSaved = []
      return
    }
    var views: [UIView] = [canvas]
    while let view = views.popLast() {
      views.append(contentsOf: view.subviews)
      for recognizer in view.gestureRecognizers ?? []
      // Plain taps and presses only: UIKit's own subclasses (the scroll indicator's grab, pointer presses) keep theirs.
      where (type(of: recognizer) == UITapGestureRecognizer.self || type(of: recognizer) == UILongPressGestureRecognizer.self)
        && recognizer !== canvas.drawingGestureRecognizer
        && recognizer.allowedTouchTypes.contains(direct) && !fingerMenuSaved.contains(where: { $0.recognizer === recognizer }) {
        fingerMenuSaved.append((recognizer, recognizer.isEnabled, recognizer.allowedTouchTypes))
        let others = recognizer.allowedTouchTypes.filter { $0 != direct }
        // An empty list would not mean "no touches": a finger-only recognizer is switched off instead.
        if others.isEmpty { recognizer.isEnabled = false } else { recognizer.allowedTouchTypes = others }
      }
    }
  }

  /// Whether texts can be changed at all: off on a Notebook sheet, which shows the texts it has but offers no editing
  /// (VoiceOver's Edit, Move and Delete included).
  var textsEditable = false {
    didSet { if oldValue != textsEditable { updateTextAccess() } }
  }

  private func updateTextAccess() {
    textLayer.editable = InkTextAccess.editable(readOnly: readOnly, textsEditable: textsEditable)
    textLayer.mode = InkTextAccess.mode(textMode: textMode, readOnly: readOnly, textsEditable: textsEditable)
  }

  override func updateDrawing() {
    super.updateDrawing()
    updateTextAccess()
  }

  @objc private func textTapped(_ tap: UITapGestureRecognizer) {
    if tap.state == .ended { textLayer.tap(at: tap.location(in: textLayer)) }
  }

  @objc private func textDoubleTapped(_ tap: UITapGestureRecognizer) {
    if tap.state == .ended { textLayer.doubleTap(at: tap.location(in: textLayer)) }
  }

  @objc private func textDragged(_ drag: UIPanGestureRecognizer) {
    let point = drag.location(in: textLayer)
    switch drag.state {
    case .began: _ = textLayer.beginDrag(at: point)
    case .changed: textLayer.dragChanged(to: point)
    case .ended: textLayer.endDrag(at: point, cancelled: false)
    case .cancelled, .failed: textLayer.endDrag(at: point, cancelled: true)
    default: break
    }
  }

  func textIntent(_ json: String, token: String) {
    onTextEdit(["json": json])
    // React drops a view's events once it unmounted it, and leaving the page usually ends an editing while the view is
    // still in the window (the editor resigns as the transition starts, or Text mode is turned off in the same update
    // that unmounts the view). So every text gesture also goes through the channel, and the page keeps each token
    // once, whichever path delivers it first (src/ink/objects/useTextTool.tsx).
    if let channel,
       let wrapped = InkTextIntent.json(["id": token, "edits": [] as [Any], "text": json]) {
      StudyInkModule.detachedCommit(channel: channel, json: wrapped)
    }
  }

  func textSelected(_ id: String?, frame: CGRect?, fits: [Double: Double]?) {
    var event: [String: Any] = [:]
    if let id, let frame {
      event["id"] = id
      event["rect"] = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
      if let fits { event["fits"] = Dictionary(uniqueKeysWithValues: fits.map { (String(Int($0.key)), $0.value) }) }
    }
    onTextSelection(event)
  }

  func textReveal(_ frame: CGRect, keyboardTop: CGFloat) {
    let margin: CGFloat = 24
    guard frame.maxY > keyboardTop - margin, gestureStart == nil, !canvas.busy else { return }
    pan.y -= min(frame.maxY - (keyboardTop - margin), max(0, frame.minY - margin))
    place()
    refresh()
  }

  func textNotice(_ message: String) { report(InkFailure(message)) }

  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil, window != nil {
      textLayer.endEditing()
    }
    super.willMove(toWindow: newWindow)
  }

  /// VoiceOver reads the sheet or board, then each text with its content; a text's actions edit, move and delete it.
  override var accessibilityElements: [Any]? {
    get {
      let texts = textLayer.accessibleItems
      guard !texts.isEmpty else { return nil }
      canvas.isAccessibilityElement = true
      canvas.accessibilityLabel = accessibilityLabel
      return [canvas] + texts
    }
    set {}
  }

  override var navigating: Bool {
    didSet { toolChanged() }
  }

  override func appearanceChanged() {
    canvas.dark = isBoard && dark
    paper.dark = dark
    paper.board = isBoard
    // The paper draws only when asked: switching to or from dark mode while the page is open left it in the old colour.
    paper.setNeedsDisplay()
    updateBlend()
    refresh()
  }

  /// Ink multiplies onto light paper, so a highlighter tints what is beneath it as on the web (`strokeBlend`). A dark
  /// board composites normally: a translucent highlighter there looks as the web's screen blend does.
  private func updateBlend() {
    canvas.layer.compositingFilter = isBoard && dark ? nil : "multiplyBlendMode"
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds != lastBounds, !bounds.isEmpty, !canvas.busy, gestureStart == nil else { return }
    lastBounds = bounds
    textLayer.frame = bounds
    textLayer.underlay.frame = bounds
    place()
    refresh()
    markReady()
  }

  /// The camera for the current zoom and pan, which it clamps.
  private func currentCamera() -> Camera {
    let pixels = max(1, traitCollection.displayScale)
    func region(within content: CGRect?) -> InkCanvas.Region {
      InkCanvas.region(around: bounds, within: content, pixelsPerPoint: pixels) ?? InkCanvas.Region(frame: bounds, scale: 1)
    }
    if isBoard {
      zoom = min(8, max(0.1, zoom))
      let region = region(within: nil)
      return Camera(scale: zoom, screenOrigin: CGPoint(x: bounds.midX + pan.x, y: bounds.midY + pan.y), sheetFrame: nil,
                    canvasFrame: region.frame, canvasScale: region.scale)
    }
    zoom = min(4, max(1, zoom))
    let layout = NotebookLayout(bounds: bounds, sheetHeight: sheet.height, zoom: zoom, pan: pan)
    pan = layout.pan
    let region = region(within: layout.frame)
    return Camera(scale: layout.scale, screenOrigin: layout.frame.origin, sheetFrame: layout.frame,
                  canvasFrame: region.frame, canvasScale: region.scale)
  }

  /// The paper, the notes' colours and the ink as they are on screen, for InkCanvasCover: the paper is opaque where
  /// there is ink.
  private func still() -> UIView? {
    guard let paperStill = paper.snapshotView(afterScreenUpdates: false),
          let inkStill = canvas.snapshotView(afterScreenUpdates: false) else { return nil }
    let still = UIView(frame: bounds)
    still.clipsToBounds = true
    paperStill.frame = paper.frame
    let notesStill = textLayer.underlay.subviews.isEmpty ? nil : textLayer.underlay.snapshotView(afterScreenUpdates: false)
    notesStill?.frame = textLayer.underlay.frame
    inkStill.layer.anchorPoint = canvas.layer.anchorPoint
    inkStill.bounds = canvas.bounds
    inkStill.center = canvas.center
    inkStill.transform = canvas.transform
    inkStill.layer.compositingFilter = canvas.layer.compositingFilter
    still.addSubview(paperStill)
    if let notesStill { still.addSubview(notesStill) }
    still.addSubview(inkStill)
    return still
  }

  /// Lays out the camera: canvas = world × scale + origin, in canvas coordinates. A canvas past the pixel budget at the
  /// screen's scale is laid out smaller and scaled up to its frame (`canvasBase`).
  private func place() {
    let camera = currentCamera()
    let s = camera.canvasScale, frame = camera.canvasFrame
    scale = camera.scale * s
    origin = CGPoint(x: (camera.screenOrigin.x - frame.minX) * s, y: (camera.screenOrigin.y - frame.minY) * s)
    canvasBase = CGAffineTransform(scaleX: 1 / s, y: 1 / s)
    canvas.transform = canvasBase
    canvas.bounds = CGRect(origin: canvas.bounds.origin, size: CGSize(width: frame.width * s, height: frame.height * s))
    canvas.center = CGPoint(x: frame.midX, y: frame.midY)
    drawPaper(camera)
    canvas.toolScale = scale
    textLayer.setCamera(scale: camera.scale, origin: camera.screenOrigin, settled: true)
  }

  private func drawPaper(_ camera: Camera) {
    paper.frame = bounds
    paper.board = isBoard
    paper.sheet = sheet
    paper.origin = camera.screenOrigin
    paper.sheetFrame = camera.sheetFrame
    paper.worldScale = camera.scale
    paper.setNeedsDisplay()
  }

  override func refresh() {
    guard !canvas.bounds.isEmpty, gestureStart == nil else { return }
    canvas.dark = isBoard && dark
    paper.dark = dark
    do { try canvas.project(items, space: .surface(scale: scale, origin: origin, dark: isBoard && dark)) }
    catch { report(error) }
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if gestureRecognizer === textDrag { return textLayer.grabs(gestureRecognizer.location(in: textLayer)) }
    // In Text mode a finger on a text or a handle moves or resizes it; elsewhere it pans as always.
    if gestureRecognizer === panRecognizer, textMode, gestureRecognizer.numberOfTouches <= 1,
       textLayer.grabs(gestureRecognizer.location(in: textLayer)) { return false }
    guard gestureRecognizer === panRecognizer || gestureRecognizer === pinchRecognizer else { return true }
    twoFingersTakeOver()
    // A second finger turns a finger stroke that just started into a move: drop the stroke.
    if canvas.busy {
      guard canvas.fingerDraws, gestureRecognizer.numberOfTouches >= 2 else { return false }
      canvas.drawingGestureRecognizer.isEnabled = false
      canvas.drawingGestureRecognizer.isEnabled = true
    }
    return true
  }

  /// A second finger during a drag that places, moves, resizes or drags an end: the drag is cancelled with nothing made
  /// or changed (it commits only when it ends), and the fingers pan and zoom instead.
  private func twoFingersTakeOver() {
    guard textMode, [.began, .changed].contains(textDrag.state) else { return }
    textDrag.isEnabled = false
    textDrag.isEnabled = true
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
    let navigation = { (r: UIGestureRecognizer) in r === self.panRecognizer || r === self.pinchRecognizer }
    // Pan and pinch go together; and a text drag under way leaves them waiting for a second finger, which takes over.
    return (navigation(gestureRecognizer) && navigation(other)) || (gestureRecognizer === textDrag && navigation(other)) || (navigation(gestureRecognizer) && other === textDrag)
  }

  @objc private func moved(_ recognizer: UIGestureRecognizer) {
    switch recognizer.state {
    case .began:
      if gestureStart == nil {
        cover.hide()
        gestureStart = (zoom, pan, recognizer.location(in: self), currentCamera())
        panRecognizer.setTranslation(.zero, in: self)
        pinchRecognizer.scale = 1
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
        let anchor = CGPoint(x: start.focus.x - bounds.midX, y: start.focus.y - bounds.minY)
        pan = CGPoint(x: anchor.x - (anchor.x - start.pan.x) * ratio + translation.x,
                      y: anchor.y - (anchor.y - start.pan.y) * ratio + translation.y)
      }
      zoom = nextZoom
      let camera = currentCamera()
      // Move and scale the canvas as drawn: screen point x of the start camera goes to k·x + d.
      let k = camera.scale / start.camera.scale
      let d = CGPoint(x: camera.screenOrigin.x - k * start.camera.screenOrigin.x, y: camera.screenOrigin.y - k * start.camera.screenOrigin.y)
      let center = CGPoint(x: start.camera.canvasFrame.midX, y: start.camera.canvasFrame.midY)
      canvas.transform = canvasBase.concatenating(
        CGAffineTransform(a: k, b: 0, c: 0, d: k, tx: d.x - (1 - k) * center.x, ty: d.y - (1 - k) * center.y))
      drawPaper(camera)
      textLayer.setCamera(scale: camera.scale, origin: camera.screenOrigin, settled: false)
    case .ended, .cancelled, .failed:
      let other = recognizer === panRecognizer ? pinchRecognizer as UIGestureRecognizer : panRecognizer
      guard ![.began, .changed].contains(other.state), gestureStart != nil else { return }
      gestureStart = nil
      // The ink, as moved, stays on screen until PencilKit has drawn it in the new camera.
      if !canvas.drawing.strokes.isEmpty { cover.show(for: canvas) }
      place()
      refresh()
      if bounds != lastBounds { setNeedsLayout() }
    default: break
    }
  }
}

/// A still of the ink and what is beneath it, over them while PencilKit draws a replaced drawing or a canvas at a new
/// scale, so no frame shows the ink half drawn or in two places. The still is opaque where there is ink (the page with
/// its ink): a still of the ink alone multiplied onto the ink beneath showed it twice as dark, and a canvas hidden
/// meanwhile was sometimes never drawn by PencilKit. It goes once every canvas it waits for has drawn, when a touch, a
/// scroll or a zoom begins, or after half a second.
@MainActor final class InkCanvasCover {
  private weak var host: UIView?
  private let makeStill: () -> UIView?
  private var still: UIView?
  private var waiting = Set<ObjectIdentifier>()
  private var timeout: DispatchWorkItem?

  /// `makeStill` gives the still, laid out in `host`, which shows it above everything else.
  init(host: UIView, makeStill: @escaping () -> UIView?) {
    self.host = host
    self.makeStill = makeStill
  }

  /// Covers the canvas's replaced drawings until PencilKit has drawn them.
  func attach(_ canvas: InkCanvas) {
    canvas.onWillReplaceDrawing = { [weak self, weak canvas] in
      // Nothing drawn yet: nothing to keep on screen.
      guard let self, let canvas, !canvas.drawing.strokes.isEmpty else { return }
      self.show(for: canvas)
    }
    canvas.onDrawn = { [weak self, weak canvas] in
      guard let self, let canvas else { return }
      self.waiting.remove(ObjectIdentifier(canvas))
      if self.waiting.isEmpty { self.hide() }
    }
    canvas.onTouchBegan = { [weak self] in self?.hide() }
  }

  func show(for canvas: InkCanvas) {
    waiting.insert(ObjectIdentifier(canvas))
    guard still == nil, let host, host.window != nil, !host.bounds.isEmpty, let made = makeStill() else { return }
    made.isUserInteractionEnabled = false
    host.addSubview(made)
    still = made
    let timeout = DispatchWorkItem { [weak self] in self?.hide() }
    self.timeout = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: timeout)
  }

  func hide() {
    timeout?.cancel()
    timeout = nil
    waiting.removeAll()
    still?.removeFromSuperview()
    still = nil
  }
}

/// The sheet (white paper with its rules, grid or dots) or the board (its background and dots). The ink is PencilKit's.
/// It is as large as the view, whatever the zoom: a sheet-sized paper reached hundreds of megabytes at 4×.
@MainActor private final class InkPaperView: UIView {
  var board = false
  var sheet = SheetPaper()
  var dark = false
  /// Where world (0, 0) is, in this view's coordinates.
  var origin = CGPoint.zero
  /// The sheet, in this view's coordinates (Notebook).
  var sheetFrame: CGRect?
  var worldScale: CGFloat = 1

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    contentMode = .redraw
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  private static func rgba(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat) -> CGColor {
    UIColor(red: r / 255, green: g / 255, blue: b / 255, alpha: a).cgColor
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext() else { return }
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
      return
    }
    // Notebook paper stays light, as the web's does unless dark paper is asked for (paper.ts `paperColors`).
    guard let sheetFrame else { return }
    let visible = sheetFrame.intersection(bounds)
    guard !visible.isNull, !visible.isEmpty else { return }
    context.setFillColor(UIColor.white.cgColor)
    context.fill(visible)
    context.clip(to: visible)
    let geometry = sheet.geometry()
    let custom = sheet.color.map { PencilInk.color($0).cgColor }
    let line = max(1 / max(1, contentScaleFactor), 0.6 * worldScale)
    let x0 = sheetFrame.minX, y0 = sheetFrame.minY
    // Only what is visible: at 4× most rows are off screen.
    let rows = geometry.rows.filter { y0 + $0 * worldScale >= visible.minY - 4 && y0 + $0 * worldScale <= visible.maxY + 4 }
    let columns = geometry.columns.filter { x0 + $0 * worldScale >= visible.minX - 4 && x0 + $0 * worldScale <= visible.maxX + 4 }
    if geometry.dots {
      context.setFillColor(custom ?? Self.rgba(90, 100, 120, 0.45))
      let radius = max(0.9, 1.1 * worldScale)
      for y in rows {
        for x in columns {
          context.fillEllipse(in: CGRect(x: x0 + x * worldScale - radius, y: y0 + y * worldScale - radius, width: 2 * radius, height: 2 * radius))
        }
      }
    } else {
      context.setFillColor(custom ?? Self.rgba(96, 130, 180, 0.30))
      for y in rows { context.fill(CGRect(x: visible.minX, y: y0 + y * worldScale - line / 2, width: visible.width, height: line)) }
      for x in columns { context.fill(CGRect(x: x0 + x * worldScale - line / 2, y: visible.minY, width: line, height: visible.height)) }
      if let margin = geometry.margin {
        context.setFillColor(Self.rgba(214, 90, 90, 0.40))
        context.fill(CGRect(x: x0 + margin * worldScale - line / 2, y: visible.minY, width: line, height: visible.height))
      }
    }
  }
}


/// In "Select text", a tap on a mark opens the app's popover: PDFKit's own taps on the page (its menu for an annotation
/// in markup mode: copy, highlight, remove, add note) wait until it is clear the tap isn't one. A tap elsewhere is
/// left to PDFKit, so links still open.
extension StudyPDFView: UIGestureRecognizerDelegate {
  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === markTap else { return super.gestureRecognizerShouldBegin(gestureRecognizer) }
    return marks.mark(at: gestureRecognizer.location(in: pdfView)) != nil || pdfView.currentSelection != nil
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === markTap, let view = other.view, view.isDescendant(of: pdfView) else { return false }
    // Not the canvases': the Pencil draws on as before.
    return !canvases.contains { view.isDescendant(of: $0) }
  }
}
