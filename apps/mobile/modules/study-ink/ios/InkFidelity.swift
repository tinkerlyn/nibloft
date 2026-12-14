import PencilKit
import UIKit

/// Live versus committed ink thickness. PencilKit draws the live gesture; after the Pencil lifts the page shows the
/// canonical outline instead. Both are rasterized on screen at the same scale and compared across ink types.
@MainActor enum InkFidelity {
  struct Sample {
    let name: String
    let live: Double
    let committed: Double
    var ratio: Double { committed / max(live, 0.0001) }
  }

  /// Average painted thickness, in points, across the middle of a horizontal stroke in a white image.
  static func thickness(_ image: UIImage, from x0: CGFloat, to x1: CGFloat) -> Double {
    guard let cg = image.cgImage else { return 0 }
    let width = cg.width, height = cg.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
    context.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
    let scale = Double(width) / Double(image.size.width)
    let start = Int(Double(x0) * scale), end = Int(Double(x1) * scale)
    var total = 0.0
    for x in start..<end {
      for y in 0..<height {
        let index = (y * width + x) * 4
        // Ink is black on white: coverage is the darkness of the pixel.
        let luminance = (Double(pixels[index]) + Double(pixels[index + 1]) + Double(pixels[index + 2])) / (3 * 255)
        total += 1 - luminance
      }
    }
    return total / Double(end - start) / scale
  }

  static func straightStroke(ink: PKInk.InkType, sizes: (Int) -> CGSize, forces: (Int) -> CGFloat = { _ in 1 }, y: CGFloat = 60,
                             count: Int = 41) -> PKStroke {
    let points = (0..<count).map { index in
      PKStrokePoint(location: CGPoint(x: 20 + CGFloat(index) * 5, y: y), timeOffset: Double(index) / 120, size: sizes(index),
                    opacity: 1, force: forces(index), azimuth: 0, altitude: .pi / 2)
    }
    return PKStroke(ink: PKInk(ink, color: .black), path: PKStrokePath(controlPoints: points, creationDate: Date()))
  }

  /// PencilKit's own on-screen rendering of a drawing: a canvas in the key window, snapshotted after it draws.
  static func liveImage(_ strokes: [PKStroke], size: CGSize = CGSize(width: 240, height: 120)) async throws -> UIImage {
    guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else {
      throw InkFailure("No window for the live ink check")
    }
    let canvas = PKCanvasView(frame: CGRect(origin: CGPoint(x: 0, y: 0), size: size))
    canvas.overrideUserInterfaceStyle = .light
    canvas.backgroundColor = .white
    canvas.isOpaque = true
    canvas.isScrollEnabled = false
    canvas.drawing = PKDrawing(strokes: strokes)
    window.addSubview(canvas)
    defer { canvas.removeFromSuperview() }
    canvas.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(200))
    return UIGraphicsImageRenderer(bounds: canvas.bounds, format: format()).image { _ in
      _ = canvas.drawHierarchy(in: canvas.bounds, afterScreenUpdates: true)
    }
  }

  static func pathImage(_ path: CGPath, transform: CGAffineTransform = .identity, size: CGSize = CGSize(width: 240, height: 120)) -> UIImage {
    UIGraphicsImageRenderer(size: size, format: format()).image { context in
      UIColor.white.setFill()
      context.fill(CGRect(origin: .zero, size: size))
      context.cgContext.concatenate(transform)
      context.cgContext.addPath(path)
      context.cgContext.setFillColor(UIColor.black.cgColor)
      context.cgContext.fillPath(using: .winding)
    }
  }

  private static func format() -> UIGraphicsImageRendererFormat {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 4
    format.opaque = true
    format.preferredRange = .standard
    return format
  }
}
