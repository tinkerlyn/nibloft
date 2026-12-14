import UIKit

/// Which page the palette serves: its tools, colours and widths follow the web's for that page type.
struct InkPaletteConfig: Decodable, Equatable {
  enum Kind: String, Decodable { case notebook, whiteboard, file }
  var kind: Kind
  var labels: [String: String] = [:]
  var editable = true

  private enum CodingKeys: String, CodingKey { case kind, labels, editable }

  init(kind: Kind) { self.kind = kind }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    kind = try container.decode(Kind.self, forKey: .kind)
    labels = try container.decodeIfPresent([String: String].self, forKey: .labels) ?? [:]
    editable = try container.decodeIfPresent(Bool.self, forKey: .editable) ?? true
  }

  var isFile: Bool { kind == .file }
}

/// The colours and widths offered, from the web:
/// Notebook and Whiteboard: apps/web/src/surface/ink/tools.ts (`PEN_COLORS`, `HIGHLIGHTER_COLORS`, `PEN_WIDTHS`, …).
/// File: apps/web/src/reader/ink.ts and interactions.tsx (`INK_COLORS`, `HIGHLIGHTER_COLORS`, `INK_WIDTHS`), as
/// mirrored by `readerPenColors`, `readerHighlighterColors` and `readerInkWidths` in src/design/tokens.ts.
enum InkCatalog {
  struct Swatch { let color: String; let annotation: String; let label: String }

  static func pens(_ file: Bool) -> [Swatch] {
    file
      ? [.init(color: "#1f2937", annotation: "gray", label: "colorBlack"), .init(color: "#2563eb", annotation: "blue", label: "colorBlue"),
         .init(color: "#dc2626", annotation: "red", label: "colorRed"), .init(color: "#16a34a", annotation: "green", label: "colorGreen"),
         .init(color: "#ca8a04", annotation: "orange", label: "colorOrange")]
      : [.init(color: "default", annotation: "gray", label: "colorBlack"), .init(color: "blue", annotation: "blue", label: "colorBlue"),
         .init(color: "red", annotation: "red", label: "colorRed"), .init(color: "green", annotation: "green", label: "colorGreen"),
         .init(color: "#7c3aedff", annotation: "purple", label: "colorPurple"), .init(color: "#c2410cff", annotation: "orange", label: "colorOrange")]
  }

  static func highlighters(_ file: Bool) -> [Swatch] {
    file
      ? ["yellow", "green", "blue", "pink", "orange"].map { .init(color: $0, annotation: $0, label: "color" + $0.capitalized) }
      : [.init(color: "yellow", annotation: "yellow", label: "colorYellow"), .init(color: "#4ade8066", annotation: "green", label: "colorGreen"),
         .init(color: "#f472b666", annotation: "pink", label: "colorPink"), .init(color: "#60a5fa66", annotation: "blue", label: "colorBlue")]
  }

  static func penWidths(_ file: Bool) -> [Double] { file ? [1.5, 2.5, 4.5] : [1.2, 2, 3.2, 5] }
  static let highlighterWidths: [Double] = [10, 16, 24]
  static let eraserWidths: [Double] = [5, 12, 26]
  static let inks = ["pen", "monoline"]

  static let english = [
    "tools": "Writing tools", "pen": "Pen", "highlighter": "Highlighter", "eraser": "Eraser",
    "eraserStroke": "Erase whole strokes", "eraserPrecise": "Erase parts of strokes", "undo": "Undo", "redo": "Redo",
    "thickness": "Thickness", "fingerDrawing": "Draw with a finger", "minimise": "Minimise", "expand": "Show the writing tools",
    "more": "More", "inkPen": "Pen", "inkMonoline": "Monoline", "inkFountain": "Fountain pen", "inkPencil": "Pencil",
    "colorBlack": "Black", "colorBlue": "Blue", "colorRed": "Red", "colorGreen": "Green", "colorPurple": "Purple",
    "colorOrange": "Orange", "colorYellow": "Yellow", "colorPink": "Pink", "width": "Thickness {n}",
    "undoDropped": "Couldn't undo: those strokes were changed meanwhile.",
  ]
}

