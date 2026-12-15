import PencilKit
import UIKit

/// Which page the tool picker serves, and the strings of its accessory.
struct InkPaletteConfig: Decodable, Equatable {
  enum Kind: String, Decodable { case notebook, whiteboard, file }
  var kind: Kind
  var labels: [String: String] = [:]
  var editable = true
  /// The page acknowledges every commit once journalled or refused (`InkUpdate.settled`, `refused`).
  var settles = false

  private enum CodingKeys: String, CodingKey { case kind, labels, editable, settles }

  init(kind: Kind) { self.kind = kind }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    kind = try container.decode(Kind.self, forKey: .kind)
    labels = try container.decodeIfPresent([String: String].self, forKey: .labels) ?? [:]
    editable = try container.decodeIfPresent(Bool.self, forKey: .editable) ?? true
    settles = try container.decodeIfPresent(Bool.self, forKey: .settles) ?? false
  }

  var isFile: Bool { kind == .file }

  static let english = [
    "undo": "Undo", "redo": "Redo", "fingerDrawing": "Draw with Finger",
    "undoDropped": "Couldn't undo: those strokes were changed meanwhile.",
  ]

  func label(_ key: String) -> String { labels[key] ?? Self.english[key] ?? key }
}

/// The system PencilKit tool picker's tools, and how each maps to the portable stroke (docs/INK_FORMAT.md).
///
/// The picker offers the inks whose painted width the canonical round outline keeps: pen, monoline and pencil, the
/// marker as the highlighter, both erasers and the ruler. There is no lasso (as on `main`). Fountain pen, watercolor,
/// crayon and reed are left out: the web cannot draw their nibs or textures. The picker's own colours replace the study swatches of
/// the old palette; its pure black is stored as the `default` token, which follows dark mode on a board like the web's.
enum InkPickerTools {
  static func items(file: Bool) -> [PKToolPickerItem] {
    let pen = file ? PencilInk.color("#2563eb") : UIColor.black
    return [
      PKToolPickerInkingItem(type: .pen, color: pen),
      PKToolPickerInkingItem(type: .monoline, color: pen),
      PKToolPickerInkingItem(type: .pencil, color: pen),
      PKToolPickerInkingItem(type: .marker, color: PencilInk.color("#facc15")),
      PKToolPickerEraserItem(type: .vector),
      PKToolPickerRulerItem(),
    ]
  }

  /// The tool state for what the picker selected, or nil for an item that is not a drawing tool here: the previous
  /// tool then stays.
  static func state(for tool: any PKTool, file: Bool, fingerDrawing: Bool?) -> InkToolState? {
    var state = InkToolState()
    state.fileColors = file
    state.fingerDrawing = fingerDrawing
    switch tool {
    case let inking as PKInkingTool:
      let highlighter = inking.inkType == .marker
      state.mode = highlighter ? .highlighter : .pen
      state.ink = highlighter ? "pen" : packedName(inking.inkType)
      // The painted width at the picker's width, kept in content units: ink keeps its size on the page at any zoom.
      // The marker's chisel paints about its full width along the nib; the round highlighter takes that width.
      state.width = highlighter ? max(1, inking.width) : max(0.25, InkNib.renderedDiameter(size: inking.width, ink: inking.inkType))
      let (r, g, b) = components(inking.color)
      state.annotationColor = nearestAnnotation(r, g, b)
      if file {
        state.color = hex(r, g, b)
      } else if highlighter {
        // The web's highlighter colours carry a 40 % alpha and multiply (apps/web/src/surface/ink/tools.ts).
        state.color = hex(r, g, b) + "66"
      } else {
        state.color = r == 0 && g == 0 && b == 0 ? "default" : hex(r, g, b) + "ff"
      }
    case let eraser as PKEraserTool:
      state.mode = eraser.eraserType == .vector ? .eraser : .pixelEraser
      state.bitmapEraser = eraser.eraserType == .vector ? .fixedWidthBitmap : eraser.eraserType
      state.eraserScreenWidth = eraser.width
    default:
      return nil
    }
    return state
  }

  static func packedName(_ ink: PKInk.InkType) -> String {
    switch ink {
    case .monoline: "monoline"
    case .pencil: "pencil"
    case .fountainPen: "fountain"
    default: "pen"
    }
  }

