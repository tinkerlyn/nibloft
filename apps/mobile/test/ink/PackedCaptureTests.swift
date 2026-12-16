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