/// What the palette remembers for a family of pages (Notebook and Whiteboard share; File has its own colours).
struct InkPaletteState: Codable, Equatable {
  struct Style: Codable, Equatable {
    var color: String
    var annotation: String
    var width: Double
    var ink = "pen"
  }

  var mode: InkToolState.Mode = .pen
  var pen: Style
  var highlighter: Style
  var eraserWidth: Double = 12
  var partialEraser = false
  var fingerDrawing: Bool?

  static func initial(file: Bool) -> Self {
    let pen = InkCatalog.pens(file)[file ? 1 : 0]
    let highlighter = InkCatalog.highlighters(file)[0]
    return Self(pen: .init(color: pen.color, annotation: pen.annotation, width: file ? 2.5 : 2),
                highlighter: .init(color: highlighter.color, annotation: highlighter.annotation, width: 16, ink: "pen"))
  }

  func tool(file: Bool) -> InkToolState {
    var tool = InkToolState()
    tool.fileColors = file
    tool.fingerDrawing = fingerDrawing
    switch mode {
    case .pen, .highlighter:
      let style = mode == .pen ? pen : highlighter
      tool.mode = mode
      tool.ink = mode == .pen ? style.ink : "pen"
      tool.color = style.color
      tool.annotationColor = style.annotation
      tool.width = style.width
    case .eraser, .pixelEraser:
      tool.mode = partialEraser ? .pixelEraser : .eraser
      tool.width = eraserWidth
    }
    return tool
  }
}

/// The floating Pencil palette of apps/mobile/docs/design/components.md ("Pencil palette"): a glass capsule 72 pt
/// thick that snaps to the bottom, leading or trailing edge, remembers its edge on this device and minimises to a
/// 52 pt dot. Our own palette rather than PKToolPicker: the system picker cannot show the study colours as labelled
/// one-tap swatches nor the web's widths (components.md, "Pencil palette").
@MainActor final class InkPaletteView: UIView {
  enum Edge: String { case bottom, leading, trailing }

  var onChange: ((InkPaletteState) -> Void)?
  var onUndo: (() -> Void)?
  var onRedo: (() -> Void)?
  var onLayoutChange: (() -> Void)?

  private(set) var config = InkPaletteConfig(kind: .notebook)
  private(set) var state = InkPaletteState.initial(file: false)
  private(set) var edge: Edge = .bottom
  private(set) var minimised = false
  var dark = false { didSet { if oldValue != dark { rebuild() } } }
  var canUndo = false { didSet { undoButton.isEnabled = canUndo } }
  var canRedo = false { didSet { redoButton.isEnabled = canRedo } }

  private let glass = UIVisualEffectView(effect: UIGlassEffect())
  private let stack = UIStackView()
  private let undoButton = UIButton(type: .system)
  private let redoButton = UIButton(type: .system)
  private var dragStart = CGPoint.zero
  private var loadedFamily: String?
  static let thickness: CGFloat = 72
  static let dot: CGFloat = 52
  static let inset: CGFloat = 16

