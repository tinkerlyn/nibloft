import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Local fixture checks for CardImage.swift with ConnectionHTTP. Never starts a URLSession task.
@main
enum CardImageTests {
  static func main() {
    let host = "images.example"
    let url = "https://images.example/banner?w=1200"
    func request(_ address: String) -> URLRequest? {
      CardImage.request(address, host: host, wifiOnly: true, timeoutMs: 8000)
    }
    let get = request(url)!
    precondition(get.url?.absoluteString == url && get.httpMethod == "GET" && get.httpBody == nil)
    precondition(!get.httpShouldHandleCookies && !get.allowsCellularAccess && !get.allowsExpensiveNetworkAccess && !get.allowsConstrainedNetworkAccess)
    precondition(get.allHTTPHeaderFields == ["Accept": "image/jpeg, image/png, image/webp"])
    for address in ["http://images.example/a", "https://elsewhere.example/a", "https://user@images.example/a",
                    "https://images.example:9000/a", "https://images.example/a#fragment"] {
      precondition(request(address) == nil)
    }

    func fixture(_ width: Int, _ height: Int, _ type: UTType = .png, noise: Bool = false, orientation: Int = 1, alpha: Bool = false) -> Data {
      let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast).rawValue)!
      if noise {
        let pixels = context.data!.assumingMemoryBound(to: UInt32.self)
        // Deterministic noisy bands make real multi-MiB images without shipping binary fixtures.
        var seed: UInt32 = 1234
        // Tune coverage and precision for roughly 4.45 MiB JPEG and 5.10 MiB PNG on ImageIO.
        let count = width * height
        let noisyPixels = type == .jpeg ? count * 52 / 100 + width / 2 : count
        let fullPrecision = type == .png ? count / 50 : count
        for index in 0 ..< noisyPixels {
          seed = seed &* 1664525 &+ 1013904223
          pixels[index] = (seed >> 8) & (index < fullPrecision ? 0x00ffffff : 0x00fcfcfc)
        }
      } else {
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
      }
      let output = NSMutableData()
      let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil)!
      let properties = [kCGImagePropertyOrientation: orientation, kCGImageDestinationLossyCompressionQuality: 1.0] as CFDictionary
      CGImageDestinationAddImage(destination, context.makeImage()!, properties)
      precondition(CGImageDestinationFinalize(destination))
      return output as Data
    }
    func decode(_ data: Data, _ mime: String = "image/png", _ profile: CardImage.Profile = .document, status: Int = 200) -> CardImage.Display? {
      CardImage(["status": status, "headers": ["content-type": mime], "data": data])?.display(profile)
    }
    func raster(_ display: CardImage.Display) -> CGImage {
      let bytes = Data(base64Encoded: display.base64)!
      let source = CGImageSourceCreateWithData(bytes as CFData, nil)!
      precondition(CGImageSourceGetType(source) as String? == UTType(mimeType: display.mime)?.identifier)
      return CGImageSourceCreateImageAtIndex(source, 0, nil)!
    }

    precondition(ConnectionHTTP.accountAssetLimit == 2 * 1024 * 1024)
    precondition(CardImage.Profile.link.byteLimit == ConnectionHTTP.accountAssetLimit)
    precondition(CardImage.Profile.document.byteLimit == 8 * 1024 * 1024)
    let data = fixture(1200, 16)
    let banner = decode(data, "Image/PNG; charset=binary", .link)!
    precondition(banner.mime == "image/jpeg" && raster(banner).width == 720)
    precondition(decode(Data(base64Encoded: banner.base64)!, "image/jpeg", .link) != nil)
    for profile in [CardImage.Profile.link, .document] {
      precondition(decode(data, "image/jpeg", profile) == nil && decode(data, "image/svg+xml", profile) == nil)
      precondition(decode(data, ";image/png", profile) == nil)
      precondition(decode(Data("not an image".utf8), "image/png", profile) == nil)
      precondition(decode(fixture(8193, 16), "image/png", profile) == nil)
      var oversized = data
      oversized.count = profile.byteLimit + 1
      precondition(decode(oversized, "image/png", profile) == nil)
      for status in [206, 302, 401, 403, 404, 500] { precondition(decode(data, "image/png", profile, status: status) == nil) }
    }
    precondition(decode(fixture(4001, 4000)) == nil)
    let animation = NSMutableData()
    let destination = CGImageDestinationCreateWithData(animation, UTType.png.identifier as CFString, 2, nil)!
    for _ in 0 ..< 2 { CGImageDestinationAddImage(destination, raster(banner), nil) }
    precondition(CGImageDestinationFinalize(destination))
    precondition(CGImageSourceGetCount(CGImageSourceCreateWithData(animation, nil)!) == 2)
    precondition(decode(animation as Data) == nil)

    let photo = fixture(1800, 1200, .jpeg, noise: true)
    let diagram = fixture(1200, 1800, noise: true)
    for (bytes, mime, width, height) in [(photo, "image/jpeg", 1800, 1200), (diagram, "image/png", 1200, 1800)] {
      precondition(bytes.count > ConnectionHTTP.accountAssetLimit && decode(bytes, mime, .link) == nil)
      let display = decode(bytes, mime)!
      precondition(display.width == width && display.height == height && display.mime == mime)
      precondition(Data(base64Encoded: display.base64)!.count <= CardImage.Profile.document.byteLimit)
      let image = raster(display)
      precondition(image.width == width && image.height == height)
      print(mime, bytes.count, "bytes", image.width, image.height)
    }
    for orientation in [1, 3, 5, 6, 7, 8] {
      let display = decode(fixture(3600, 1200, .jpeg, orientation: orientation), "image/jpeg")!
      let swapped = orientation >= 5
      precondition(display.width == (swapped ? 1200 : 3600) && display.height == (swapped ? 3600 : 1200))
      let image = raster(display)
      precondition(max(image.width, image.height) == 2048 && (image.width < image.height) == swapped)
    }
    // Sample white ink and the clear background after downsampling and re-encoding.
    let art = decode(fixture(2400, 120, alpha: true))!
    precondition(art.mime == "image/png")
    let context = CGContext(data: nil, width: 2, height: 1, bitsPerComponent: 8, bytesPerRow: 8,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .none
    context.draw(raster(art), in: CGRect(x: 0, y: 0, width: 2, height: 1))
    let pixels = context.data!.assumingMemoryBound(to: UInt8.self)
    precondition(pixels[0] == 255 && pixels[3] == 255 && pixels[7] == 0)
    print("Card and document image checks passed")
  }
}
