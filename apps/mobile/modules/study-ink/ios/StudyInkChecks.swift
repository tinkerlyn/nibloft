import PDFKit
import PencilKit

@MainActor enum StudyInkChecks {
  private struct Fixtures: Decodable {
    struct Vector: Decodable { let name: String; let hex: String; let stroke: InkStroke }
    struct Invalid: Decodable { let name: String; let hex: String }
    struct Simplify: Decodable { let inputs: [InkPoint]; let tolerance: Double; let expected: [InkPoint] }
    struct PDFVector: Decodable { let rotation: Int; let point: [Double]; let shown: [Double] }
    struct Position: Decodable { let x: Double; let y: Double }
    struct Limits: Decodable { let minX: Double; let minY: Double; let maxX: Double; let maxY: Double }
    struct Visual: Decodable { let stroke: InkStroke; let bounds: Limits; let rings: [[Position]] }
    let golden: [Vector]
    let invalid: [Invalid]
    let anchors: [FileInkAnchor]
    let packedPayloads: [InkItem.Payload]
    let simplify: Simplify
    let pdf: [PDFVector]
    let visual: Visual
  }

  static func run() async throws -> String {
    guard let url = StudyInkResources.url("InkChecks", extension: "json") else { throw InkFailure("Missing ink check fixtures") }
    let fixture = try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: url))
    let codecs = try checkCodecs(fixture)
    let pdf = try checkPDF(fixture)
    let conversion = try checkConversion(fixture)
    let erase = try checkErase(fixture.visual.stroke)
    let canvas = InkCanvas(frame: .zero)
    try require(canvas.delegate != nil && (canvas.delegate as AnyObject?) !== canvas, "Separate PencilKit input delegate")
    let coverage = try checkCoverage(fixture.visual)
    let fidelity = try await checkFidelity()
    let band = try checkBand()
    let report: [String: Any] = ["codecs": codecs, "pdf": pdf, "conversion": conversion, "erasure": erase, "coverage": coverage,
                                "fidelity": fidelity, "band": band, "drawingDelegateSeparate": true]
    let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
    return String(decoding: data, as: UTF8.self)
  }

  private static func checkCodecs(_ fixture: Fixtures) throws -> [String: Int] {
    for vector in fixture.golden {
      let expected = try bytes(hex: vector.hex)
      try require(InkCodec.encode(vector.stroke) == expected, "encode \(vector.name)")
      try require(InkCodec.decode(expected) == vector.stroke, "decode \(vector.name)")
    }
    for vector in fixture.invalid {
      let data = try bytes(hex: vector.hex)
      try require((try? InkCodec.decode(data)) == nil, "reject \(vector.name)")
    }
    for anchor in fixture.anchors {
      try anchor.validate()
      let data = try JSONEncoder().encode(anchor)
      try require(JSONDecoder().decode(FileInkAnchor.self, from: data) == anchor, "File anchor JSON round-trip")
    }
    for payload in fixture.packedPayloads {
      try payload.validate()
      let stroke = try InkCodec.decodeBase64(payload.data)
      try require(InkCodec.encode(stroke).base64EncodedString() == payload.data, "F00 packed bytes")
    }
    if var anchor = fixture.anchors.first {
      let bytes = PKDrawing(strokes: [nativeLine([CGPoint(x: 18, y: 29), CGPoint(x: 48, y: 38)])]).dataRepresentation()
      anchor.native = .init(format: "pencilkit", data: bytes.base64EncodedString())
      try anchor.validate()
      let data = try JSONEncoder().encode(anchor)
      try require(JSONDecoder().decode(FileInkAnchor.self, from: data) == anchor, "Optional PencilKit annotation bytes")
    }
    let simplify = fixture.simplify
    try require(PencilInk.simplify(simplify.inputs, tolerance: simplify.tolerance) == simplify.expected, "RDP parity")
    let nearTie = -(0.5.nextDown) / 10
    var edge = fixture.golden[0].stroke
    edge.points[0].x = nearTie
    try require(InkCodec.decode(InkCodec.encode(edge)).points[0].x == 0, "nearly halfway tick")
    edge.points[0].x = -0.25
    try require(InkCodec.decode(InkCodec.encode(edge)).points[0].x == -0.3, "negative halfway tick")
    return ["golden": fixture.golden.count, "invalid": fixture.invalid.count, "fileAnchors": fixture.anchors.count,
            "packedPayloads": fixture.packedPayloads.count, "simplifiedPoints": simplify.expected.count]
  }

  private static func checkPDF(_ fixture: Fixtures) throws -> [String: Any] {
    guard let url = StudyInkResources.url("Sample", extension: "pdf"), let document = PDFDocument(url: url) else {
      throw InkFailure("Missing sample PDF")
    }
    let viewer = PDFView(frame: CGRect(x: 0, y: 0, width: 761, height: 523))
    viewer.displayMode = .singlePage
    viewer.displayBox = .cropBox
    viewer.document = document
    viewer.minScaleFactor = 0.1
    viewer.maxScaleFactor = 8
    viewer.layoutIfNeeded()
    var maxCoordinateError = 0.0
    var maxReprojectionError = 0.0
    let zoomLevels = [0.55, 1.0, 2.4]
    for (index, vector) in fixture.pdf.enumerated() {
      guard let page = document.page(at: index), page.rotation == vector.rotation else { throw InkFailure("Wrong sample PDF rotation") }
      let crop = page.bounds(for: .cropBox)
      if index == 2 {
        try require(crop != page.bounds(for: .mediaBox) && crop.origin.x != 0 && crop.origin.y != 0, "Nonzero unequal crop box")
      }
      if index == 3 { try require(crop.width == 391 && crop.height == 617, "Odd scan dimensions") }
      viewer.go(to: page)
      for zoom in zoomLevels {
        viewer.scaleFactor = zoom
        viewer.layoutIfNeeded()
        let shown = viewer.convert(crop, from: page).standardized
        let expected = CGPoint(x: shown.minX + shown.width * vector.shown[0], y: shown.minY + shown.height * vector.shown[1])
        guard let space = PDFInkSpace(page: page, viewer: viewer, canvas: viewer) else { throw InkFailure("Degenerate PDF space") }
        let point = expected.applying(space.canvasToNormalized)
        maxCoordinateError = max(maxCoordinateError, abs(point.x - vector.point[0]), abs(point.y - vector.point[1]))
        let known = CGPoint(x: vector.point[0], y: vector.point[1]).applying(space.normalizedToCanvas)
        maxReprojectionError = max(maxReprojectionError, hypot(expected.x - known.x, expected.y - known.y))
        let stroke = nativeLine([expected, CGPoint(x: expected.x + 3, y: expected.y + 2)])
        let diameter = InkNib.renderedDiameter(stroke.path[0], ink: stroke.ink.inkType)
        let portable = try PencilInk.captureFile(stroke, space: space, tool: InkToolState(width: 20))
        try require(!portable.isEmpty && abs(portable[0].points[0][0] - vector.point[0]) < 0.00001,
                    "PDF stroke at rotation \(page.rotation), zoom \(zoom)")
        let rebuilt = PencilInk.rebuildFile(portable[0], space: space).path[0].location
        try require(hypot(rebuilt.x - expected.x, rebuilt.y - expected.y) < 0.05, "PDF stroke reprojection")
        try require(abs(portable[0].width * space.pageWidth - diameter) < 0.001, "PDF unrotated painted width")
        let coverage = FileInkOutline.path(portable[0], space: space)
        try require(coverage.contains(expected) && !coverage.contains(CGPoint(x: expected.x - diameter / 2 - 0.1, y: expected.y)),
                    "File web width at rotated viewport")
      }
    }
    try require(maxCoordinateError <= 0.00001 && maxReprojectionError <= 0.01, "PDF normalization matches web rotation, error \(maxCoordinateError)")
    return ["rotations": fixture.pdf.map(\.rotation), "zoomLevels": zoomLevels,
            "maxNormalizedError": maxCoordinateError, "maxReprojectionPoints": maxReprojectionError]
  }

  private static func checkConversion(_ fixture: Fixtures) throws -> [String: Any] {
    let known = fixture.visual.stroke
    let matrix = CGAffineTransform(a: 0, b: 1.3, c: -1.3, d: 0, tx: -111, ty: 70)
    let projection = PencilInk.rebuildPacked(known, scale: 0.8, transform: matrix)
    try require(projection.transform == matrix && projection.randomSeed == 0, "Affine and seed projection")
    let imported = try PencilInk.capturePacked(projection, scale: 0.8)[0]
    var maxPosition = 0.0, maxWidth = 0.0, maxTime = 0, maxChannel = 0
    for (a, b) in zip(known.points, imported.points) {
      maxPosition = max(maxPosition, abs(a.x - b.x), abs(a.y - b.y))
      maxWidth = max(maxWidth, abs(a.w - b.w))
      maxTime = max(maxTime, abs(a.dt - b.dt))
      let aChannels = [a.force!, a.altitude!, a.azimuth!].map(Int.init)
      let bChannels = [b.force!, b.altitude!, b.azimuth!].map(Int.init)
      maxChannel = max(maxChannel, zip(aChannels, bChannels).map { abs($0 - $1) }.max() ?? 0)
    }
    try require(known.points.count == imported.points.count && known.t0 == imported.t0
                && maxPosition <= 0.01 && maxWidth <= 0.01 && maxTime <= 1 && maxChannel <= 1,
                "PencilKit round trip: x/y \(maxPosition), diameter \(maxWidth), milliseconds \(maxTime), channel \(maxChannel)")
    let scaled = nativeLine([CGPoint(x: -23.25, y: 25.25), CGPoint(x: 30, y: 36.3), CGPoint(x: 55, y: 55)])
    let captured = try PencilInk.capturePacked(scaled, scale: 1)[0]
    let quantized = try InkCodec.decode(InkCodec.encode(captured))
    try require(quantized.points[0].x == -23.3 && quantized.points[0].y == 25.3, "PencilKit capture quantization")
    let rebuilt = PencilInk.rebuildPacked(quantized, scale: 1, transform: .identity)
    let back = try PencilInk.capturePacked(rebuilt, scale: 1)[0]
    try require(InkCodec.encode(back) == InkCodec.encode(quantized), "Same packed bytes after rebuilding captured ink")
    let brush = InkToolState(mode: .highlighter, color: "#facc1566", annotationColor: "yellow", width: 18)
    let highlight = try PencilInk.capturePacked(scaled, scale: 1, tool: brush)[0]
    try require(highlight.ink == "highlighter" && highlight.blend == .multiply && highlight.color == "#facc1566", "Highlighter mapping")
    return ["maxPositionInkUnits": maxPosition, "maxWidthInkUnits": maxWidth, "maxElapsedMs": maxTime, "maxChannelTicks": maxChannel]
  }

  private static func checkErase(_ known: InkStroke) throws -> [String: Any] {
    let space = InkSpace.surface(scale: 1, origin: .zero)
    let source = InkItem(id: "original", payload: .init(data: try InkCodec.encode(known).base64EncodedString()))
    let original = try space.project(source)[0]
    let whole = try space.erase([source], projection: [[original]], result: [], partial: false)
    try require(whole.count == 1 && whole[0].replace == source.id && whole[0].items.isEmpty, "Whole-stroke removal")
    let unchanged = try space.erase([source], projection: [[original]], result: [original], partial: true)
    try require(unchanged.isEmpty, "Erasing a miss leaves canonical bytes unchanged")
    let mask = UIBezierPath(rect: CGRect(x: 0, y: -50, width: 99, height: 200))
    mask.append(UIBezierPath(rect: CGRect(x: 160, y: -50, width: 100, height: 200)))
    var partial = original
    partial.mask = mask
    let splits = try space.erase([source], projection: [[original]], result: [partial], partial: true)
    try require(splits.count == 1 && splits[0].replace == source.id && splits[0].items.count == 2, "Two portable bitmap-erased fragments, got \(splits.first?.items.count ?? 0)")
    let decoded = try splits[0].items.map { try InkCodec.decodeBase64($0.payload!.data) }
    try require(Set(splits[0].items.map(\.id)).count == 2 && !splits[0].items.contains { $0.id == source.id }, "Fresh fragment IDs")
    try require(decoded.allSatisfy { $0.points.first?.dt == 0 } && decoded[1].t0 > decoded[0].t0, "Preserved fragment sample time")
    let skewed = InkItem(id: "skewed", payload: .init(data: source.payload!.data, transform: [1, 0, 0.2, 1, 0, 0]))
    let skewedStroke = try space.project(skewed)[0]
    let deferred = try space.erase([skewed], projection: [[skewedStroke]], result: [], partial: true)
    try require(deferred.isEmpty, "A nonuniform item is left intact by pixel erase")
    return ["wholeDeleted": whole.count, "partialFragments": decoded.count, "nonUniformLeftIntact": true]
  }

  private static func checkCoverage(_ visual: Fixtures.Visual) throws -> [String: Double] {
    let stroke = PencilInk.rebuildPacked(visual.stroke, scale: 1, transform: .identity)
    let drawing = PKDrawing(strokes: [stroke])
    let captured = try PencilInk.capturePacked(stroke, scale: 1)[0]
    let canonical = try InkCodec.decode(InkCodec.encode(captured))
    let rebuilt = PencilInk.rebuildPacked(canonical, scale: 1, transform: .identity)
    let original = visual.bounds
    let crop = CGRect(x: 0, y: 0, width: 256, height: 124)
    let image = drawing.image(from: crop, scale: 2)
    guard let cgImage = image.cgImage, let context = CGContext(data: nil, width: cgImage.width, height: cgImage.height,
           bitsPerComponent: 8, bytesPerRow: cgImage.width * 4, space: CGColorSpaceCreateDeviceRGB(),
           bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), let pixels = context.data else {
      throw InkFailure("Could not sample PencilKit raster")
    }
    context.draw(cgImage, in: CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
    let samples = pixels.assumingMemoryBound(to: UInt8.self)
    let replay = PKDrawing(strokes: [rebuilt]).image(from: crop, scale: 2)
    guard let replayImage = replay.cgImage,
          let replayContext = CGContext(data: nil, width: cgImage.width, height: cgImage.height,
           bitsPerComponent: 8, bytesPerRow: cgImage.width * 4, space: CGColorSpaceCreateDeviceRGB(),
           bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), let replayPixels = replayContext.data else {
      throw InkFailure("Could not sample rebuilt PencilKit raster")
    }
    replayContext.draw(replayImage, in: CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
    let replaySamples = replayPixels.assumingMemoryBound(to: UInt8.self)
    let web = CGMutablePath()
    for ring in visual.rings {
      web.addLines(between: ring.map { CGPoint(x: $0.x, y: $0.y) })
      web.closeSubpath()
    }
    let portable = SurfaceOutline.path(visual.stroke)
    var portableIntersection = 0, portableUnion = 0
    var replayIntersection = 0, replayUnion = 0
    var intersection = 0, union = 0
    var nativeBounds = CGRect.null
    for y in 0..<cgImage.height {
      for x in 0..<cgImage.width {
        let here = CGPoint(x: (Double(x) + 0.5) / 2, y: (Double(y) + 0.5) / 2)
        let alphaIndex = (y * cgImage.width + x) * 4 + 3
        let painted = samples[alphaIndex] >= 128
        let replayPainted = replaySamples[alphaIndex] >= 128
        if painted && replayPainted { replayIntersection += 1 }
        if painted || replayPainted { replayUnion += 1 }
        let webPainted = web.contains(here, using: .winding)
        let portablePainted = portable.contains(here, using: .winding)
        if portablePainted && webPainted { portableIntersection += 1 }
        if portablePainted || webPainted { portableUnion += 1 }
        if painted && webPainted { intersection += 1 }
        if painted || webPainted { union += 1 }
        if painted { nativeBounds = nativeBounds.union(CGRect(x: Double(x) / 2, y: Double(y) / 2, width: 0.5, height: 0.5)) }
      }
    }
    let disagreement = max(abs(nativeBounds.minX - original.minX), abs(nativeBounds.minY - original.minY),
                           abs(nativeBounds.maxX - original.maxX), abs(nativeBounds.maxY - original.maxY))
    let iou = Double(intersection) / Double(max(1, union))
    let replayIoU = Double(replayIntersection) / Double(max(1, replayUnion))
    try require(replayIoU >= 0.98, "Native stroke raster after portable round-trip: IoU \(replayIoU)")
    let portableBounds = portable.boundingBoxOfPath
    let portableDifference = max(abs(portableBounds.minX - original.minX), abs(portableBounds.minY - original.minY),
                                 abs(portableBounds.maxX - original.maxX), abs(portableBounds.maxY - original.maxY))
    let portableIoU = Double(portableIntersection) / Double(max(1, portableUnion))
    try require(portableIoU >= 0.97 && portableDifference <= 0.03,
                "Portable/web coverage: IoU \(portableIoU), bounds difference \(portableDifference)")
    return ["pencilKitIntersectionOverUnion": iou, "pencilKitMaxBoundsDifferenceInkUnits": disagreement,
            "pencilKitRoundTripIntersectionOverUnion": replayIoU, "portableIntersectionOverUnion": portableIoU, "portableMaxBoundsDifferenceInkUnits": portableDifference]
  }

  /// iPad versus web thickness. PencilKit paints the stroke (measured on screen); the web fills the canonical outline
  /// built from the captured widths (`SurfaceOutline`, the same swept disks). For each ink and a grid of
  /// stored point sizes, forces and altitudes, both are rasterized at the same scale and their thickness compared.
  private static func checkFidelity() async throws -> [String: Any] {
    let inks: [(String, PKInk.InkType)] = [("pen", .pen), ("monoline", .monoline), ("fountain", .fountainPen), ("marker", .marker), ("pencil", .pencil)]
    var rows = [[String: Any]]()
    var worst = 0.0
    for (name, ink) in inks {
      for size in [2.0, 4.0, 8.0, 16.0] {
        for force in [0.25, 1.0, 3.0] {
          for altitude in [Double.pi / 2, Double.pi / 5] {
            let native = straight(ink: ink, size: size, force: force, altitude: altitude)
            let live = InkFidelity.thickness(try await InkFidelity.liveImage([native]), from: 80, to: 160)
            let captured = try PencilInk.capturePacked(native, scale: 1)
            let outline = CGMutablePath()
            for stroke in captured { outline.addPath(SurfaceOutline.path(stroke)) }
            let committed = InkFidelity.thickness(InkFidelity.pathImage(outline), from: 80, to: 160)
            let ratio = committed / max(0.01, live)
            // Compare what is visibly painted. A fountain nib is wider along its azimuth than across it, which no
            // round outline keeps: it is measured and reported, not offered in the palette, and not asserted.
            if live >= 0.6 && ink != .fountainPen { worst = max(worst, abs(ratio - 1)) }
            rows.append(["ink": name, "size": size, "force": force, "altitude": (altitude * 1000).rounded() / 1000,
                         "live": (live * 1000).rounded() / 1000, "committed": (committed * 1000).rounded() / 1000,
                         "ratio": (ratio * 1000).rounded() / 1000])
          }
        }
      }
    }
    // The palette's widths: the nib PencilKit is given must paint the width the web stores, at full force. A live
    // monoline stores its points at the tool width + 2 (measured on iPadOS 26), the pen and highlighter at about the
    // tool width. The monoline's widths are asserted wherever its tool can reach them.
    var tools = [[String: Any]]()
    var worstMonoline = 0.0
    for (name, highlighter) in [("pen", false), ("monoline", false), ("highlighter", true)] {
      for width in [1.0, 1.5, 2.5, 5.0, 8.0, 10.0, 24.0] {
        var tool = InkToolState()
        tool.mode = highlighter ? .highlighter : .pen
        tool.ink = highlighter ? "pen" : name
        tool.color = "#000000"
        tool.width = width
        guard let nib = tool.pencilTool as? PKInkingTool else { continue }
        let size = tool.inkType == .monoline ? nib.width + 2 : nib.width
        let native = straight(ink: tool.inkType, size: size, force: 1, altitude: .pi / 2)
        let live = InkFidelity.thickness(try await InkFidelity.liveImage([native]), from: 80, to: 160)
        if tool.inkType == .monoline, tool.inkType.validWidthRange.contains(InkNib.toolWidth(rendered: width, ink: .monoline)) {
          worstMonoline = max(worstMonoline, abs(live / width - 1))
        }
        tools.append(["ink": name, "width": width, "nib": (Double(nib.width) * 1000).rounded() / 1000, "live": (live * 1000).rounded() / 1000])
      }
    }
    try require(worstMonoline <= 0.15, "Monoline tool widths paint the stored width: worst error \(worstMonoline)")
    return ["liveVersusCommitted": rows, "worstRatioError": (worst * 1000).rounded() / 1000, "toolWidths": tools,
            "worstMonolineToolError": (worstMonoline * 1000).rounded() / 1000]
  }

  /// A File highlighter's live band (`InkLiveBands`, from the touches) and the stroke it is saved as (the PencilKit stroke
  /// through the same touches, captured): the same centre line, a sharp corner and a crossing of the page's edge
  /// included, clipped to the page alike, so handing the band over to the committed ink changes no shape.
  private static func checkBand() throws -> [String: Any] {
    // A page on screen from y 40 to 1120.
    guard let space = PDFInkSpace(box: CGRect(x: 0, y: 0, width: 1, height: 1), project: { CGPoint(x: $0.x * 834, y: 40 + (1 - $0.y) * 1080) })
    else { throw InkFailure("Degenerate band page") }
    var touches = [CGPoint]()
    for i in 0..<40 { touches.append(CGPoint(x: 120 + Double(i) * 12, y: 300 + Double(i) * 0.4)) }
    // A sharp corner, then down past the page's bottom edge and back onto the page.
    for i in 1..<80 { touches.append(CGPoint(x: 588 - Double(i) * 3, y: 315.6 + Double(i) * 12)) }
    for i in 1..<30 { touches.append(CGPoint(x: 351 - Double(i) * 6, y: 1263.6 - Double(i) * 10)) }
    var tool = InkToolState(mode: .highlighter, color: "yellow", width: 16)
    tool.fileColors = true
    let samples = touches.enumerated().map { index, location in
      PKStrokePoint(location: location, timeOffset: Double(index) / 120, size: CGSize(width: 16, height: 16), opacity: 1,
                    force: 0.5, azimuth: 0, altitude: .pi / 2)
    }
    let stroke = PKStroke(ink: PKInk(.pen, color: .clear), path: PKStrokePath(controlPoints: samples, creationDate: Date()))
    let saved = try PencilInk.captureFile(stroke, space: space, tool: tool)
    let live = polylines(InkLiveBands.shape(of: touches, width: 16, space: space))
    let committed = polylines(InkLiveBands.shape(of: saved, space: space))
    try require(saved.count == 2 && live.count == 2 && committed.count == 2, "Band clipped at the page edge as the saved stroke")
    func distance(_ point: CGPoint, _ line: [CGPoint]) -> Double {
      zip(line, line.dropFirst()).map { a, b in
        let dx = b.x - a.x, dy = b.y - a.y, length = dx * dx + dy * dy
        let t = length > 0 ? max(0, min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0
        return hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy))
      }.min() ?? hypot(point.x - line[0].x, point.y - line[0].y)
    }
    var worst = 0.0
    for (a, b) in zip(live, committed) {
      for point in a { worst = max(worst, distance(point, b)) }
      for point in b { worst = max(worst, distance(point, a)) }
    }
    let page = CGRect(x: 0, y: 40, width: 834, height: 1080).insetBy(dx: -0.01, dy: -0.01)
    try require((live + committed).flatMap { $0 }.allSatisfy { page.contains($0) }, "Band and saved stroke within the page")
    try require(worst <= 0.5, "Band and saved stroke share a centre line, apart by \(worst) pt")
    return ["runs": committed.count, "maxCentreLineDistance": worst]
  }

  /// The subpaths of a path of lines, as points.
  private static func polylines(_ path: CGPath) -> [[CGPoint]] {
    var lines = [[CGPoint]]()
    path.applyWithBlock { element in
      let point = element.pointee.points[0]
      switch element.pointee.type {
      case .moveToPoint: lines.append([point])
      case .addLineToPoint: lines[lines.count - 1].append(point)
      default: break
      }
    }
    return lines
  }

  private static func straight(ink: PKInk.InkType, size: Double, force: Double, altitude: Double) -> PKStroke {
    let points = (0..<41).map { index in
      PKStrokePoint(location: CGPoint(x: 20 + Double(index) * 5, y: 60), timeOffset: Double(index) / 120,
                    size: CGSize(width: size, height: size), opacity: 1, force: force, azimuth: 0, altitude: altitude)
    }
    return PKStroke(ink: PKInk(ink, color: .black), path: PKStrokePath(controlPoints: points, creationDate: Date()))
  }

  private static func nativeLine(_ locations: [CGPoint]) -> PKStroke {
    let points = locations.enumerated().map { index, location in
      PKStrokePoint(location: location, timeOffset: Double(index) * 0.012, size: CGSize(width: 14, height: 14),
                    opacity: 1, force: 0.18 + Double(index) * 0.25, azimuth: 0.37 + Double(index) * 0.8, altitude: 0.7)
    }
    let path = PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: 1_700_000_000.123))
    return PKStroke(ink: PKInk(.pen, color: .black), path: path, randomSeed: 0)
  }

  private static func bytes(hex: String) throws -> Data {
    let digits = Array(hex)
    return try Data(stride(from: 0, to: digits.count, by: 2).map { index in
      guard let byte = UInt8(String(digits[index...index + 1]), radix: 16) else { throw InkFailure("Bad golden vector") }
      return byte
    })
  }

  private static func require(_ condition: @autoclosure () throws -> Bool, _ subject: String) throws {
    guard try condition() else { throw InkFailure("Ink check failed: \(subject)") }
  }
}
