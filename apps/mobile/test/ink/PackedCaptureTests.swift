// native.test.ts compiles the iPad bridge with macOS PencilKit. Only UIKit needs adapters.
import AppKit
import PencilKit

typealias UIView = NSView
typealias UIColor = NSColor
struct UITraitCollection {
  enum Style { case light }
  let userInterfaceStyle: Style
}
extension NSColor {
  func resolvedColor(with traits: UITraitCollection) -> NSColor { usingColorSpace(.sRGB) ?? self }
  func getRed(_ r: inout CGFloat, green g: inout CGFloat, blue b: inout CGFloat, alpha a: inout CGFloat) -> Bool {
    (r, g, b, a) = (redComponent, greenComponent, blueComponent, alphaComponent)
    return true
  }
}

func stroke(_ sizes: [Double], ink: PKInk.InkType = .pen) -> PKStroke {
  let points = sizes.enumerated().map { index, size in
    PKStrokePoint(location: CGPoint(x: 16 * index, y: 8), timeOffset: Double(index) * 0.01,
                  size: CGSize(width: size, height: size), opacity: 1, force: 0.5, azimuth: 0, altitude: .pi / 2)
  }
  let path = PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: 100))
  return PKStroke(ink: PKInk(ink, color: .black), path: path, randomSeed: 42)
}

func check(_ condition: Bool, _ message: String, line: Int = #line) throws {
  if !condition { throw InkFailure("line \(line): \(message)") }
}

func rejects(_ message: String, _ action: () throws -> Void) throws {
  do { try action() } catch is InkFailure { return }
  throw InkFailure("Accepted \(message)")
}

