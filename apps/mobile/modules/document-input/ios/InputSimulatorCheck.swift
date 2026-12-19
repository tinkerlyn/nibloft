#if DEBUG || NIBLOFT_DOCUMENT_INPUT_PROTOTYPE
import UIKit

private struct CheckCommand: Decodable {
  var type: String
  var selection: InputSelection?
  var text: String?
  var direction: String?
  var count: Int?
  var expectedText: String?
  var candidate: String?
}

private struct CheckState: Encodable {
  var matchesExpectedText: Bool
  var candidateVisible: Bool
  var selection: InputSelection?
  var marked: Bool
  var revision: Int
  var textKit2: Bool
}

private struct CheckError: LocalizedError {
  var message: String
  var errorDescription: String? { message }
}

extension DocumentInputView {
  func checkStep(_ json: String) throws -> String {
    let step = try JSONDecoder().decode(CheckCommand.self, from: Data(json.utf8))
    switch step.type {
    case "inspect": break
    case "focus": _ = input.becomeFirstResponder()
    case "blur": input.resignFirstResponder()
    case "accessibility":
      guard input.accessibilityLabel == "Document body",
            let opaque = coordinates.entries.first(where: { $0.block.kind == .opaque }),
            let attachment = storage?.attribute(.attachment, at: opaque.range.location, effectiveRange: nil) as? NSTextAttachment,
            attachment.accessibilityLabel?.contains(opaque.block.label ?? "Unsupported block") == true else {
        throw CheckError(message: "Document or unsupported block has no accessible label")
      }
    case "mapping":
      for entry in coordinates.entries {
        for offset in 0...entry.range.length where entry.block.text.scalarBoundary(offset) {
          let point = InputPoint(block: entry.block.ref, offset: offset)
          let expected = entry.range.location + offset
          guard coordinates.point(expected) == point, coordinates.offset(point) == expected,
                let position = input.position(from: input.beginningOfDocument, offset: expected),
                input.offset(from: input.beginningOfDocument, to: position) == expected else {
            throw CheckError(message: "Caret did not round-trip at \(point)")
          }
        }
      }
      for (first, last) in zip(coordinates.entries, coordinates.entries.dropFirst()) {
        let span = NSRange(location: first.range.location, length: NSMaxRange(last.range) - first.range.location)
        guard let selection = coordinates.selection(span), coordinates.range(selection) == span else {
          throw CheckError(message: "Cross-block selection did not round-trip")
        }
        input.selectedRange = span
        guard coordinates.selection(input.selectedRange) == selection else { throw CheckError(message: "UIKit changed the selection") }
      }
    case "select":
      guard let selection = step.selection, let range = coordinates.range(selection) else { throw CheckError(message: "Invalid scripted selection") }
      input.selectedRange = range
    case "mark":
      guard let text = step.text else { throw CheckError(message: "Missing candidate") }
      input.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0))
    case "commit": input.unmarkText()
    case "replace":
      guard let text = step.text, let selection = step.selection, let range = coordinates.range(selection),
            let from = input.position(from: input.beginningOfDocument, offset: range.location),
            let to = input.position(from: input.beginningOfDocument, offset: NSMaxRange(range)),
            let textRange = input.textRange(from: from, to: to) else { throw CheckError(message: "Invalid replacement range") }
      input.replace(textRange, withText: text)
    case "type":
      guard let text = step.text else { throw CheckError(message: "Missing input") }
      // U+0008 stands for a backspace typed between the other keys.
      for character in text {
        if character == "\u{8}" { input.deleteBackward() } else { input.insertText(String(character)) }
      }
    case "backspace": input.deleteBackward()
    case "move":
      guard let start = input.selectedTextRange?.end,
            let moved = input.position(from: start, in: step.direction == "left" ? .left : .right, offset: step.count ?? 1),
            let caret = input.textRange(from: moved, to: moved) else { throw CheckError(message: "UIKit movement failed") }
      input.selectedTextRange = caret
    default: throw CheckError(message: "Unknown check command \(step.type)")
    }
    let displayed = storage?.string ?? ""
    let state = CheckState(
      matchesExpectedText: step.expectedText.map { displayed.sameUTF16(as: $0) } ?? false,
      candidateVisible: step.candidate.map { displayed.contains($0) } ?? false,
      selection: coordinates.selection(input.selectedRange),
      marked: input.markedTextRange != nil, revision: projection.revision, textKit2: input.textLayoutManager != nil
    )
    return String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
  }
}
#endif
