import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

// Compiled for Mac Catalyst by attachment-picker.test.ts, so UIKit and PhotosUI are the real ones.
@main
struct AttachmentPickerTests {
  static func main() {
    var calls: [[String: Any]?] = []
    let picker = AttachmentPhotoPicker(paths: [NSTemporaryDirectory() + "attachment-picker-check"], limit: 10) { calls.append($0) }
    let controller = AttachmentPhotoPicker.controller(selectionLimit: 1, delegate: picker)
    precondition(controller.presentationController?.delegate === picker, "the sheet reports its dismissal to the picker")
    picker.presentationControllerDidDismiss(controller.presentationController!)
    precondition(calls.count == 1 && calls[0] == nil, "a sheet dismissed with a tap outside settles once with nothing picked")
    picker.picker(controller, didFinishPicking: [])
    precondition(calls.count == 1, "a later didFinishPicking does not settle again")

    var files: [[String: Any]?] = []
    let filePicker = AttachmentFilePicker(paths: [NSTemporaryDirectory() + "attachment-picker-check"], limit: 10) { files.append($0) }
    let fileController = AttachmentFilePicker.controller(multiple: true, delegate: filePicker)
    precondition(fileController.presentationController?.delegate === filePicker, "the Files sheet reports its dismissal to the picker")
    precondition(fileController.allowsMultipleSelection, "several files can be picked when several are allowed")
    filePicker.presentationControllerDidDismiss(fileController.presentationController!)
    filePicker.documentPickerWasCancelled(fileController)
    filePicker.documentPicker(fileController, didPickDocumentsAt: [])
    precondition(files.count == 1 && files[0] == nil, "a dismissed Files sheet settles once with nothing picked")

    checkCamera()
    checkDrops()
    print("ok")
  }
  static func stage() -> String {
    let path = NSTemporaryDirectory() + "attachment-stage-" + UUID().uuidString
    FileManager.default.createFile(atPath: path, contents: nil)
    return path
  }

  static func checkCamera() {
    let path = stage()
    defer { try? FileManager.default.removeItem(atPath: path) }
    var calls: [[String: Any]?] = []
    let camera = AttachmentCamera(path: path, limit: 1_000_000) { calls.append($0) }
    let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { $0.fill(CGRect(x: 0, y: 0, width: 8, height: 8)) }
    let file = (camera.keep(image)?["files"] as? [[String: Any]])?.first
    precondition(file?["contentType"] as? String == "image/jpeg", "a photo is kept as JPEG")
    precondition(FileManager.default.contents(atPath: path)?.count == file?["size"] as? Int, "the photo is in its stage")
    let pixels = 8 * Int(image.scale)
    precondition(file?["width"] as? Int == pixels && file?["height"] as? Int == pixels, "a photo says how large it is")
    precondition(AttachmentCamera.filename(Date(timeIntervalSince1970: 0)).hasPrefix("IMG_19"), "a photo is named after its time")
    checkPictureSizes(image)
    camera.imagePickerControllerDidCancel(UIImagePickerController())
    camera.imagePickerControllerDidCancel(UIImagePickerController())
    precondition(calls.count == 1 && calls[0] == nil, "a camera that is closed settles once")
  }

  static func checkPictureSizes(_ image: UIImage) {
    let wide = image.cgImage!.cropping(to: CGRect(x: 0, y: 0, width: 8, height: 4))!
    for (orientation, size) in [(1, [8, 4]), (6, [4, 8])] {
      let path = stage()
      defer { try? FileManager.default.removeItem(atPath: path) }
      let target = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
      CGImageDestinationAddImage(target, wide, [kCGImagePropertyOrientation: orientation] as CFDictionary)
      CGImageDestinationFinalize(target)
      let found = AttachmentCopy.pictureSize(URL(fileURLWithPath: path))
      precondition(found.map { [$0.0, $0.1] } == size, "a picture that lies on its side is measured as it is shown")
    }
    let text = stage()
    defer { try? FileManager.default.removeItem(atPath: text) }
    precondition(AttachmentCopy.pictureSize(URL(fileURLWithPath: text)) == nil, "what is no picture has no size")
  }

  static func checkDrops() {
    func provider(_ name: String?, _ types: [UTType]) -> NSItemProvider {
      let provider = NSItemProvider()
      provider.suggestedName = name
      for type in types {
        provider.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { done in
          let source = URL(fileURLWithPath: NSTemporaryDirectory() + UUID().uuidString)
          try? Data("dropped".utf8).write(to: source)
          done(source, false, nil)
          return nil
        }
      }
      return provider
    }
    precondition(DroppedFiles.type(of: provider(nil, [.heic, .jpeg])) == .jpeg, "a picture comes as JPEG if there is one")
    precondition(DroppedFiles.type(of: provider(nil, [.utf8PlainText])) == nil, "dragged text is not a file")
    precondition(DroppedFiles.type(of: provider(nil, [.url])) == nil, "a dragged link is not a file")
    precondition(DroppedFiles.type(of: provider("Folder", [.folder])) == nil, "a folder is not a file")
    precondition(DroppedFiles.type(of: provider("Notes", [.utf8PlainText])) == .utf8PlainText, "a text file is one")

    var received: ([[String: String]], Int)?
    DroppedFiles.receive([provider("Report", [.pdf]), provider(nil, [.url]), provider("b.txt", [.plainText])]) { received = ($0, $1) }
    let end = Date(timeIntervalSinceNow: 20)
    while received == nil, Date() < end { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
    precondition(received?.0.map { $0["filename"] } == ["Report.pdf", "b.txt"] && received?.1 == 1, "the files keep their order and names")

    let paths = [stage(), stage()]
    defer { for path in paths { try? FileManager.default.removeItem(atPath: path) } }
    let outside = stage()
    defer { try? FileManager.default.removeItem(atPath: outside) }
    for path in [outside, DroppedFiles.folder.path + "/../" + URL(fileURLWithPath: outside).lastPathComponent] {
      let refused = DroppedFiles.adopt([["path": path, "filename": "x", "contentType": "text/plain"]], to: paths, limit: 100)
      precondition(refused?["error"] as? String == "invalid_request", "only what was dropped is taken")
    }
    let adopted = DroppedFiles.adopt(received!.0, to: paths, limit: 100)?["files"] as? [[String: Any]]
    precondition(adopted?.map { $0["size"] as? Int } == [7, 7], "dropped files reach their stages")
    precondition(received!.0.allSatisfy { !FileManager.default.fileExists(atPath: $0["path"]!) }, "the copies made for the drop are gone")
    DroppedFiles.removeAll()
  }
}
