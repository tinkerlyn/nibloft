import Foundation

/// How a file that somebody attached is opened. The system viewer goes by the ending of the name, and for some files it does
/// more than show them: it loads the web page a `.webloc` names and runs its scripts, without saying the address first. So it
/// gets only kinds that are known to be shown and no more. Whatever else can be read as text is shown as that, a link file with
/// the address in it; the rest is offered to be saved or shared.
enum FileOpening: Equatable {
  case viewer, text, share

  static let shown: Set<String> = [
    "png", "jpg", "jpeg", "heic", "heif", "webp", "gif", "tif", "tiff", "avif", "bmp",
    "pdf",
    "mov", "mp4", "m4v", "mp3", "m4a", "aac", "wav", "aif", "aiff", "caf", "flac",
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "rtf",
    "txt", "csv", "tsv",
  ]

  static func of(name: String, at file: URL) throws -> FileOpening {
    if shown.contains((name as NSString).pathExtension.lowercased()) { return .viewer }
    let handle = try FileHandle(forReadingFrom: file)
    defer { try? handle.close() }
    return isText(try handle.read(upToCount: 65_536) ?? Data()) ? .text : .share
  }

  /// The name under which the viewer gets it.
  func viewed(_ name: String) -> String { self == .text ? name + ".txt" : name }

  /// Whether this beginning of a file is UTF-8 without the characters that only other files have.
  static func isText(_ head: Data) -> Bool {
    if head.isEmpty || head.contains(where: { $0 < 32 && !(9...13).contains($0) && $0 != 27 }) { return false }
    // The last character may have been cut.
    return (0...min(3, head.count - 1)).contains { String(data: head.dropLast($0), encoding: .utf8) != nil }
  }
}
