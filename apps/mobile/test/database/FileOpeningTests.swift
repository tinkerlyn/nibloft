import Foundation

// Compiled by file-opening.test.ts, which has the files and what is expected of them.
@main
struct FileOpeningTests {
  static func main() throws {
    let folder = URL(fileURLWithPath: CommandLine.arguments[1])
    for name in try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() {
      let opening = try FileOpening.of(name: name, at: folder.appendingPathComponent(name))
      print("\(name)\t\(opening)\t\(opening.viewed(name))")
    }
  }
}
