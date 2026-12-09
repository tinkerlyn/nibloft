import CoreGraphics
import Foundation
import ImageIO

// Count blue ink away from the toolbar and outside the system chrome.
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
      let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                              bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
      let data = context.data else {
  fatalError("Could not read the PDF screenshot")
}
context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
let pixels = data.assumingMemoryBound(to: UInt8.self)
var blue = 0
for y in (image.height / 3)..<(image.height * 2 / 3) {
  for x in (image.width / 3)..<(image.width * 2 / 3) {
    let i = (y * image.width + x) * 4
    if Int(pixels[i + 2]) > Int(pixels[i]) + 55 && Int(pixels[i + 2]) > Int(pixels[i + 1]) + 45 {
      blue += 1
    }
  }
}
print("\(image.width) \(image.height) \(blue)")
