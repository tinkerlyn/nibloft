import CoreText
import UIKit

/// What the text layer tells its view: an intent to journal (src/ink/objects/text.ts `TextIntent` with a `token`),
/// the selected text and where it is, and a part of the view that the keyboard should leave visible.
@MainActor protocol InkTextHost: AnyObject {
  func textIntent(_ json: String, token: String)
  func textSelected(_ id: String?, frame: CGRect?)
  /// Keep `frame` (in the view) above `keyboardTop`, the keyboard's upper edge in the view, by moving the camera.
  func textReveal(_ frame: CGRect, keyboardTop: CGFloat)
  /// A message to show: typing or pasting past the limit was refused.
  func textNotice(_ message: String)
}

/// Text widths from Core Text at the item's own font size, each string measured once per size, like the browser's
/// canvas measure (text.ts `canvasMeasure`): the system font changes its optical size, so text is measured and drawn at
/// its size in ink units and only scaled as a whole.
@MainActor enum InkTextMeasure {
  private static var widths = [String: Double]()
  private static var fonts = [Double: UIFont]()

  static func font(_ size: Double) -> UIFont {
    if let font = fonts[size] { return font }
    let font = UIFont.systemFont(ofSize: CGFloat(size))
    if fonts.count > 256 { fonts.removeAll() }
    fonts[size] = font
    return font
  }

  static func width(_ text: String, size: Double) -> Double {
    guard !text.isEmpty else { return 0 }
    let key = "\(size)\u{0}\(text)"
    if let width = widths[key] { return width }
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [.font: font(size)]))
    let width = Double(CTLineGetTypographicBounds(line, nil, nil, nil))
    // Breaking a long word measures every prefix: keep only short strings.
    if text.utf16.count <= 256 {
      if widths.count > 50_000 { widths.removeAll() }
      widths[key] = width
    }
    return width
  }

  /// Where the baseline sits below the top of a line box: half the leading above and below the font's box.
  static func baseline(_ size: Double) -> Double {
    let font = font(size)
    return (InkTextLayoutEngine.lineHeight * size + Double(font.ascender) + Double(font.descender)) / 2
  }

  static func layout(_ spec: InkTextSpec) -> InkTextLayout {
    InkTextLayoutEngine.layout(spec.text, size: spec.size, width: spec.width, measure: { width($0, size: $1) })
  }
}

/// One text item, drawn at its size in ink units and scaled by the camera as a whole, so its glyphs and line breaks are
/// the same at every zoom. Glyphs may reach past the box (italics, accents): the view has a margin around it.
@MainActor final class InkTextItemView: UIView {
  private(set) var spec: InkTextSpec
  private(set) var layout: InkTextLayout
  var box: CGRect { InkTextLayoutEngine.box(spec, layout: layout) }
  var margin: Double { spec.size * 0.5 }
  var pixelScale: CGFloat = 1 {
    didSet { if abs(oldValue - pixelScale) > 0.01 { contentScaleFactor = pixelScale; setNeedsDisplay() } }
  }

  init(spec: InkTextSpec) {
    self.spec = spec
    self.layout = InkTextMeasure.layout(spec)
    super.init(frame: .zero)
    isOpaque = false
    backgroundColor = .clear
    isUserInteractionEnabled = false
    layer.anchorPoint = .zero
    isAccessibilityElement = true
    accessibilityTraits = [.staticText]
    resize()
  }

  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

  func update(_ next: InkTextSpec) {
    guard next != spec else { return }
    let relayout = next.text != spec.text || next.size != spec.size || next.width != spec.width
    spec = next
    if relayout { layout = InkTextMeasure.layout(next) }
    resize()
    setNeedsDisplay()
  }

  private func resize() {
    let box = self.box
    bounds = CGRect(x: 0, y: 0, width: box.width + 2 * margin, height: box.height + 2 * margin)
    accessibilityValue = spec.text
  }

