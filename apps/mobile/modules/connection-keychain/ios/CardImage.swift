import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A one-shot, anonymous image. Never hand a remote URL or the original image bytes to React Native.
struct CardImage: Sendable {
  private let type: UTType
  private let data: Data

  enum Profile: String, Sendable {
    case link, document
    var byteLimit: Int { self == .link ? ConnectionHTTP.accountAssetLimit : 8 * 1024 * 1024 }
    var longestSide: Int { self == .link ? 720 : 2048 }
  }

  struct Display {
    let base64: String
    let mime: String
    // Original dimensions after the same EXIF transform applied to the display raster.
    let width: Int
    let height: Int
  }

  // Bound the larger bodies, including those waiting for the serial decoder.
  static let documentSlots = DispatchSemaphore(value: 2)
  static let decoding = DispatchQueue(label: "dev.nibloft.card-image", qos: .userInitiated, autoreleaseFrequency: .workItem)
  private static let types = ["image/jpeg": UTType.jpeg, "image/png": .png, "image/webp": .webP]

  static func request(_ address: String, host: String, wifiOnly: Bool, timeoutMs: Double) -> URLRequest? {
    guard (1 ... 8_000).contains(timeoutMs),
      var request = ConnectionHTTP.request(address, method: "GET", headers: ["Accept": "image/jpeg, image/png, image/webp"],
                                           body: nil, timeoutMs: timeoutMs),
      let url = request.url, url.scheme == "https", url.port == nil, url.host == host else { return nil }
    request.allowsCellularAccess = !wifiOnly
    request.allowsExpensiveNetworkAccess = !wifiOnly
    request.allowsConstrainedNetworkAccess = !wifiOnly
    return request
  }

  init?(_ response: [String: Any]) {
    guard response["status"] as? Int == 200,
      let headers = response["headers"] as? [String: String],
      let mime = headers["content-type"]?.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first?.lowercased().trimmingCharacters(in: .whitespaces),
      let type = Self.types[mime], let data = response["data"] as? Data else { return nil }
    self.type = type
    self.data = data
  }

  func display(_ profile: Profile) -> Display? {
    guard data.count <= profile.byteLimit,
      let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      CGImageSourceGetType(source) as String? == type.identifier, CGImageSourceGetCount(source) == 1,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
      (1 ... 8192).contains(width), (1 ... 8192).contains(height), width * height <= 16_000_000 else { return nil }

    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    let swapped = (5 ... 8).contains(orientation)
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: profile.longestSide] as CFDictionary
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
      max(image.width, image.height) <= profile.longestSide,
      CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }

    let hasAlpha = ![CGImageAlphaInfo.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
    let png = hasAlpha || (profile == .document && type == .png)
    let format = png ? UTType.png : .jpeg
    let output = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(output, format.identifier as CFString, 1, nil) else { return nil }
    let quality = [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary
    CGImageDestinationAddImage(destination, image, !png && profile == .document ? quality : nil)
    guard CGImageDestinationFinalize(destination), output.length <= profile.byteLimit else { return nil }
    return Display(base64: output.base64EncodedString(), mime: png ? "image/png" : "image/jpeg",
                   width: swapped ? height : width, height: swapped ? width : height)
  }
}