  /// Light-appearance sRGB bytes of a picker colour (its alpha is carried by the tool, not the colour).
  static func components(_ color: UIColor) -> (UInt8, UInt8, UInt8) {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 1
    let resolved = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))
    guard resolved.getRed(&r, green: &g, blue: &b, alpha: &a) else { return (0, 0, 0) }
    return (PencilInk.channel(r), PencilInk.channel(g), PencilInk.channel(b))
  }

  static func hex(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> String { String(format: "#%02x%02x%02x", r, g, b) }

  /// The study colour (packages/shared ANNOTATION_COLORS) nearest to a colour, for the File annotation's colour.
  static func nearestAnnotation(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> String {
    let max = Swift.max(r, g, b), min = Swift.min(r, g, b)
    // Greys and black are "gray": the reader's default pen colour (#1f2937) is filed as gray too.
    if Int(max) - Int(min) < 40 { return "gray" }
    var best = "gray", distance = Int.max
    for (name, value) in FileInkStroke.palette where name != "gray" {
      let rgb = UInt32(value.dropFirst(), radix: 16) ?? 0
      let dr = Int(r) - Int(rgb >> 16), dg = Int(g) - Int((rgb >> 8) & 255), db = Int(b) - Int(rgb & 255)
      let candidate = dr * dr + dg * dg + db * db
      if candidate < distance || (candidate == distance && name < best) { best = name; distance = candidate }
    }
    return best
  }
}

/// The system tool picker for one ink view: Apple's pens, widths, colours, erasers and ruler. Its accessory button (the
/// picker's one slot for app controls) undoes on a tap; a long press offers redo and finger drawing.
@MainActor final class InkToolPickerController: NSObject, PKToolPickerObserver {
  let picker: PKToolPicker
  let file: Bool
  var config: InkPaletteConfig { didSet { refreshAccessory() } }
  var onChange: ((InkToolState) -> Void)?
  var onFingerDrawing: ((Bool) -> Void)?
  var onRuler: ((Bool) -> Void)?
  var onUndo: (() -> Void)?
  var onRedo: (() -> Void)?
  var canUndo: () -> Bool = { false }
  var canRedo: () -> Bool = { false }
  private(set) var fingerDrawing: Bool?
  private static let defaults = UserDefaults.standard
  private var fingerKey: String { "nibloft.ink.picker.\(file ? "file" : "surface").finger" }

  init(config: InkPaletteConfig) {
    self.config = config
    file = config.isFile
    picker = PKToolPicker(toolItems: InkPickerTools.items(file: config.isFile))
    super.init()
    picker.stateAutosaveName = "nibloft.ink.picker.\(file ? "file" : "surface")"
    // Colours are authored for light paper (INK_FORMAT.md): the picker must not invert them in dark mode.
    picker.colorUserInterfaceStyle = .light
    picker.showsDrawingPolicyControls = false
    fingerDrawing = Self.defaults.object(forKey: fingerKey) as? Bool
    picker.addObserver(self)
    refreshAccessory()
  }

  /// The selected drawing tool, or nil when the selection is not one (the previous tool then stays).
  var state: InkToolState? {
    picker.selectedToolItem.tool.flatMap { InkPickerTools.state(for: $0, file: file, fingerDrawing: fingerDrawing) }
  }

  /// The tool to start with.
  var initialState: InkToolState {
    state ?? InkPickerTools.state(for: PKInkingTool(.pen, color: .black), file: file, fingerDrawing: fingerDrawing)!
  }

  func show(for responder: UIResponder, visible: Bool) {
    picker.setVisible(visible, forFirstResponder: responder)
    if visible, !responder.isFirstResponder { responder.becomeFirstResponder() }
  }

  func toolPickerSelectedToolItemDidChange(_ toolPicker: PKToolPicker) { if let state { onChange?(state) } }
  func toolPickerIsRulerActiveDidChange(_ toolPicker: PKToolPicker) { onRuler?(toolPicker.isRulerActive) }

  func refreshAccessory() {
    let undo = UIAction(title: config.label("undo"), image: UIImage(systemName: "arrow.uturn.backward")) { [weak self] _ in self?.onUndo?() }
    let menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] completion in
      guard let self else { completion([]); return }
      let undo = UIAction(title: self.config.label("undo"), image: UIImage(systemName: "arrow.uturn.backward"),
                          attributes: self.canUndo() ? [] : .disabled) { [weak self] _ in self?.onUndo?() }
      let redo = UIAction(title: self.config.label("redo"), image: UIImage(systemName: "arrow.uturn.forward"),
                          attributes: self.canRedo() ? [] : .disabled) { [weak self] _ in self?.onRedo?() }
      let finger = self.fingerDrawing ?? !UIPencilInteraction.prefersPencilOnlyDrawing
      let drawing = UIAction(title: self.config.label("fingerDrawing"), image: UIImage(systemName: "hand.draw"),
                             state: finger ? .on : .off) { [weak self] _ in self?.setFingerDrawing(!finger) }
      completion([UIMenu(options: .displayInline, children: [undo, redo]), drawing])
    }])
    let item = UIBarButtonItem(primaryAction: undo, menu: menu)
    item.accessibilityLabel = config.label("undo")
    picker.accessoryItem = item
  }

  private func setFingerDrawing(_ value: Bool) {
    fingerDrawing = value
    Self.defaults.set(value, forKey: fingerKey)
    onFingerDrawing?(value)
  }
}

/// Undo and redo of a view's own gestures.
@MainActor protocol InkUndoTarget: AnyObject {
  var canUndoInk: Bool { get }
  var canRedoInk: Bool { get }
  func undo()
  func redo()
}

/// The canvas's undo manager. Undo and redo (the picker's accessory, the three-finger gestures, ⌘Z) step through the
/// view's own gesture history, which replays inverse edits as new commits. PencilKit's internal registrations land
/// here too but are never run: undoing them would change the drawing behind the ink engine's back.
final class InkUndoManager: UndoManager {
  weak var target: InkUndoTarget?

  override var canUndo: Bool { MainActor.assumeIsolated { target?.canUndoInk ?? false } }
  override var canRedo: Bool { MainActor.assumeIsolated { target?.canRedoInk ?? false } }
  override func undo() { MainActor.assumeIsolated { target?.undo() } }
  override func redo() { MainActor.assumeIsolated { target?.redo() } }
  override func undoNestedGroup() { undo() }
  override var undoActionName: String { "" }
  override var redoActionName: String { "" }

  /// Forget PencilKit's own registrations, after the drawing they refer to was replaced.
  func discardNative() { super.removeAllActions() }

  /// Tell observers (the tool picker, the undo HUD) that availability changed.
  func announce() { NotificationCenter.default.post(name: .NSUndoManagerCheckpoint, object: self) }
}