  /// Placed under the camera: view = world × scale + origin.
  func place(scale: CGFloat, origin: CGPoint) {
    transform = CGAffineTransform(scaleX: scale, y: scale)
    layer.position = CGPoint(x: (spec.x - margin) * scale + origin.x, y: (spec.y - margin) * scale + origin.y)
  }

  override func draw(_ rect: CGRect) {
    let color = InkTextColor.color(spec.color)
    let size = spec.size
    let font = InkTextMeasure.font(size)
    let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
    let top = InkTextMeasure.baseline(size) - Double(font.ascender)
    for (index, line) in layout.lines.enumerated() where !line.text.isEmpty {
      let x = margin + InkTextLayoutEngine.lineOffset(line, boxWidth: layout.width, align: spec.align)
      let y = margin + Double(index) * size * InkTextLayoutEngine.lineHeight + top
      (line.text as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: attributes)
    }
  }
}

enum InkTextColor {
  /// `#rrggbb[aa]` as resolved by the page; anything else draws as the theme's ink (`default`).
  static func color(_ hex: String) -> UIColor {
    guard hex.first == "#", hex.count == 7 || hex.count == 9, let rgba = UInt32(hex.dropFirst(), radix: 16) else { return .label }
    let value = hex.count == 7 ? rgba << 8 | 255 : rgba
    return UIColor(red: Double(value >> 24) / 255, green: Double((value >> 16) & 255) / 255,
                   blue: Double((value >> 8) & 255) / 255, alpha: Double(value & 255) / 255)
  }
}

/// The outline of the selected text and its six handles (corners scale it, sides set its wrapping width), drawn in
/// screen points so they keep their size at every zoom. Each handle answers touches within 22 points: a 44-point target.
@MainActor final class InkTextChrome: UIView {
  var frameRect = CGRect.null { didSet { setNeedsDisplay() } }
  var showsHandles = true { didSet { setNeedsDisplay() } }
  static let handleRadius: CGFloat = 6
  static let reach: CGFloat = 22

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    backgroundColor = .clear
    isUserInteractionEnabled = false
    contentMode = .redraw
  }

  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

  override func draw(_ rect: CGRect) {
    guard !frameRect.isNull, let context = UIGraphicsGetCurrentContext() else { return }
    let accent = UIColor.systemBlue
    context.setStrokeColor(accent.cgColor)
    context.setLineWidth(1.5)
    context.stroke(frameRect.insetBy(dx: -1, dy: -1))
    guard showsHandles else { return }
    for handle in InkTextHandle.allCases {
      let p = handle.point(in: frameRect.insetBy(dx: -1, dy: -1))
      let circle = CGRect(x: p.x - Self.handleRadius, y: p.y - Self.handleRadius, width: 2 * Self.handleRadius, height: 2 * Self.handleRadius)
      context.setFillColor(UIColor.systemBackground.cgColor)
      context.fillEllipse(in: circle)
      context.setStrokeColor(accent.cgColor)
      context.strokeEllipse(in: circle)
    }
  }
}

/// The system text view, set like the item it edits (font, size, line height, alignment, wrapping width) and scaled
/// by the camera, so dictation, autocorrection, marked text of other input methods, the clipboard and a hardware
/// keyboard work as everywhere on iPad. Escape and ⌘Return end the editing and keep the text.
@MainActor final class InkTextEditor: UITextView {
  var onEnd: (() -> Void)?

  override var keyCommands: [UIKeyCommand]? {
    [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(finish)),
     UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(finish))]
  }

  @objc private func finish() { onEnd?() }
}

