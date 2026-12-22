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
  var fraction: Double?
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
  /// Marker, checkbox, quote bar and card views alive.
  var decorations: Int
  /// Whether the block named by the step has the displayed text the step expects, compared without the whole Document.
  var matchesBlockText: Bool
  /// Whether the block named by the step has its marker, checkbox or card drawn.
  var blockDecorated: Bool
  var contentHeight: Double
  var contentOffset: Double
  var height: Double
  var viewport: [Int]
  var blockRange: [Int]
}

private struct CheckError: LocalizedError {
  var message: String
  var errorDescription: String? { message }
}

extension DocumentInputView {
  func checkStep(_ json: String) throws -> String {
    let step = try JSONDecoder().decode(CheckCommand.self, from: Data(json.utf8))
    switch step.type {
    case "inspect", "controls": break
    case "focus": _ = input.becomeFirstResponder()
    case "blur": input.resignFirstResponder()
    case "accessibility":
      guard let body = input.accessibilityLabel, !body.isEmpty, body == labels["body"] else { throw CheckError(message: "The document has no accessible label") }
      // Checkboxes exist only in the viewport: bring the first to-do into view, with the ones after it.
      if let task = coordinates.entries.first(where: { $0.block.kind == .task }) {
        input.scrollRangeToVisible(task.range)
      }
      input.layoutIfNeeded()
      refreshDecorations()
      var checkboxValues = Set<String>()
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
        // Checkboxes exist only for to-dos in the viewport.
        if block.kind == .task, let box = checkbox(block.ref) {
          guard box.accessibilityValue == labels[block.checked == true ? "checked" : "unchecked"], box.accessibilityValue?.isEmpty == false,
                box.accessibilityLabel?.isEmpty == false else {
            throw CheckError(message: "To-do \(block.ref) has no accessible checkbox")
          }
          checkboxValues.insert(box.accessibilityValue ?? "")
        }
      }
      guard checkboxValues.count == 2 else {
        let tasks = coordinates.entries.filter { $0.block.kind == .task }.map { "\($0.block.ref)@\($0.range.location)\(checkbox($0.block.ref) == nil ? "" : "+")" }
        throw CheckError(message: "Expected a checked and an unchecked checkbox in view (tasks \(tasks), viewport \(viewportOffsets), offset \(input.contentOffset.y), bounds \(input.bounds.size), \(decorationCount) views)")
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
        // The block type menu's own action runs, as a tap on its item would.
        let types = barItems["blockType"]?.menu?.children.compactMap { $0 as? UIAction } ?? []
        guard let action = types.first(where: { $0.identifier == Self.blockTypeAction(step.name ?? "") }) else { throw CheckError(message: "No bar item \(step.name ?? "")") }
        UIControl().sendAction(action)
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
      if let index = coordinates.index(of: step.block ?? "") {
        input.scrollRangeToVisible(coordinates.entries[index].range)
        input.layoutIfNeeded()
      }
      guard let box = checkbox(step.block ?? "") else { throw CheckError(message: "No checkbox") }
      box.sendActions(for: .touchUpInside)
    case "undoGesture": input.undoManager?.undo()
    case "redoGesture": input.undoManager?.redo()
    case "reveal":
      // TextKit 2 places text it has not laid out by estimate, so scrolling to a range lands near it. Lay out only the
      // caret's paragraph and scroll it to a third of the height. The estimate can disagree with where the viewport then
      // lays the text out; if it does, search the scroll offset by the range the viewport laid out.
      if let layout = input.textLayoutManager, let content = layout.textContentManager,
         let start = content.location(content.documentRange.location, offsetBy: input.selectedRange.location),
         let range = NSTextRange(location: start, end: start) {
        let controller = layout.textViewportLayoutController
        func place(_ y: CGFloat) -> ComparisonResult {
          input.setContentOffset(CGPoint(x: 0, y: min(max(0, y), max(0, input.contentSize.height - input.bounds.height))), animated: false)
          input.layoutIfNeeded()
          controller.layoutViewport()
          guard let viewport = controller.viewportRange else { return .orderedSame }
          if start.compare(viewport.location) == .orderedAscending { return .orderedAscending }
          return start.compare(viewport.endLocation) == .orderedAscending ? .orderedSame : .orderedDescending
        }
        layout.ensureLayout(for: range)
        let estimate = layout.textLayoutFragment(for: start).map { input.textContainerInset.top + $0.layoutFragmentFrame.minY - input.bounds.height / 3 } ?? 0
        if place(estimate) != .orderedSame {
          var low: CGFloat = 0
          var high = input.contentSize.height
          for _ in 0..<40 {
            let middle = (low + high) / 2
            switch place(middle) {
            case .orderedSame: high = low
            case .orderedAscending: high = middle
            case .orderedDescending: low = middle
            }
            if high - low < 1 { break }
          }
        }
      }
      input.layoutIfNeeded()
      refreshDecorations()
    case "scrollTo":
      // TextKit 2 estimates the height of text it has not laid out, so the end is reached by scrolling to the last character.
      let fraction = step.fraction ?? 0
      if fraction >= 1 {
        input.scrollRangeToVisible(NSRange(location: coordinates.length, length: 0))
      } else {
        let range = max(0, input.contentSize.height - input.bounds.height)
        input.setContentOffset(CGPoint(x: 0, y: range * fraction), animated: false)
      }
      input.layoutIfNeeded()
      refreshDecorations()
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
    // The menu, the shortcut bar and the key commands cost a few milliseconds of main thread: only the "controls" step reads
    // them, so the inspections that poll while edits are in flight do not delay the frames being timed.
    let controls = step.type == "controls"
    let menu = controls ? editMenuItems(for: input.selectedRange).compactMap { ($0 as? UICommand)?.propertyList as? String } : []
    // Block types count only as actions: a UICommand there needs a responder the bar doesn't have, and never shows.
    let bar = controls ? barItems.keys.sorted() + Self.blockTypes.map(\.name).filter { name in
      barItems["blockType"]?.menu?.children.contains { ($0 as? UIAction)?.identifier == Self.blockTypeAction(name) } == true
    } : []
    let shortcuts = controls ? input.keyCommands?.compactMap { $0.propertyList as? String } ?? [] : []
    let state = CheckState(
      matchesExpectedText: step.block == nil ? step.expectedText.map { displayed.sameUTF16(as: $0) } ?? false : false,
      candidateVisible: step.candidate.map { displayed.contains($0) } ?? false,
      selection: coordinates.selection(input.selectedRange),
      marked: input.markedTextRange != nil, revision: projection.revision, textKit2: input.textLayoutManager != nil,
      editable: input.isEditable,
      // Read only after the input wrote it: reading what another app put there asks the person first.
      pasteboard: step.type == "copy" ? UIPasteboard.general.string : nil, linkPrompt: linkPrompt?.alert.textFields?.isEmpty == false,
      menu: menu, bar: bar, shortcuts: shortcuts,
      canUndo: input.undoManager?.canUndo == true, canRedo: input.undoManager?.canRedo == true,
      decorations: decorationCount,
      matchesBlockText: blockText(step) ?? false,
      blockDecorated: step.block.map { ref in ["marker", "card", "bar0"].contains { checkDecoration("\(ref)#\($0)") } } ?? false,
      contentHeight: Double(input.contentSize.height),
      contentOffset: Double(input.contentOffset.y),
      height: Double(input.bounds.height),
      viewport: viewportOffsets,
      blockRange: step.block.flatMap { coordinates.index(of: $0) }.map { [coordinates.entries[$0].range.location, NSMaxRange(coordinates.entries[$0].range)] } ?? []
    )
    return String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
  }

  private func blockText(_ step: CheckCommand) -> Bool? {
    guard let ref = step.block, let expected = step.expectedText, step.type == "inspect", let index = coordinates.index(of: ref),
          let storage else { return nil }
    return (storage.string as NSString).substring(with: coordinates.entries[index].range).sameUTF16(as: expected)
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
