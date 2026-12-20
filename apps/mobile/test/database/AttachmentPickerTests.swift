import PhotosUI
import UIKit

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
    print("ok")
  }
}