/// The texts of one sheet or board over its ink, and the Text mode that places, selects, moves, resizes and edits them.
/// Outside Text mode nothing here takes a touch: the layer only draws, and VoiceOver reads each text.
@MainActor final class InkTextLayer: UIView, UITextViewDelegate {
  weak var host: InkTextHost?
  private var specs: [InkTextSpec] = []
  private var version = -1
  private var views = [String: InkTextItemView]()
  private var order: [String] = []
  private(set) var scale: CGFloat = 1
  private(set) var origin = CGPoint.zero
  private let chrome = InkTextChrome()
  private(set) var selectedId: String?
  private(set) var style = InkTextStyle(size: 24, color: "default", display: "#202124ff")
  private var labels = [String: String]()
  var editable = true {
    didSet { if !editable { mode = false } }
  }

  /// One editing: a new text (`created` false until its create was journalled) or an existing one.
  private struct Session {
    var id: String
    var isNew: Bool
    /// The revision and text when the editing began (a change by someone else meanwhile is kept apart, never overwritten).
    var rev: Int
    var initial: String
    var spec: InkTextSpec
    /// The token of a commit made while the editing stays open (the app went to the background).
    var waiting: String?
    /// What the editing was based on before that commit, restored when the commit is refused.
    var beforeWaiting: (isNew: Bool, rev: Int, initial: String)?
  }
  private var session: Session?
  private var editor: InkTextEditor?
  /// Edits sent but not yet journalled: shown as sent until the page's next `texts`.
  private var optimistic = [String: InkTextSpec?]()

  /// Text mode: a finger places, selects, moves and edits texts; only the Pencil draws.
  var mode = false {
    didSet {
      guard oldValue != mode else { return }
      if !mode { endEditing(); select(nil) }
      updateChrome()
      openPendingEdit()
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    backgroundColor = .clear
    clipsToBounds = false
    addSubview(chrome)
    NotificationCenter.default.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
  }

  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

  /// Only the editor takes touches: everything else reaches the canvas and the view's own recognizers.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard let editor, !editor.isHidden else { return nil }
    let inside = editor.convert(point, from: self)
    return editor.point(inside: inside, with: event) ? editor.hitTest(inside, with: event) : nil
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    chrome.frame = bounds
    updateChrome()
  }

  // MARK: Items

  func set(_ update: InkTextsUpdate) {
    guard update.version != version else { return }
    version = update.version
    style = update.style
    labels = update.labels
    optimistic.removeAll()
    specs = update.items
    apply()
  }

  private var shown: [InkTextSpec] {
    var list = specs.filter { optimistic[$0.id] == nil }
    for (id, spec) in optimistic {
      if let spec { list.append(spec) } else { list.removeAll { $0.id == id } }
    }
    // Optimistic items keep the page's drawing order where they have one.
    let index = Dictionary(uniqueKeysWithValues: specs.enumerated().map { ($1.id, $0) })
    return list.sorted { (index[$0.id] ?? Int.max) < (index[$1.id] ?? Int.max) }
  }

  private func apply() {
    let list = shown
    let ids = Set(list.map(\.id))
    for (id, view) in views where !ids.contains(id) {
      view.removeFromSuperview()
      views[id] = nil
    }
    for spec in list {
      let view = views[spec.id] ?? {
        let view = InkTextItemView(spec: spec)
        views[spec.id] = view
        return view
      }()
      view.update(spec)
      describe(view)
      view.isHidden = session?.id == spec.id
    }
    order = list.map(\.id)
    // Drawing order among texts: later above. All texts sit above the ink (PencilKit draws every stroke in one layer).
    for id in order { if let view = views[id] { insertSubview(view, belowSubview: chrome) } }
    if let editor { bringSubviewToFront(editor) }
    if let selectedId, views[selectedId] == nil, session?.id != selectedId { select(nil) }
    place()
    if UIAccessibility.isVoiceOverRunning { UIAccessibility.post(notification: .layoutChanged, argument: nil) }
  }

  func setCamera(scale: CGFloat, origin: CGPoint, settled: Bool) {
    self.scale = scale
    self.origin = origin
    place(settled: settled)
  }