func run() throws {
  let pen = InkToolState(color: "blue", width: 2)
  let space = InkSpace.surface(scale: 1, origin: .zero)
  let normal = try space.capture(stroke([3, 1.75, 2.5]), tool: pen)
  // Byte-for-byte output from main, including a fine but representable middle width.
  try check(normal.first?.payload?.data == "TkkBFwADKKCNBioDAKABAACA/wDAAgBLCoD/AMACACQKgP8A", "ordinary capture changed")

  let tools = [pen, InkToolState(ink: "monoline", color: "red", width: 0.25),
               InkToolState(mode: .highlighter, color: "yellow", width: 12)]
  // The same native sizes at different camera scales. The last sample tapers to zero even at 1x.
  let cases: [(CGFloat, [Double])] = [(0.1, [20, 0.85, 0.05]), (1, [2, 0.1, 0.05]),
                                     (4, [0.5, 0.05, 0.05]), (8, [0.25, 0.05, 0.05])]
  for tool in tools {
    for (scale, widths) in cases {
      let surface = InkSpace.surface(scale: scale, origin: CGPoint(x: 8, y: 8))
      let items = try surface.capture(stroke([3, 1.75, 1.6], ink: tool.inkType), tool: tool)
      guard items.count == 1, let payload = items.first?.payload else { throw InkFailure("Expected one packed stroke") }
      let decoded = try InkCodec.decodeBase64(payload.data)
      try check(decoded.width == tool.width && decoded.points.map(\.w) == widths, "\(tool.ink) at \(scale)x: \(decoded)")
      try check(decoded.ink == (tool.mode == .highlighter ? "highlighter" : tool.ink) && decoded.color == tool.color
                && decoded.blend == (tool.mode == .highlighter ? .multiply : .normal), "tool changed")
      try check(decoded.points.map(\.x) == [-8 / scale, 8 / scale, 24 / scale] && decoded.points.map(\.dt) == [0, 10, 20]
                && decoded.seed == 42 && decoded.points.allSatisfy { $0.force == 128 && $0.altitude == 255 && $0.azimuth == 0 },
                "lost geometry, time or channels")
      try check(InkCodec.encode(decoded).base64EncodedString() == payload.data, "noncanonical capture")
    }
  }

  // With no tool, the middle sample supplies the nominal width too.
  for sizes in [[3.0, 1.6], [1.75], [1.5]] {
    let captured = try PencilInk.capturePacked(stroke(sizes), scale: 8)
    guard captured.count == 1, let first = captured.first else { throw InkFailure("Lost imported stroke") }
    let decoded = try InkCodec.decode(InkCodec.encode(first))
    try check(decoded.width == 0.05 && decoded.points.last?.w == 0.05, "thin inferred nominal width")
  }

  let thin = try space.capture(stroke([3, 1.6]), tool: pen)
  guard thin.count == 1, let item = thin.first else { throw InkFailure("Lost tapered pen stroke") }
  let reopened = try space.project(item)
  try check(reopened.count == 1 && reopened.first?.path.count == 2, "reopened stroke lost its taper")
  let commit = InkCommit(endedAtMs: 0, kind: .stroke, edits: [InkEdit(items: thin)])
  for snapshot in [normal, normal + thin] {
    let update = InkUpdate(id: "refresh", clear: true, edits: [InkEdit(items: snapshot)])
    let result = try InkViewState.applying(update, to: normal + thin, unconfirmed: [commit])
    try check(result.items == normal + thin, "refresh lost, duplicated or overwrote ink")
  }

  // The monoline, the picker's second tool, paints twice its tool width (InkNib.toolPainted). The picker's widths
  // reach PencilKit unchanged at 1x and paint as many content units at any zoom; stored points paint as before.
  let monoline = PKInk.InkType.monoline.validWidthRange
  for (toolWidth, painted) in [(0.5, 1.0), (1, 2), (2, 4), (4, 8)] {
    try check(InkNib.toolPainted(width: toolWidth, ink: .monoline) == painted, "monoline \(toolWidth) paints \(painted)")
    for scale in [0.5, 1, 2] {
      var state = InkToolState(ink: "monoline", width: painted)
      state.scale = scale
      let nib = (state.pencilTool as? PKInkingTool)?.width ?? -1
      let expected = min(monoline.upperBound, max(monoline.lowerBound, toolWidth * scale))
      try check(abs(nib - expected) < 1e-9, "monoline width \(painted) at \(scale)x asks for \(nib), not \(expected)")
    }
  }
  try check(InkNib.toolWidth(rendered: 1, ink: .monoline) == 0.5, "the thinnest monoline")
  try check(InkNib.renderedDiameter(size: 3, ink: .monoline) == 2 && InkNib.renderedDiameter(size: 6, ink: .monoline) == 8,
            "stored monoline points paint as before")
  // The pen, pencil and highlighter keep their mapping.
  try check(abs(InkNib.toolPainted(width: 2.68, ink: .pen) - 1.36) < 1e-9 && InkNib.toolWidth(rendered: 1.36, ink: .pen) == 2.68,
            "the pen's default width")
  try check(InkNib.toolPainted(width: 2.4, ink: .pencil) == InkNib.renderedDiameter(size: 2.4, ink: .pencil), "the pencil")

  // A check mark drawn on the web: three stored points and a sharp corner, which the web draws as straight lines.
  // PencilKit's spline would pass about six units inside the corner; the corner point is given three times, so the
  // rebuilt stroke runs through it. Capturing it again gives back the stored points.
  let mark = InkStroke(ink: "pen", color: "default", width: 2, blend: .normal, t0: 1_700_000_000_000, seed: 7,
                       points: [InkPoint(x: 0, y: 0, w: 2, dt: 0), InkPoint(x: 20, y: 30, w: 2, dt: 100),
                                InkPoint(x: 60, y: -20, w: 2, dt: 200)])
  let markStroke = PencilInk.rebuildPacked(mark, scale: 2, transform: .identity)
  try check(markStroke.path.count == 5, "the corner is given three times: \(markStroke.path.count)")
  let corner = markStroke.path.interpolatedLocation(at: 2)
  try check(hypot(corner.x - 40, corner.y - 60) < 1e-6, "the rebuilt stroke runs through the corner: \(corner)")
  let markBack = try PencilInk.capturePacked(markStroke, scale: 2)[0]
  try check(markBack.points.map(\.x) == mark.points.map(\.x) && markBack.points.map(\.y) == mark.points.map(\.y),
            "capturing the rebuilt stroke keeps the stored points: \(markBack.points)")
  // A bitmap erase's path ranges on the rebuilt check mark are read back in stored points; a cut between two points is
  // where the stroke is there, along the line the web draws.
  let markItem = InkItem(id: "mark", payload: .init(data: try InkCodec.encode(mark).base64EncodedString()))
  let shown = try InkSpace.surface(scale: 2, origin: .zero).project(markItem)[0]
  try check(shown.path.count == 5, "the projected check mark has its corner three times")
  var maskedMark = shown
  // Keep x < 10 and x > 90 (canvas points: the stroke is drawn at 2x).
  let keep = NSBezierPath(rect: CGRect(x: -50, y: -100, width: 60, height: 300))
  keep.append(NSBezierPath(rect: CGRect(x: 90, y: -100, width: 100, height: 300)))
  maskedMark.mask = keep
  let markRanges = Corners.storedRanges(maskedMark, copies: Corners.copies(mark.points.map { ($0.x, $0.y, $0.w) })) ?? []
  let markPieces = InkMask.packed(mark, ranges: markRanges)
  try check(markPieces.count == 2, "two pieces: \(markRanges)")
  if markPieces.count == 2 {
    let first = markPieces[0].points.last!, second = markPieces[1].points.first!
    try check(abs(first.x - 5) < 0.6 && abs(second.x - 45) < 0.6, "cut where the mask is: \(first.x), \(second.x) from \(markRanges)")
    try check(markPieces[1].points.last!.x == 60, "the second piece ends at the stroke's end")
  }
  // A bitmap erase through a tight reversal (five points, out to x = 10 and straight back). PencilKit's curve turns back
  // before it reaches the tip, so the curve's position along the line from point 1 to point 2 decreases while the path
  // parameter grows: reading each end of the surviving interval 1.8875...1.9692 that way gave 1.538...1.514, and building
  // that range trapped. Ranges are read through one map that never decreases, and the surviving part is kept.
  let reversal = InkStroke(ink: "pen", color: "default", width: 2, blend: .normal, t0: 1_700_000_000_000, seed: 3,
                           points: [(0.0, 0.0), (5, 0), (10, 0), (0, 2), (-20, 4)].enumerated().map { index, point in
                             InkPoint(x: point.0, y: point.1, w: 2, dt: index * 10)
                           })
  let reversalPoints = reversal.points.map { ($0.x, $0.y, $0.w) }
  let captured = PKStrokePath(controlPoints: reversal.points.map { point in
    PKStrokePoint(location: CGPoint(x: point.x, y: point.y), timeOffset: Double(point.dt) / 1000, size: CGSize(width: 2, height: 2),
                  opacity: 1, force: 0.5, azimuth: 0, altitude: .pi / 2)
  }, creationDate: Date(timeIntervalSince1970: 100))
  let rebuilt = PencilInk.rebuildPacked(reversal, scale: 1, transform: .identity).path
  let reversalCopies = Corners.copies(reversalPoints)
  try check(rebuilt.count == reversalCopies.reduce(0, +) && rebuilt.count > captured.count, "the rebuilt reversal has corners: \(reversalCopies)")
  for (path, name) in [(captured, "captured"), (rebuilt, "rebuilt")] {
    let surviving = Corners.storedRanges([1.8875...1.9692], path: path, copies: reversalCopies) ?? []
    try check(surviving.count == 1 && surviving[0].upperBound > surviving[0].lowerBound, "\(name): the surviving interval is kept: \(surviving)")
    // One map for every parameter: consecutive intervals across the whole path keep their order and meet.
    let steps = (0...(100 * (path.count - 1))).map { CGFloat($0) / 100 }
    let chain = zip(steps, steps.dropFirst()).compactMap { Corners.storedRanges([$0...$1], path: path, copies: reversalCopies)?.first }
    try check(chain.count == steps.count - 1 && zip(chain, chain.dropFirst()).allSatisfy { $0.upperBound == $1.lowerBound },
              "\(name): the map never decreases")
    try check(chain.first?.lowerBound == 0 && chain.last?.upperBound == 4, "\(name): the map spans the stored points")
    let whole = Corners.storedRanges([0...CGFloat(path.count - 1)], path: path, copies: reversalCopies) ?? []
    try check(whole == [0...4], "\(name): an unerased stroke keeps every point: \(whole)")
  }
  // Any sparse stroke, corners or not: the map never decreases and spans the stroke (a fixed pseudo-random set).
  var seed: UInt64 = 0x9E37_79B9_7F4A_7C15
  func coordinate() -> Double {
    seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
    return Double(Int(seed >> 33) % 81 - 40)
  }
  for _ in 0..<200 {
    let random = InkStroke(ink: "pen", color: "default", width: 2, blend: .normal, t0: 0,
                           points: (0..<5).map { InkPoint(x: coordinate(), y: coordinate(), w: 2, dt: $0 * 10) })
    let path = PencilInk.rebuildPacked(random, scale: 1, transform: .identity).path
    let randomCopies = Corners.copies(random.points.map { ($0.x, $0.y, $0.w) })
    let steps = (0...(50 * (path.count - 1))).map { CGFloat($0) / 50 }
    let chain = zip(steps, steps.dropFirst()).compactMap { Corners.storedRanges([$0...$1], path: path, copies: randomCopies)?.first }
    try check(chain.count == steps.count - 1 && zip(chain, chain.dropFirst()).allSatisfy { $0.upperBound == $1.lowerBound }
              && chain.first?.lowerBound == 0 && chain.last?.upperBound == 4, "\(random.points): the map never decreases")
  }
  // A stroke with one control point per stored point maps one for one.
  try check(Corners.storedRanges([1.8875...1.9692, 2.5...4], path: captured, copies: reversalCopies) == [1.8875...1.9692, 2.5...4],
            "a captured stroke's ranges are its stored ranges")
  let kept = InkMask.packed(reversal, ranges: Corners.storedRanges([1.8875...1.9692], path: captured, copies: reversalCopies) ?? [])
  try check(kept.count == 1 && kept[0].points.count == 2 && abs(kept[0].points[0].x - 9.4375) < 1e-9 && abs(kept[0].points[1].x - 9.846) < 1e-9,
            "the surviving piece lies between points 1 and 2: \(kept.map(\.points))")
  // Through PencilKit's own mask on the captured stroke: a window across the tip keeps one piece on each side of it.
  var tip = PKStroke(ink: PKInk(.pen, color: .black), path: captured, randomSeed: 3)
  tip.mask = NSBezierPath(rect: CGRect(x: 4, y: -10, width: 10, height: 30))
  let tipRanges = Corners.storedRanges(tip, copies: Corners.copies(reversalPoints)) ?? []
  try check(!tipRanges.isEmpty && tipRanges.allSatisfy { $0.lowerBound <= $0.upperBound && $0.lowerBound >= 0 && $0.upperBound <= 4 }
            && zip(tipRanges, tipRanges.dropFirst()).allSatisfy { $0.upperBound <= $1.lowerBound },
            "masked ranges are ordered: \(tip.maskedPathRanges) → \(tipRanges)")
  try check(!InkMask.packed(reversal, ranges: tipRanges).isEmpty, "the masked tip keeps ink")


  // Second review of PR #399, finding 3: PencilKit's ranges are checked before they are read, and a result that cannot be
  // read never shrinks or deletes a stroke.
  let line = PKStrokePath(controlPoints: (0...10).map { index in
    PKStrokePoint(location: CGPoint(x: 10 * index, y: 0), timeOffset: Double(index) / 100, size: CGSize(width: 2, height: 2),
                  opacity: 1, force: 0.5, azimuth: 0, altitude: .pi / 2)
  }, creationDate: Date(timeIntervalSince1970: 100))
  let ones = Array(repeating: 1, count: 11)
  let markCopies = Corners.copies(mark.points.map { ($0.x, $0.y, $0.w) })
  let infinite: CGFloat = .infinity
  // An infinite bound is the stroke's end on that side, with corners (the check mark's rebuilt path) and without.
  try check(Corners.storedRanges([2...infinite], path: line, copies: ones) == [2...10], "2...∞ runs to the end")
  try check(Corners.storedRanges([(-infinite)...3], path: line, copies: ones) == [0...3], "−∞...3 runs from the start")
  let toEnd = Corners.storedRanges([3...infinite], path: markStroke.path, copies: markCopies) ?? []
  try check(toEnd.count == 1 && toEnd[0].upperBound == 2 && abs(toEnd[0].lowerBound - 7.0 / 6) < 1e-6, "3...∞ on the rebuilt mark (the curve is a sixth of the way from the corner there): \(toEnd)")
  try check(Corners.storedRanges([1...infinite], path: markStroke.path, copies: markCopies)?.last?.upperBound == 2,
            "a rebuilt stroke's 1...∞ keeps its end: \(String(describing: Corners.storedRanges([1...infinite], path: markStroke.path, copies: markCopies)))")
  // Out of order and overlapping (copies of one stroke may overlap): sorted and merged, before and after the map.
  try check(Corners.storedRanges([7...9, 1...2, 1.5...3, 9...10], path: line, copies: ones) == [1...3, 7...10], "sorted and merged")
  try check(Corners.storedRanges([3.5...4, 0...0.5], path: markStroke.path, copies: markCopies).map { zip($0, $0.dropFirst()).allSatisfy { $0.upperBound < $1.lowerBound } } == true,
            "a rebuilt stroke's ranges come back sorted")
  // A bound that is not a number, or reversed ends: nothing is read.
  for invalid in [ClosedRange(uncheckedBounds: (lower: CGFloat.nan, upper: 3)), ClosedRange(uncheckedBounds: (lower: 1, upper: CGFloat.nan)),
                  ClosedRange(uncheckedBounds: (lower: 5, upper: 2))] {
    try check(Corners.storedRanges([0...1, invalid], path: line, copies: ones) == nil, "\(invalid) is not read")
    try check(Corners.storedRanges([0...1, invalid], path: markStroke.path, copies: markCopies) == nil, "\(invalid) is not read on a rebuilt path")
  }
  // A stroke PencilKit kept with no range (a dot it erased in part, iPadOS 26.5; macOS PencilKit gives none for a dot inside
  // the mask too) is kept whole; ranges of several copies are joined.
  let dotPath = PKStrokePath(controlPoints: [PKStrokePoint(location: CGPoint(x: 5, y: 5), timeOffset: 0, size: CGSize(width: 12, height: 12),
                                                           opacity: 1, force: 0.5, azimuth: 0, altitude: .pi / 2)], creationDate: Date(timeIntervalSince1970: 100))
  var dot = PKStroke(ink: PKInk(.pen, color: .black), path: dotPath, randomSeed: 1)
  dot.mask = NSBezierPath(rect: CGRect(x: 0, y: 0, width: 20, height: 20))
  try check(dot.maskedPathRanges.isEmpty, "macOS PencilKit gives a dot inside its mask no range: \(dot.maskedPathRanges)")
  try check(Corners.surviving([dot], copies: [1]) == nil, "a kept dot without a range is kept whole")
  var left = PKStroke(ink: PKInk(.pen, color: .black), path: line, randomSeed: 2)
  left.mask = NSBezierPath(rect: CGRect(x: -5, y: -5, width: 40, height: 10))
  var right = left
  right.mask = NSBezierPath(rect: CGRect(x: 25, y: -5, width: 100, height: 10))
  let joined = Corners.surviving([right, left], copies: ones) ?? []
  try check(joined.count == 1 && joined[0].lowerBound == 0 && joined[0].upperBound == 10, "overlapping copies join: \(joined)")
  try check(Corners.surviving([], copies: ones) == nil && Corners.surviving([dot], copies: [1]) == nil, "nothing to read")
  // Through `InkSpace.erase`: a File dot and a packed dot PencilKit kept masked with no range are kept, unchanged; one it
  // removed is erased.
  let fileDot = InkItem(id: "dot", anchor: FileInkAnchor(pages: [.init(page: 1)], strokes: [
    FileInkStroke(tool: .pen, color: "#2563eb", width: 0.01, points: [[0.5, 0.5, 0.5, 0]]),
  ]), color: "blue")
  let pdfSpace = InkSpace.pdf(page: 1, space: PDFInkSpace(box: CGRect(x: 0, y: 0, width: 612, height: 792)) { CGPoint(x: $0.x, y: 792 - $0.y) }!)
  let packedDot = InkItem(id: "packed", payload: .init(data: try InkCodec.encode(InkStroke(ink: "pen", color: "default", width: 4, blend: .normal, t0: 0, seed: 9,
                                                                                          points: [InkPoint(x: 5, y: 5, w: 4, dt: 0)])).base64EncodedString()))
  for (item, inSpace) in [(fileDot, pdfSpace), (packedDot, space)] {
    let projected = try inSpace.project(item)
    var masked = projected[0]
    masked.mask = NSBezierPath(rect: CGRect(x: -1000, y: -1000, width: 3000, height: 3000))
    try check(masked.maskedPathRanges.isEmpty, "\(item.id): masked with no range")
    let kept = try inSpace.erase([item], projection: [projected], result: [masked], partial: true)
    try check(kept.isEmpty, "\(item.id): a dot PencilKit kept without a range is not changed: \(kept)")
    let erased = try inSpace.erase([item], projection: [projected], result: [], partial: true)
    try check(erased.count == 1 && erased[0].replace == item.id && erased[0].items.isEmpty, "\(item.id): a removed dot is erased")
  }

  // Dense Pencil writing (a curl of radius 3, points 1 unit apart, 1.5 wide) is rebuilt one control point per point.
  let curl = (0..<19).map { index -> InkPoint in
    let angle = Double(index) / 3
    return InkPoint(x: 3 * cos(angle), y: 3 * sin(angle), w: 1.5, dt: index * 4)
  }
  let dense = InkStroke(ink: "pen", color: "default", width: 1.5, blend: .normal, t0: 0, points: curl)
  try check(PencilInk.rebuildPacked(dense, scale: 1, transform: .identity).path.count == curl.count, "dense writing keeps one control point per point")

  for scale in [0.0, -1, .nan, .infinity] {
    try rejects("scale \(scale)") { _ = try PencilInk.capturePacked(stroke([3]), scale: scale) }
  }
  for size in [0.0, -1, .nan, .infinity, 3000] {
    try rejects("size \(size)") { _ = try space.capture(stroke([3, size]), tool: pen) }
  }
  for width in [0.0, -1, 0.01, .nan, .infinity, 4001] {
    try rejects("tool width \(width)") { _ = try space.capture(stroke([3]), tool: InkToolState(width: width)) }
  }
}

do {
  try run()
  print("all checks passed")
} catch {
  print("FAIL", error)
  exit(1)
}
