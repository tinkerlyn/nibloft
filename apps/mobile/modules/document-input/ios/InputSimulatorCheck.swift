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
  var name: String?
  var block: String?
}

private struct CheckState: Encodable {
  var matchesExpectedText: Bool
  var candidateVisible: Bool
  var selection: InputSelection?
  var marked: Bool
  var revision: Int
  var textKit2: Bool
  var editable: Bool
  var pasteboard: String?
  var linkPrompt: Bool
  var menu: [String]
  var bar: [String]
  var shortcuts: [String]
  var canUndo: Bool
  var canRedo: Bool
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
      guard let body = input.accessibilityLabel, !body.isEmpty, body == labels["body"] else { throw CheckError(message: "The document has no accessible label") }
      for entry in coordinates.entries {
        let block = entry.block
        if block.kind.atom {
          let attachment = storage?.attribute(.attachment, at: entry.range.location, effectiveRange: nil) as? NSTextAttachment
          let expected = block.kind == .card ? (block.label ?? "") : labels["divider"]
          guard let label = attachment?.accessibilityLabel, !expected.isEmpty, label.contains(expected) else {
            throw CheckError(message: "\(block.kind) \(block.ref) has no accessible label")
          }
        }
        var offset = 0
        for run in block.runs {
          defer { offset += run.text.utf16.count }
          guard let atom = run.atom else { continue }
          let attachment = storage?.attribute(.attachment, at: entry.range.location + offset, effectiveRange: nil) as? NSTextAttachment
          guard attachment?.accessibilityLabel?.contains(atom.label) == true else { throw CheckError(message: "Atom \(atom.label) has no accessible label") }
        }
        if block.kind == .task {
          guard let box = checkbox(block.ref), box.accessibilityValue == labels[block.checked == true ? "checked" : "unchecked"], box.accessibilityValue?.isEmpty == false,
                box.accessibilityLabel?.isEmpty == false else {
            throw CheckError(message: "To-do \(block.ref) has no accessible checkbox")
          }
        }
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
    case "key":
      guard let command = input.keyCommands?.first(where: { $0.propertyList as? String == step.name }) else {
        throw CheckError(message: "No shortcut for \(step.name ?? "")")
      }
      input.dispatchKey(command)
    case "menu":
      let items = editMenuItems(for: input.selectedRange).compactMap { $0 as? UICommand }
      guard let command = items.first(where: { $0.propertyList as? String == step.name }) else { throw CheckError(message: "No menu item \(step.name ?? "")") }
      guard UIApplication.shared.sendAction(command.action, to: input, from: command, for: nil) else { throw CheckError(message: "Menu item \(step.name ?? "") did not run") }
    case "bar":
      if let item = barItems[step.name ?? ""], let action = item.action {
        guard UIApplication.shared.sendAction(action, to: item.target, from: item, for: nil) else { throw CheckError(message: "Bar item did not run") }
      } else {
        let types = barItems["blockType"]?.menu?.children.compactMap { $0 as? UICommand } ?? []
        guard let command = types.first(where: { $0.propertyList as? String == step.name }) else { throw CheckError(message: "No bar item \(step.name ?? "")") }
        guard UIApplication.shared.sendAction(command.action, to: input, from: command, for: nil) else { throw CheckError(message: "Block type did not run") }
      }
    case "linkPrompt": promptLink()
    case "linkSubmit": finishLinkPrompt(step.text)
    case "paste":
      UIPasteboard.general.string = step.text ?? ""
      input.paste(nil)
    case "copy": input.copy(nil)
    case "drop":
      guard let text = step.text, let selection = step.selection, let range = coordinates.range(selection),
            let from = input.position(from: input.beginningOfDocument, offset: range.location),
            let to = input.position(from: input.beginningOfDocument, offset: NSMaxRange(range)),
            let textRange = input.textRange(from: from, to: to) else { throw CheckError(message: "Invalid drop") }
      _ = textPasteConfigurationSupporting(input, performPasteOf: NSAttributedString(string: text), to: textRange)
    case "findReplace":
      guard let query = step.candidate, let text = step.text else { throw CheckError(message: "Missing find text") }
      let found = ((storage?.string ?? "") as NSString).range(of: query)
      guard found.location != NSNotFound,
            let from = input.position(from: input.beginningOfDocument, offset: found.location),
            let to = input.position(from: input.beginningOfDocument, offset: NSMaxRange(found)),
            let textRange = input.textRange(from: from, to: to), input.findInteraction != nil else { throw CheckError(message: "Find did not find \(query)") }
      input.replace(foundTextRange: textRange, document: nil, withText: text)
    case "openCard":
      guard let entry = coordinates.entries.first(where: { $0.block.ref == step.block }) else { throw CheckError(message: "No card") }
      input.scrollRangeToVisible(entry.range)
      input.layoutIfNeeded()
      guard let card = cardView(step.block ?? "", in: input) else { throw CheckError(message: "The card view was not drawn") }
      card.button.sendActions(for: .touchUpInside)
    case "checkbox":
      guard let box = checkbox(step.block ?? "") else { throw CheckError(message: "No checkbox") }
      box.sendActions(for: .touchUpInside)
    case "undoGesture": input.undoManager?.undo()
    case "redoGesture": input.undoManager?.redo()
    case "scroll":
      input.setContentOffset(CGPoint(x: 0, y: 40), animated: false)
      reportScroll()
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
      marked: input.markedTextRange != nil, revision: projection.revision, textKit2: input.textLayoutManager != nil,
      editable: input.isEditable,
      // Read only after the input wrote it: reading what another app put there asks the person first.
      pasteboard: step.type == "copy" ? UIPasteboard.general.string : nil, linkPrompt: linkPrompt?.alert.textFields?.isEmpty == false,
      menu: editMenuItems(for: input.selectedRange).compactMap { ($0 as? UICommand)?.propertyList as? String },
      bar: barItems.keys.sorted() + (barItems["blockType"]?.menu?.children.compactMap { ($0 as? UICommand)?.propertyList as? String } ?? []),
      shortcuts: input.keyCommands?.compactMap { $0.propertyList as? String } ?? [],
      canUndo: input.undoManager?.canUndo == true, canRedo: input.undoManager?.canRedo == true
    )
    return String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
  }

  private func cardView(_ ref: String, in view: UIView) -> CardView? {
    for child in view.subviews {
      if let card = child as? CardView, card.ref == ref { return card }
      if let found = cardView(ref, in: child) { return found }
    }
    return nil
  }
}
#endif