  private func place(settled: Bool = true) {
    let pixels = window?.screen.scale ?? traitCollection.displayScale
    for view in views.values {
      view.place(scale: scale, origin: origin)
      if settled {
        // Sharp at this zoom where it is on screen, within a bounded backing store; off screen, the least memory.
        view.pixelScale = InkTextLayoutEngine.pixelScale(
          side: max(view.bounds.width, view.bounds.height), screenScale: pixels, cameraScale: scale, visible: view.frame.intersects(bounds))
      }
    }
    if let editor, let session { placeEditor(editor, session.spec) }
    updateChrome()
  }

  func toView(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x * scale + origin.x, y: p.y * scale + origin.y) }
  func toWorld(_ p: CGPoint) -> CGPoint { CGPoint(x: (p.x - origin.x) / scale, y: (p.y - origin.y) / scale) }
  func toView(_ r: CGRect) -> CGRect { CGRect(origin: toView(r.origin), size: CGSize(width: r.width * scale, height: r.height * scale)) }

  /// The text under a point of this view, topmost first, within a few points of its box.
  func item(at point: CGPoint) -> InkTextItemView? {
    let slop = 12 / scale
    let world = toWorld(point)
    for id in order.reversed() {
      guard let view = views[id] else { continue }
      if view.box.insetBy(dx: -slop, dy: -slop).contains(world) { return view }
    }
    return nil
  }

  // MARK: Selection

  func select(_ id: String?) {
    guard selectedId != id else { updateChrome(); return }
    selectedId = id
    updateChrome()
  }

  private func selectedFrame() -> CGRect? {
    guard let id = selectedId else { return nil }
    if let session, session.id == id, let editor { return editor.frame }
    guard let view = views[id] else { return nil }
    return toView(view.box)
  }

  private func updateChrome() {
    let frame = selectedFrame()
    chrome.frameRect = frame ?? .null
    chrome.showsHandles = session == nil && mode && editable
    host?.textSelected(session == nil ? selectedId : nil, frame: session == nil ? frame : nil)
  }

  /// A handle of the selected text under a point, within its 44-point target.
  func handle(at point: CGPoint) -> InkTextHandle? {
    guard session == nil, mode, editable, let frame = selectedFrame() else { return nil }
    let box = frame.insetBy(dx: -1, dy: -1)
    return InkTextHandle.allCases
      .map { ($0, hypot($0.point(in: box).x - point.x, $0.point(in: box).y - point.y)) }
      .filter { $0.1 <= InkTextChrome.reach }
      .min { $0.1 < $1.1 }?.0
  }

  /// Whether a finger touching this point moves or resizes a text, rather than panning.
  func grabs(_ point: CGPoint) -> Bool {
    guard mode, editable, session == nil else { return false }
    return handle(at: point) != nil || item(at: point) != nil
  }

  // MARK: Taps

  /// A tap in Text mode: on the selected text, edit it; on another text, select it; elsewhere, end the selection or
  /// start a new text there.
  func tap(at point: CGPoint) {
    guard mode, editable else { return }
    if session != nil { endEditing(); return }
    if let view = item(at: point) {
      if selectedId == view.spec.id { beginEditing(view.spec, isNew: false) } else { select(view.spec.id) }
      return
    }
    if selectedId != nil { select(nil); return }
    let world = toWorld(point)
    let at = InkTextLayoutEngine.placement(tap: world, size: style.size)
    let spec = InkTextSpec(id: UUID().uuidString.lowercased(), rev: 0, x: at.x, y: at.y, text: "", size: style.size,
                           color: style.display, width: nil, align: nil, pending: true)
    beginEditing(spec, isNew: true, storedColor: style.color)
  }

  /// A double tap on a text edits it.
  func doubleTap(at point: CGPoint) {
    guard mode, editable, session == nil, let view = item(at: point) else { return }
    select(view.spec.id)
    beginEditing(view.spec, isNew: false)
  }

  // MARK: Dragging

  private enum Drag {
    case move(InkTextSpec, start: CGPoint)
    case resize(InkTextSpec, InkTextHandle, box: CGRect, start: CGPoint)
  }
  private var drag: Drag?
  private var dragMoved = false

  func beginDrag(at point: CGPoint) -> Bool {
    guard mode, editable, session == nil else { return false }
    if let handle = handle(at: point), let id = selectedId, let view = views[id] {
      drag = .resize(view.spec, handle, box: view.box, start: toWorld(point))
    } else if let view = item(at: point) {
      select(view.spec.id)
      drag = .move(view.spec, start: toWorld(point))
    } else {
      return false
    }
    dragMoved = false
    return true
  }

  func dragChanged(to point: CGPoint) {
    guard let drag else { return }
    let world = toWorld(point)
    switch drag {
    case let .move(spec, start):
      dragMoved = true
      var moved = spec
      moved.x = spec.x + (world.x - start.x)
      moved.y = spec.y + (world.y - start.y)
      views[spec.id]?.update(moved)
      views[spec.id]?.place(scale: scale, origin: origin)
    case let .resize(spec, handle, box, start):
      dragMoved = true
      let next = resized(spec, handle, box: box, start: start, to: world)
      views[spec.id]?.update(next.spec)
      views[spec.id]?.place(scale: scale, origin: origin)
    }
    updateChrome()
  }

  /// The preview of a handle drag and what it sends: a corner scales (the browser's `textScale`), a side sets the
  /// wrapping width (`textWidth`).
  private func resized(_ spec: InkTextSpec, _ handle: InkTextHandle, box: CGRect, start: CGPoint, to world: CGPoint) -> (spec: InkTextSpec, intent: [String: Any]) {
    let minimum = max(4 / scale, 1)
    let p = handle.point(in: box)
    let next = handle.resize(box, to: CGPoint(x: p.x + world.x - start.x, y: p.y + world.y - start.y), min: minimum)
    let m = InkTextHandle.boxToBox(box, next)
    var shown = spec
    if handle.isCorner {
      shown.x = m[0] * spec.x + m[4]
      shown.y = m[3] * spec.y + m[5]
      shown.size = InkTextLayoutEngine.round2(min(1000, max(1, spec.size * m[0])))
      if let width = spec.width { shown.width = InkTextLayoutEngine.round2(min(100_000, max(1, width * m[0]))) }
      return (shown, ["type": "transform", "id": spec.id, "m": m, "scale": m[0]])
    }
    shown.x = InkTextLayoutEngine.round2(next.minX)
    shown.width = InkTextLayoutEngine.round2(max(spec.size, next.width))
    return (shown, ["type": "width", "id": spec.id, "x": Double(next.minX), "width": Double(next.width)])
  }

  func endDrag(at point: CGPoint, cancelled: Bool) {
    guard let drag else { return }
    self.drag = nil
    let world = toWorld(point)
    switch drag {
    case let .move(spec, start):
      let dx = InkTextLayoutEngine.round2(world.x - start.x), dy = InkTextLayoutEngine.round2(world.y - start.y)
      guard !cancelled, dragMoved, dx != 0 || dy != 0 else { views[spec.id]?.update(spec); place(); return }
      var moved = spec
      moved.x += dx
      moved.y += dy
      send(["type": "transform", "id": spec.id, "m": [1, 0, 0, 1, dx, dy]], optimistic: moved)
    case let .resize(spec, handle, box, start):
      guard !cancelled, dragMoved else { views[spec.id]?.update(spec); place(); return }
      let next = resized(spec, handle, box: box, start: start, to: world)
      send(next.intent, optimistic: next.spec)
    }
  }

  // MARK: Editing

  private func beginEditing(_ spec: InkTextSpec, isNew: Bool, storedColor: String? = nil) {
    endEditing()
    var spec = spec
    if isNew, let storedColor { spec.align = nil; self.newColor = storedColor }
    session = Session(id: spec.id, isNew: isNew, rev: spec.rev, initial: spec.text, spec: spec)
    select(spec.id)
    let editor = InkTextEditor(frame: .zero, textContainer: nil)
    editor.backgroundColor = .clear
    editor.textContainerInset = .zero
    editor.textContainer.lineFragmentPadding = 0
    editor.isScrollEnabled = false
    editor.layer.anchorPoint = .zero
    editor.delegate = self
    editor.onEnd = { [weak self] in self?.endEditing() }
    editor.accessibilityLabel = labels["editText"] ?? "Text"
    editor.layer.borderColor = UIColor.systemBlue.withAlphaComponent(0.6).cgColor
    let font = InkTextMeasure.font(spec.size)
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = spec.size * InkTextLayoutEngine.lineHeight
    paragraph.maximumLineHeight = spec.size * InkTextLayoutEngine.lineHeight
    paragraph.alignment = spec.align == "center" ? .center : spec.align == "right" ? .right : .left
    paragraph.lineBreakMode = .byWordWrapping
    let tab = InkTextMeasure.width("    ", size: spec.size)
    paragraph.tabStops = []
    paragraph.defaultTabInterval = max(1, tab)
    // Glyphs sit in a line box 1.2 × size tall as the item draws them: baseline from the font's ascent and descent.
    let offset = (spec.size * InkTextLayoutEngine.lineHeight - Double(font.lineHeight)) / 2
    let attributes: [NSAttributedString.Key: Any] = [
      .font: font, .foregroundColor: InkTextColor.color(spec.color), .paragraphStyle: paragraph,
      .baselineOffset: max(0, offset) / 2,
    ]
    editor.typingAttributes = attributes
    editor.attributedText = NSAttributedString(string: spec.text, attributes: attributes)
    editor.tintColor = InkTextColor.color(spec.color)
    self.editor = editor
    addSubview(editor)
    views[spec.id]?.isHidden = true
    placeEditor(editor, spec)
    editor.becomeFirstResponder()
    let end = editor.endOfDocument
    editor.selectedTextRange = editor.textRange(from: end, to: end)
    updateChrome()
    if let keyboardTop { host?.textReveal(editor.frame, keyboardTop: keyboardTop) }
  }

  private var newColor: String?

  private func placeEditor(_ editor: InkTextEditor, _ spec: InkTextSpec) {
    var shown = spec
    shown.text = editor.text ?? ""
    let layout = InkTextMeasure.layout(shown)
    let width = spec.width ?? (layout.width + spec.size * 0.6)
    let height = max(layout.height, spec.size * InkTextLayoutEngine.lineHeight)
    editor.textContainer.size = CGSize(width: spec.width ?? CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    editor.textContainer.widthTracksTextView = spec.width != nil
    editor.transform = .identity
    editor.bounds = CGRect(x: 0, y: 0, width: width, height: height + spec.size * 0.2)
    editor.transform = CGAffineTransform(scaleX: scale, y: scale)
    editor.layer.position = toView(CGPoint(x: spec.x, y: spec.y))
    editor.layer.borderWidth = 1.5 / max(scale, 0.01)
  }

  func textViewDidChange(_ textView: UITextView) {
    guard let editor, let session else { return }
    placeEditor(editor, session.spec)
    updateChrome()
  }

  func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
    if InkTextIntent.fits(textView.text ?? "", replacing: range, with: text) { return true }
    let message = labels["tooLong"] ?? "Too long"
    UIAccessibility.post(notification: .announcement, argument: message)
    host?.textNotice(message)
    return false
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    if textView === editor { endEditing() }
  }

  /// Ends the editing and journals it: a new text with some text is made, an edited one changed, an emptied one deleted.
  func endEditing() {
    guard let session, let editor else { return }
    self.session = nil
    self.editor = nil
    let text = editor.text ?? ""
    editor.delegate = nil
    editor.resignFirstResponder()
    editor.removeFromSuperview()
    views[session.id]?.isHidden = false
    commit(session, text: text)
    updateChrome()
  }

  /// The app goes to the background: an open editing is journalled now and stays open, so nothing typed waits on a
  /// process the system may end.
  @objc private func willResignActive() {
    guard var session, let editor else { return }
    let text = editor.text ?? ""
    let token = commit(session, text: text)
    if let token {
      session.waiting = token
      session.beforeWaiting = (session.isNew, session.rev, session.initial)
      if session.isNew { session.isNew = false; session.rev = 1 } else { session.rev += 1 }
      session.initial = text
    }
    self.session = session
  }

  /// The page answered a commit (`textReply`): the item now carries `rev` (a kept copy has another ID), or the commit
  /// was refused and its text comes back into an editor so that nothing typed is lost.
  func reply(_ json: String) {
    guard let data = json.data(using: .utf8),
          let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let token = reply["token"] as? String else { return }
    if let edit = reply["edit"] as? String {
      // VoiceOver's Edit: the page turned Text mode on; the editor opens once the mode has arrived.
      pendingEdit = edit
      openPendingEdit()
      return
    }
    if var session, session.waiting == token {
      if reply["restore"] != nil, let before = session.beforeWaiting {
        // The commit made for the background was refused: the editing goes on from what it was based on, and the
        // text is still in the open editor.
        session.isNew = before.isNew
        session.rev = before.rev
        session.initial = before.initial
        restored(token)
      } else if let id = reply["id"] as? String, let rev = reply["rev"] as? Int {
        session.id = id
        session.rev = rev
        session.spec.id = id
      }
      session.waiting = nil
      session.beforeWaiting = nil
      self.session = session
      return
    }
    if let restore = reply["restore"] as? [String: Any], session == nil, editable {
      // Refused before it was queued (too long, too large): the text goes back into an editor. The page kept it in
      // Changes not sent until it is shown again; where it cannot be shown, it stays there.
      let text = restore["text"] as? String ?? ""
      if let id = restore["id"] as? String, let view = views[id] {
        var spec = view.spec
        spec.text = text
        beginEditing(spec, isNew: false)
        editor?.text = text
        restored(token)
      } else if let x = restore["x"] as? Double, let y = restore["y"] as? Double {
        let spec = InkTextSpec(id: UUID().uuidString.lowercased(), rev: 0, x: x, y: y, text: text, size: restore["size"] as? Double ?? style.size,
                               color: style.display, width: restore["width"] as? Double, align: nil, pending: true)
        beginEditing(spec, isNew: true, storedColor: restore["color"] as? String ?? style.color)
        restored(token)
      }
    } else if let selected = reply["select"] as? String, session == nil {
      select(selected)
    }
  }

  /// Tells the page that the refused commit `token` is in an editor again, so it no longer keeps it for Changes not sent.
  private func restored(_ token: String) {
    let signal = UUID().uuidString.lowercased()
    guard let json = InkTextIntent.json(["type": "restored", "of": token, "token": signal]) else { return }
    host?.textIntent(json, token: signal)
  }

  /// A text VoiceOver asked to edit, opened once Text mode is on.
  private var pendingEdit: String?

  private func openPendingEdit() {
    guard mode, editable, let id = pendingEdit else { return }
    pendingEdit = nil
    select(id)
    if let view = views[id] { beginEditing(view.spec, isNew: false) }
  }

  @discardableResult
  private func commit(_ session: Session, text: String) -> String? {
    if session.isNew {
      guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { optimistic[session.id] = nil; apply(); return nil }
      var payload: [String: Any] = ["x": session.spec.x, "y": session.spec.y, "text": text, "size": session.spec.size, "color": newColor ?? style.color]
      if let width = session.spec.width { payload["width"] = width }
      var shown = session.spec
      shown.text = text
      return send(["type": "create", "id": session.id, "payload": payload], optimistic: shown)
    }
    guard text != session.initial else { return nil }
    var shown = session.spec
    shown.text = text
    let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return send(["type": "text", "id": session.id, "rev": session.rev, "initial": session.initial, "text": text,
                 "copyId": UUID().uuidString.lowercased()], optimistic: empty ? nil : shown, removes: empty)
  }

  // MARK: Actions

  /// VoiceOver and the keyboard: move the selected or given text by a step, or delete it.
  func nudge(_ id: String, dx: Double, dy: Double) {
    guard editable, let view = views[id] else { return }
    var moved = view.spec
    moved.x += dx
    moved.y += dy
    send(["type": "transform", "id": id, "m": [1, 0, 0, 1, dx, dy]], optimistic: moved)
  }

  func delete(_ id: String) {
    guard editable, views[id] != nil else { return }
    if selectedId == id { select(nil) }
    send(["type": "delete", "id": id], optimistic: nil, removes: true)
  }

  @discardableResult
  private func send(_ intent: [String: Any], optimistic shown: InkTextSpec?, removes: Bool = false) -> String? {
    let token = UUID().uuidString.lowercased()
    var intent = intent
    intent["token"] = token
    guard let json = InkTextIntent.json(intent), let id = intent["id"] as? String else { return nil }
    if let shown { optimistic[id] = .some(shown) } else if removes { optimistic[id] = .some(nil) }
    apply()
    host?.textIntent(json, token: token)
    return token
  }

  // MARK: Keyboard

  /// The keyboard's upper edge in this view while it covers part of it.
  private var keyboardTop: CGFloat?

  @objc private func keyboardChanged(_ notification: Notification) {
    guard let window, let end = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
    let keyboard = convert(window.convert(end, from: window.screen.coordinateSpace), from: window)
    keyboardTop = keyboard.minY < bounds.maxY && keyboard.intersects(bounds) ? keyboard.minY : nil
    if let editor, let keyboardTop { host?.textReveal(editor.frame, keyboardTop: keyboardTop) }
  }

  // MARK: Accessibility

  private func describe(_ view: InkTextItemView) {
    let spec = view.spec
    view.accessibilityLabel = spec.pending ? "\(labels["text"] ?? "Text"), \(labels["pending"] ?? "")" : (labels["text"] ?? "Text")
    view.accessibilityValue = spec.text
    guard editable else { view.accessibilityCustomActions = nil; return }
    // The actions capture only the item's ID: made once per view while it stays editable.
    if view.accessibilityCustomActions?.isEmpty == false { return }
    let id = spec.id
    let step = 10.0
    func action(_ key: String, _ run: @escaping (InkTextLayer) -> Void) -> UIAccessibilityCustomAction {
      UIAccessibilityCustomAction(name: labels[key] ?? key) { [weak self] _ in
        guard let self else { return false }
        run(self)
        return true
      }
    }
    view.accessibilityCustomActions = [
      // Through the page, which owns Text mode (its toolbar, recognizers and the finger-drawing block).
      action("edit") { layer in layer.requestEdit(id) },
      action("moveLeft") { $0.nudge(id, dx: -step, dy: 0) },
      action("moveRight") { $0.nudge(id, dx: step, dy: 0) },
      action("moveUp") { $0.nudge(id, dx: 0, dy: -step) },
      action("moveDown") { $0.nudge(id, dx: 0, dy: step) },
      action("delete") { $0.delete(id) },
    ]
  }

  private func requestEdit(_ id: String) {
    if mode { pendingEdit = id; openPendingEdit(); return }
    let token = UUID().uuidString.lowercased()
    guard let json = InkTextIntent.json(["type": "requestEdit", "id": id, "token": token]) else { return }
    host?.textIntent(json, token: token)
  }

  /// The texts in drawing order, for the view's accessibility elements.
  var accessibleItems: [UIView] {
    order.compactMap { views[$0] }.filter { !$0.isHidden } + (editor.map { [$0] } ?? [])
  }
}