  override init(frame: CGRect) {
    super.init(frame: frame)
    glass.clipsToBounds = true
    glass.cornerConfiguration = .capsule()
    addSubview(glass)
    stack.alignment = .center
    stack.distribution = .equalSpacing
    stack.spacing = 2
    glass.contentView.addSubview(stack)
    accessibilityContainerType = .semanticGroup
    let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged(_:)))
    drag.allowedTouchTypes = [UITouch.TouchType.direct.rawValue as NSNumber, UITouch.TouchType.pencil.rawValue as NSNumber]
    addGestureRecognizer(drag)
    undoButton.addAction(UIAction { [weak self] _ in self?.onUndo?() }, for: .touchUpInside)
    redoButton.addAction(UIAction { [weak self] _ in self?.onRedo?() }, for: .touchUpInside)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  private var family: String { config.isFile ? "file" : "surface" }
  private static let defaults = UserDefaults.standard

  func configure(_ next: InkPaletteConfig) {
    config = next
    accessibilityLabel = label("tools")
    if loadedFamily != family {
      loadedFamily = family
      if let data = Self.defaults.data(forKey: "nibloft.ink.palette.\(family)"),
         let saved = try? JSONDecoder().decode(InkPaletteState.self, from: data) {
        state = saved
      } else {
        state = .initial(file: config.isFile)
      }
      edge = Self.defaults.string(forKey: "nibloft.ink.palette.edge").flatMap(Edge.init) ?? .bottom
      minimised = Self.defaults.bool(forKey: "nibloft.ink.palette.minimised")
    }
    isHidden = !config.editable
    rebuild()
    onChange?(state)
  }

  private func update(_ change: (inout InkPaletteState) -> Void) {
    change(&state)
    if let data = try? JSONEncoder().encode(state) { Self.defaults.set(data, forKey: "nibloft.ink.palette.\(family)") }
    rebuild()
    onChange?(state)
  }

  func label(_ key: String) -> String { config.labels[key] ?? InkCatalog.english[key] ?? key }

  // MARK: Layout

  /// The palette's frame inside `container`, keeping clear of the bottom-trailing resize grip (44 × 44).
  func preferredFrame(in container: CGRect) -> CGRect {
    if minimised {
      let size = Self.dot
      switch edge {
      case .bottom: return CGRect(x: container.midX - size / 2, y: container.maxY - Self.inset - size, width: size, height: size)
      case .leading: return CGRect(x: container.minX + Self.inset, y: container.midY - size / 2, width: size, height: size)
      case .trailing: return CGRect(x: container.maxX - Self.inset - size, y: container.midY - size / 2, width: size, height: size)
      }
    }
    let fitting = stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    if edge == .bottom {
      let width = min(max(0, container.width - 2 * Self.inset - 44), fitting.width + 28)
      return CGRect(x: container.midX - width / 2, y: container.maxY - Self.inset - Self.thickness, width: width, height: Self.thickness)
    }
    let height = min(max(0, container.height - 2 * Self.inset - 44), fitting.height + 28)
    let x = edge == .leading ? container.minX + Self.inset : container.maxX - Self.inset - Self.thickness
    return CGRect(x: x, y: container.midY - height / 2, width: Self.thickness, height: height)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    glass.frame = bounds
    stack.frame = minimised ? glass.contentView.bounds : glass.contentView.bounds.insetBy(dx: edge == .bottom ? 14 : 0, dy: edge == .bottom ? 0 : 14)
  }

  @objc private func dragged(_ recognizer: UIPanGestureRecognizer) {
    guard let host = superview else { return }
    switch recognizer.state {
    case .began: dragStart = center
    case .changed:
      let t = recognizer.translation(in: host)
      center = CGPoint(x: dragStart.x + t.x, y: dragStart.y + t.y)
    case .ended, .cancelled:
      let p = center, b = host.bounds
      let distances: [(Edge, CGFloat)] = [(.bottom, b.maxY - p.y), (.leading, p.x - b.minX), (.trailing, b.maxX - p.x)]
      edge = distances.min { $0.1 < $1.1 }!.0
      Self.defaults.set(edge.rawValue, forKey: "nibloft.ink.palette.edge")
      rebuild()
      UIView.animate(withDuration: 0.25) { self.onLayoutChange?() }
    default: break
    }
  }

  // MARK: Content

  private func rebuild() {
    stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    stack.axis = edge == .bottom ? .horizontal : .vertical
    if minimised {
      let button = UIButton(type: .custom)
      let swatch = currentSwatchColor()
      button.configuration = .plain()
      button.configuration?.image = UIImage(systemName: symbol(state.mode))
      button.tintColor = swatch
      button.accessibilityLabel = label("expand")
      button.addAction(UIAction { [weak self] _ in self?.setMinimised(false) }, for: .touchUpInside)
      constrain(button, Self.dot)
      stack.addArrangedSubview(button)
      onLayoutChange?()
      return
    }
    for mode in [InkToolState.Mode.pen, .highlighter, .eraser] {
      let selected = state.mode == mode || (mode == .eraser && state.mode == .pixelEraser)
      let button = iconButton(symbol(mode), label: label(mode == .pen ? "pen" : mode == .highlighter ? "highlighter" : "eraser"), selected: selected)
      button.addAction(UIAction { [weak self] _ in self?.update { $0.mode = mode } }, for: .touchUpInside)
      stack.addArrangedSubview(button)
    }
    stack.addArrangedSubview(separator())
    switch state.mode {
    case .pen, .highlighter:
      let pen = state.mode == .pen
      let swatches = pen ? InkCatalog.pens(config.isFile) : InkCatalog.highlighters(config.isFile)
      let current = pen ? state.pen.color : state.highlighter.color
      for swatch in swatches {
        let button = swatchButton(swatch, selected: swatch.color == current)
        button.addAction(UIAction { [weak self] _ in
          self?.update { state in
            if pen { state.pen.color = swatch.color; state.pen.annotation = swatch.annotation }
            else { state.highlighter.color = swatch.color; state.highlighter.annotation = swatch.annotation }
          }
        }, for: .touchUpInside)
        stack.addArrangedSubview(button)
      }
      stack.addArrangedSubview(widthButton(widths: pen ? InkCatalog.penWidths(config.isFile) : InkCatalog.highlighterWidths,
                                           current: pen ? state.pen.width : state.highlighter.width) { [weak self] width in
        self?.update { if pen { $0.pen.width = width } else { $0.highlighter.width = width } }
      })
    case .eraser, .pixelEraser:
      for partial in [false, true] {
        let button = iconButton(partial ? "eraser.line.dashed" : "scribble.variable", label: label(partial ? "eraserPrecise" : "eraserStroke"),
                                selected: state.partialEraser == partial)
        button.addAction(UIAction { [weak self] _ in self?.update { $0.partialEraser = partial } }, for: .touchUpInside)
        stack.addArrangedSubview(button)
      }
      if state.partialEraser {
        stack.addArrangedSubview(widthButton(widths: InkCatalog.eraserWidths, current: state.eraserWidth) { [weak self] width in
          self?.update { $0.eraserWidth = width }
        })
      }
    }
    stack.addArrangedSubview(separator())
    configure(undoButton, symbol: "arrow.uturn.backward", label: label("undo"))
    undoButton.isEnabled = canUndo
    configure(redoButton, symbol: "arrow.uturn.forward", label: label("redo"))
    redoButton.isEnabled = canRedo
    stack.addArrangedSubview(undoButton)
    stack.addArrangedSubview(redoButton)
    stack.addArrangedSubview(moreButton())
    setNeedsLayout()
    onLayoutChange?()
  }

  private func setMinimised(_ value: Bool) {
    minimised = value
    Self.defaults.set(value, forKey: "nibloft.ink.palette.minimised")
    rebuild()
    UIView.animate(withDuration: 0.25) { self.onLayoutChange?() }
  }

  private func symbol(_ mode: InkToolState.Mode) -> String {
    switch mode {
    case .pen: "pencil.tip"
    case .highlighter: "highlighter"
    case .eraser, .pixelEraser: "eraser"
    }
  }

  private func currentSwatchColor() -> UIColor {
    switch state.mode {
    case .pen: return swatchColor(state.pen.color)
    case .highlighter: return swatchColor(state.highlighter.color, highlighter: true)
    default: return .label
    }
  }

  private func swatchColor(_ value: String, highlighter: Bool = false) -> UIColor {
    if config.isFile, let hex = FileInkStroke.palette[value] { return PencilInk.color(hex) }
    let color = PencilInk.color(value, dark: dark)
    return highlighter ? color.withAlphaComponent(1) : color
  }

  private func constrain(_ view: UIView, _ size: CGFloat) {
    view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([view.widthAnchor.constraint(equalToConstant: size), view.heightAnchor.constraint(equalToConstant: size)])
  }

  private func configure(_ button: UIButton, symbol: String, label: String, selected: Bool = false) {
    var configuration = selected ? UIButton.Configuration.tinted() : UIButton.Configuration.plain()
    configuration.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .medium))
    configuration.cornerStyle = .capsule
    button.configuration = configuration
    button.accessibilityLabel = label
    button.accessibilityTraits = selected ? [.button, .selected] : .button
    button.largeContentTitle = label
    button.showsLargeContentViewer = true
    if button.constraints.isEmpty { constrain(button, 44) }
  }

  private func iconButton(_ symbol: String, label: String, selected: Bool) -> UIButton {
    let button = UIButton(type: .system)
    configure(button, symbol: symbol, label: label, selected: selected)
    return button
  }

  private func swatchButton(_ swatch: InkCatalog.Swatch, selected: Bool) -> UIButton {
    let button = UIButton(type: .custom)
    let color = swatchColor(swatch.color, highlighter: state.mode == .highlighter)
    let ring = selected ? UIColor.label : UIColor.separator
    let image = UIGraphicsImageRenderer(size: CGSize(width: 30, height: 30)).image { context in
      let outer = CGRect(x: 1, y: 1, width: 28, height: 28)
      ring.setStroke()
      let border = UIBezierPath(ovalIn: outer.insetBy(dx: selected ? 1 : 0.5, dy: selected ? 1 : 0.5))
      border.lineWidth = selected ? 2 : 1
      border.stroke()
      color.setFill()
      UIBezierPath(ovalIn: outer.insetBy(dx: selected ? 5 : 3, dy: selected ? 5 : 3)).fill()
    }
    button.setImage(image.withRenderingMode(.alwaysOriginal), for: .normal)
    button.accessibilityLabel = label(swatch.label)
    button.accessibilityTraits = selected ? [.button, .selected] : .button
    constrain(button, 44)
    return button
  }

  private func widthButton(widths: [Double], current: Double, choose: @escaping (Double) -> Void) -> UIButton {
    let button = UIButton(type: .system)
    let index = widths.firstIndex(of: current) ?? 0
    configure(button, symbol: "lineweight", label: label("thickness"))
    button.menu = UIMenu(title: label("thickness"), options: .singleSelection, children: widths.enumerated().map { offset, width in
      UIAction(title: label("width").replacingOccurrences(of: "{n}", with: String(offset + 1)),
               image: Self.lineImage(min(10, 1 + Double(offset) * 3)), state: offset == index ? .on : .off) { _ in choose(width) }
    })
    button.showsMenuAsPrimaryAction = true
    return button
  }

  private static func lineImage(_ width: Double) -> UIImage {
    UIGraphicsImageRenderer(size: CGSize(width: 28, height: 14)).image { _ in
      let path = UIBezierPath()
      path.move(to: CGPoint(x: 3, y: 7))
      path.addLine(to: CGPoint(x: 25, y: 7))
      path.lineWidth = width
      path.lineCapStyle = .round
      UIColor.black.setStroke()
      path.stroke()
    }.withRenderingMode(.alwaysTemplate)
  }

  private func moreButton() -> UIButton {
    let button = UIButton(type: .system)
    configure(button, symbol: "ellipsis", label: label("more"))
    var children = [UIMenuElement]()
    if state.mode == .pen {
      children.append(UIMenu(title: "", options: [.displayInline, .singleSelection], children: InkCatalog.inks.map { ink in
        UIAction(title: label("ink" + ink.capitalized), state: state.pen.ink == ink ? .on : .off) { [weak self] _ in
          self?.update { $0.pen.ink = ink }
        }
      }))
    }
    let finger = state.fingerDrawing ?? !UIPencilInteraction.prefersPencilOnlyDrawing
    children.append(UIAction(title: label("fingerDrawing"), image: UIImage(systemName: "hand.draw"), state: finger ? .on : .off) { [weak self] _ in
      self?.update { $0.fingerDrawing = !finger }
    })
    children.append(UIAction(title: label("minimise"), image: UIImage(systemName: "arrow.down.right.and.arrow.up.left")) { [weak self] _ in
      self?.setMinimised(true)
    })
    button.menu = UIMenu(children: children)
    button.showsMenuAsPrimaryAction = true
    return button
  }

  private func separator() -> UIView {
    let line = UIView()
    line.backgroundColor = .separator
    line.translatesAutoresizingMaskIntoConstraints = false
    let horizontal = edge == .bottom
    NSLayoutConstraint.activate([
      line.widthAnchor.constraint(equalToConstant: horizontal ? 1 : 28),
      line.heightAnchor.constraint(equalToConstant: horizontal ? 28 : 1),
    ])
    return line
  }
}
