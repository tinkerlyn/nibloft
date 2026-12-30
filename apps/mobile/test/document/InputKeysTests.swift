import ObjectiveC
import UIKit

// The real text view and its queue, on macOS (Mac Catalyst), against a keyboard and a JavaScript side that stand in here.

func expect(_ condition: Bool, _ message: String) {
  if !condition { print("FAILED: \(message)"); exit(1) }
}

/// UIKit's keyboard: setting a text view's selection makes it finish the keys waiting with it, inside that call
/// (`-[UITextView setSelectedRange:]` → `updateForChangedSelection` → `-[UIKeyboardTaskQueue waitUntilTaskIsFinished:]`).
/// A key the delegate lets through is UIKit's own to insert.
enum Keyboard {
  /// The keys each coming move of the caret finishes, in order.
  static var waiting: [[String]] = []
  /// The range they come with, when that is not what is selected as they come.
  static var captured: NSRange?

  static func install() {
    let selector = #selector(setter: UITextView.selectedRange)
    let method = class_getInstanceMethod(UITextView.self, selector)!
    typealias Setter = @convention(c) (UITextView, Selector, NSRange) -> Void
    let original = unsafeBitCast(method_getImplementation(method), to: Setter.self)
    let moved: @convention(block) (UITextView, NSRange) -> Void = { view, range in
      original(view, selector, range)
      guard !waiting.isEmpty else { return }
      for key in waiting.removeFirst() { type(key, in: view, replacing: captured) }
    }
    method_setImplementation(method, imp_implementationWithBlock(moved))
  }

  /// The on-screen Delete, which asks to remove what is selected or the character before the caret.
  static let delete = "\u{8}"

  static func type(_ key: String, in view: UITextView, replacing range: NSRange? = nil) {
    if key == delete {
      let selected = view.selectedRange
      let before = NSRange(location: max(0, selected.location - 1), length: min(1, selected.location))
      return type("", in: view, replacing: selected.length > 0 ? selected : before)
    }
    let range = range ?? view.selectedRange
    if view.delegate?.textView?(view, shouldChangeTextInRanges: [NSValue(range: range)], replacementText: key) == true {
      view.textStorage.replaceCharacters(in: range, with: key)
    }
  }
}

/// JavaScript: applies text edits to its lines and answers each batch when told to.
final class Editor {
  let view = DocumentInputView()
  private(set) var lines: [String]
  private var refs: [String]
  /// The reasons of the refusals the view reports, which only some checks expect.
  private(set) var refusals: [String] = []
  var mayRefuse = false
  private var revision = 0
  private var unanswered: [[String: Any]] = []

  init(_ lines: [String]) {
    self.lines = lines
    refs = lines.indices.map(String.init)
    view.onInputEvent.handler = { [unowned self] payload in
      let event = Self.object(payload["json"] as! String)
      if event["type"] as? String == "edits" { unanswered.append(event) }
      if mayRefuse, event["type"] as? String == "refused" { refusals.append(event["reason"] as! String); return }
      expect(event["type"] as? String != "refused" && event["type"] as? String != "resync", "The view sent \(event)")
    }
    view.frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    view.layoutIfNeeded()
    let blocks = lines.enumerated().map { ["ref": "\($0.offset)", "kind": "paragraph", "runs": [["text": $0.element]]] as [String: Any] }
    view.install(Self.json(["revision": 0, "blocks": blocks]))
  }

  var text: String { lines.joined(separator: "\n") }
  var waits: Bool { !unanswered.isEmpty }
  /// The edits not answered yet, by type, each with the line and the offset it applies at.
  var asked: [String] {
    unanswered.flatMap { $0["edits"] as! [[String: Any]] }.map { member in
      let edit = member["edit"] as! [String: Any]
      let at = (edit["at"] ?? (edit["range"] as! [String: Any])["from"]) as! [String: Any]
      return "\(edit["type"]!) \(at["block"]!):\(at["offset"]!)"
    }
  }

  /// A tap: the caret at an offset of a line.
  func tap(_ line: Int, _ offset: Int) { view.input.selectedRange = NSRange(location: start(line) + offset, length: 0) }

  /// The selection from one line to another, as the person makes it.
  func select(_ from: (line: Int, offset: Int), to: (line: Int, offset: Int)) {
    let location = start(from.line) + from.offset
    view.input.selectedRange = NSRange(location: location, length: start(to.line) + to.offset - location)
  }

  func type(_ text: String) { for key in text { Keyboard.type(String(key), in: view.input) } }

  func answer() {
    let batch = unanswered.removeFirst()
    expect(batch["revision"] as? Int == revision, "A batch for revision \(batch["revision"] ?? "none") at \(revision)")
    let acks = (batch["edits"] as! [[String: Any]]).map { member -> [String: Any] in
      let edit = member["edit"] as! [String: Any]
      let range = edit["range"] as? [String: Any]
      let from = (edit["at"] ?? range?["from"]) as! [String: Any]
      let to = (edit["at"] ?? range?["to"]) as! [String: Any]
      let line = refs.firstIndex(of: from["block"] as! String)!
      let last = refs.firstIndex(of: to["block"] as! String)!
      let text = edit["text"] as? String ?? ""
      let patch = last == line ? splice(line, from["offset"] as! Int, to["offset"] as! Int, text)
        : join(line, from["offset"] as! Int, last, to["offset"] as! Int, text)
      let caret: [String: Any] = ["block": refs[line], "offset": from["offset"] as! Int + text.utf16.count]
      return ["sequence": member["sequence"]!, "status": "applied", "patch": patch, "selection": ["from": caret, "to": caret]]
    }
    view.deliver(Self.json(["type": "acks", "acks": acks]))
  }

  func answerAll() { while waits { answer() } }

  /// Someone else's edit.
  func remote(_ line: Int, _ from: Int, _ to: Int, _ text: String) {
    view.deliver(Self.json(["type": "remote", "patch": splice(line, from, to, text)]))
  }

  /// Everything typed is in the document, on display as it is there, with the caret after it.
  func check(_ expected: String, line: Int, caret: Int, _ message: String) {
    expect(lines[line] == expected, "\(message): the document has \"\(lines[line])\", not \"\(expected)\"")
    expect(view.input.text == text, "\(message): the view shows \"\(view.input.text ?? "")\", the document has \"\(text)\"")
    let shown = view.input.selectedRange
    expect(shown == NSRange(location: start(line) + caret, length: 0), "\(message): the caret is at \(shown)")
  }

  private func splice(_ line: Int, _ from: Int, _ to: Int, _ text: String) -> [String: Any] {
    patch([replace(line, from, to, text)])
  }

  /// A range over several lines: the text and what is left of the last line go into the first, and the others go.
  private func join(_ line: Int, _ from: Int, _ last: Int, _ to: Int, _ text: String) -> [String: Any] {
    let first = replace(line, from, lines[line].utf16.count, text + (lines[last] as NSString).substring(from: to))
    lines.removeSubrange(line + 1...last)
    refs.removeSubrange(line + 1...last)
    return patch([first, ["type": "replaceBlocks", "index": line + 1, "count": last - line, "blocks": [Any]()]])
  }

  private func replace(_ line: Int, _ from: Int, _ to: Int, _ text: String) -> [String: Any] {
    lines[line] = (lines[line] as NSString).replacingCharacters(in: NSRange(location: from, length: to - from), with: text)
    let runs: [[String: Any]] = text.isEmpty ? [] : [["text": text]]
    return ["type": "replaceRuns", "block": refs[line], "range": ["from": from, "to": to], "runs": runs]
  }

  private func patch(_ operations: [[String: Any]]) -> [String: Any] {
    revision += 1
    return ["base": revision - 1, "revision": revision, "operations": operations]
  }

  private func start(_ line: Int) -> Int { lines[..<line].reduce(0) { $0 + $1.utf16.count + 1 } }
  private static func json(_ value: [String: Any]) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }
  private static func object(_ json: String) -> [String: Any] { try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [String: Any] }
}

Keyboard.install()
let page = ["first line", "a  b", "last line"]

// Letters typed while an edit is unanswered, with nothing special: they follow the caret.
do {
  let editor = Editor(page)
  editor.tap(1, 2)
  editor.type("red tent")
  editor.view.textViewDidChangeSelection(editor.view.input)
  editor.answerAll()
  editor.check("a red tent b", line: 1, caret: 10, "Letters queued behind an unanswered edit, and a selection reported again")
}

// The first burst after a page opens: keys wait with the keyboard and come out as the view moves its caret.
for keys in [[["e"], ["d"]], [["e", "d"]], [[], ["e", "d"]], [["e"], [], ["d"]]] {
  let editor = Editor(page)
  editor.tap(1, 2)
  editor.type("r")
  Keyboard.waiting = keys
  editor.answerAll()
  expect(Keyboard.waiting.isEmpty, "The keyboard still holds \(Keyboard.waiting)")
  editor.type(" tent")
  editor.answerAll()
  editor.check("a red tent b", line: 1, caret: 10, "Keys \(keys) finished inside the view's own moves of the caret")
  // The display is in step with the document, so the next tap lands where it was made.
  editor.tap(2, 4)
  editor.type("!")
  editor.answerAll()
  editor.check("last! line", line: 2, caret: 5, "Typing in the next line")
}

// Someone else's edit moves the caret while nothing of the person's is on its way: the key still goes, to the caret.
do {
  let editor = Editor(page)
  editor.tap(1, 2)
  Keyboard.waiting = [["x"]]
  editor.remote(1, 0, 1, "abc")
  expect(editor.waits, "The key was not sent after the remote edit")
  editor.answerAll()
  editor.check("abc x b", line: 1, caret: 5, "A key finished as a remote edit moves the caret")
}

// The view draws its text again, for a new text size or colours.
do {
  let editor = Editor(page)
  editor.tap(1, 2)
  Keyboard.waiting = [["x"]]
  editor.view.setLabels("{}")
  expect(editor.waits, "The key was not sent after the text was drawn again")
  editor.answerAll()
  editor.check("a x b", line: 1, caret: 3, "A key finished as the text is drawn again")
}

// The word an input method commits comes before the key behind it.
do {
  let editor = Editor(page)
  editor.tap(1, 2)
  editor.view.input.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
  Keyboard.waiting = [["x"]]
  editor.view.input.unmarkText()
  editor.answerAll()
  editor.check("a にx b", line: 1, caret: 4, "A key finished as a composition ends")
}

// The on-screen keyboard's Delete asks to remove what stands before the caret: at the start of a line the end of the line
// above, which is no edit of one line. It is Backspace there, which joins the lines or lifts this one out.
do {
  let editor = Editor(page)
  editor.tap(1, 0)
  Keyboard.type("", in: editor.view.input, replacing: NSRange(location: 10, length: 1))
  expect(editor.asked == ["joinBackward 1:0"], "Delete at the start of a line asked for \(editor.asked)")
}

// In a line it removes the character before the caret.
do {
  let editor = Editor(page)
  editor.tap(1, 4)
  Keyboard.type("", in: editor.view.input, replacing: NSRange(location: 14, length: 1))
  expect(editor.asked == ["delete 1:3"], "Delete in a line asked for \(editor.asked)")
}

// Several lines are selected. A key that UIKit hands over while the view applies a delivery was pressed over what the
// person saw before it, and never deletes lines by a selection from another moment.
let lines = ["first line", "red tent", "blue lake", "green hill", "last line"]
func selected() -> Editor {
  let editor = Editor(lines)
  editor.select((1, 3), to: (3, 5))
  return editor
}

// Letters after the one that takes the lines' place: in the view's first move of the caret, in its second, and after.
for (first, keys) in [("x", [["y", "z"]]), ("x", [[], ["y", "z"]]), ("x", [["y"], ["z"]]), ("", [["x", "y"], ["z"]]), ("", [[], ["x", "y", "z"]])] {
  let editor = selected()
  if first.isEmpty { editor.view.input.deleteBackward() } else { editor.type(first) }
  Keyboard.waiting = keys
  editor.answerAll()
  expect(Keyboard.waiting.isEmpty, "The keyboard still holds \(Keyboard.waiting)")
  editor.type("!")
  editor.answerAll()
  expect(editor.lines.count == 3, "Keys \(keys) after \(first.isEmpty ? "Backspace" : first) over three lines left \(editor.lines)")
  editor.check("redxyz! hill", line: 1, caret: 7, "Keys \(keys) after \(first.isEmpty ? "Backspace" : first) over three lines")
}

// Delete on the on-screen keyboard takes the lines, and a second one the character before them, whenever it comes.
for keys in [[], [[Keyboard.delete]], [[], [Keyboard.delete]]] {
  let editor = selected()
  editor.type(Keyboard.delete)
  expect(editor.asked == ["delete 1:3"], "Delete over three lines asked for \(editor.asked)")
  if keys.isEmpty { editor.type(Keyboard.delete) }
  Keyboard.waiting = keys
  editor.answerAll()
  editor.check("re hill", line: 1, caret: 2, "Two deletes over three lines, the second \(keys)")
  expect(editor.lines == ["first line", "re hill", "last line"], "Two deletes over three lines left \(editor.lines)")
}

// A letter with the range UIKit took before the answer. It would reach into the line below.
do {
  let editor = selected()
  Keyboard.captured = editor.view.input.selectedRange
  editor.type("x")
  Keyboard.waiting = [["y"]]
  editor.answerAll()
  Keyboard.captured = nil
  editor.check("redxy hill", line: 1, caret: 5, "A key with the range the lines had")
  expect(editor.lines == ["first line", "redxy hill", "last line"], "A key with the range the lines had left \(editor.lines)")
}

// Someone else changes a selected line, and the key that waited comes as the view applies that: nothing is deleted.
for line in 1...3 {
  let editor = selected()
  editor.mayRefuse = true
  Keyboard.waiting = [["x", "y"]]
  editor.remote(line, 0, 0, "very ")
  editor.answerAll()
  var expected = lines
  expected[line] = "very " + lines[line]
  expect(editor.lines == expected, "A key during a change to selected line \(line) left \(editor.lines)")
  expect(editor.refusals == ["changed", "changed"], "It was refused as \(editor.refusals)")
  expect(editor.view.input.text == editor.text && editor.view.input.selectedRange.length > 0, "The lines stay selected")
}

// Beside the selection, the change is in nobody's way: the lines go, where they are now.
do {
  let editor = selected()
  Keyboard.waiting = [["x", "y"]]
  editor.remote(0, 0, 0, "very ")
  editor.answerAll()
  editor.check("redxy hill", line: 1, caret: 5, "Keys during a change above the selected lines")
}

// The text is drawn again: the lines are still what the person saw selected.
do {
  let editor = selected()
  Keyboard.waiting = [["x", "y"]]
  editor.view.setLabels("{}")
  editor.answerAll()
  editor.check("redxy hill", line: 1, caret: 5, "Keys as the text is drawn again")
}

// Composing over the lines deletes them first. The word goes there, then the key behind it, whenever the answer comes.
for answered in [false, true] {
  let editor = selected()
  editor.view.input.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
  if answered { editor.answer() }
  Keyboard.waiting = [["x"]]
  editor.view.input.unmarkText()
  editor.answerAll()
  editor.check("redにx hill", line: 1, caret: 5, "A key finished as a composition over the lines ends")
  expect(editor.lines == ["first line", "redにx hill", "last line"], "Composing over the lines left \(editor.lines)")
}

// A code block. Its lines are paragraphs of the text view's, of which the first and the last make room for the box.
do {
  let view = DocumentInputView()
  var sent: [String] = []
  view.onInputEvent.handler = { payload in
    let event = try! JSONSerialization.jsonObject(with: Data((payload["json"] as! String).utf8)) as! [String: Any]
    if event["type"] as? String == "edits" { sent += (event["edits"] as! [[String: Any]]).map { ($0["edit"] as! [String: Any])["type"] as! String } }
  }
  view.frame = CGRect(x: 0, y: 0, width: 800, height: 600)
  view.layoutIfNeeded()
  view.install(#"{"revision":0,"blocks":[{"ref":"p","kind":"paragraph","runs":[{"text":"above"}]},{"ref":"c","kind":"codeBlock","runs":[{"text":"one\u2028two\u2028three"}]},{"ref":"e","kind":"paragraph","runs":[{"text":"below"}]}]}"#)
  /// The space above and below each line of code: `+` where there is some for the box.
  func edges() -> String {
    let storage = view.input.textStorage
    let code = view.coordinates.entries[1].range
    var edges: [String] = []
    storage.mutableString.enumerateSubstrings(in: NSRange(location: code.location, length: code.length + 1), options: [.byParagraphs]) { _, _, line, _ in
      var styled = NSRange()
      let style = storage.attribute(.paragraphStyle, at: line.location, longestEffectiveRange: &styled, in: line) as! NSParagraphStyle
      expect(styled == line, "A line of code has more than one style")
      edges.append((style.paragraphSpacingBefore > 0 ? "+" : "-") + (style.paragraphSpacing > 0 ? "+" : "-"))
    }
    return edges.joined(separator: " ")
  }
  var revision = 0
  func change(_ from: Int, _ to: Int, _ text: String, _ shown: String, _ lines: String) {
    let runs = text.isEmpty ? "" : "{\"text\":\"\(text)\"}"
    let patch = "{\"base\":\(revision),\"revision\":\(revision + 1),\"operations\":[{\"type\":\"replaceRuns\",\"block\":\"c\",\"range\":{\"from\":\(from),\"to\":\(to)},\"runs\":[\(runs)]}]}"
    view.deliver("{\"type\":\"remote\",\"patch\":\(patch)}")
    revision += 1
    expect(view.input.text == "above\n\(shown)\nbelow", "The code is shown as \(view.input.text ?? "")")
    expect(edges() == lines, "Its lines stand as \(edges()) after \(shown.debugDescription)")
  }
  expect(view.input.text == "above\none\ntwo\nthree\nbelow" && edges() == "+- -- -+", "The code is shown as \(edges())")
  change(0, 0, "\\u2028", "\none\ntwo\nthree", "+- -- -- -+")
  change(14, 14, "\\u2028", "\none\ntwo\nthree\n", "+- -- -- -- -+")
  change(4, 5, "", "\nonetwo\nthree\n", "+- -- -- -+")
  change(0, 7, "", "\nthree\n", "+- -- -+")
  change(1, 7, "four", "\nfour", "+- -+")
  change(0, 5, "", "", "++")
  change(0, 0, "a\\u2028b", "a\nb", "+- -+")

  // The keyboard corrects nothing in it, and does again beside it.
  func plain() -> Bool {
    let input = view.input
    let off = [input.autocorrectionType == .no, input.spellCheckingType == .no, input.smartQuotesType == .no, input.smartDashesType == .no,
               input.smartInsertDeleteType == .no, input.inlinePredictionType == .no, input.autocapitalizationType == .none]
    expect(Set(off).count == 1, "Only some of the keyboard's help is off: \(off)")
    return off[0]
  }
  for (location, code) in [(2, false), (6, true), (9, true), (12, false), (8, true), (5, false)] {
    view.input.selectedRange = NSRange(location: location, length: 0)
    expect(plain() == code, "The keyboard's help at \(location) of \(view.input.text ?? "")")
    let tab = view.input.keyCommands?.contains { $0.input == "\t" } ?? false
    expect(tab == code, "The Tab key at \(location)")
  }
  // The menu offers no format, and Tab is one of the code's.
  view.input.selectedRange = NSRange(location: 6, length: 1)
  expect(view.editMenuItems(for: view.input.selectedRange).isEmpty, "The edit menu offers formats in code")
  expect(!view.editMenuItems(for: NSRange(location: 0, length: 2)).isEmpty, "The edit menu offers no formats in a line of text")
  Keyboard.type("\t", in: view.input)
  expect(sent == ["indentCode"], "Tab in code sent \(sent)")
}

// Copy, cut and paste, on a pasteboard of their own: never the Mac's.
do {
  let board = UIPasteboard.withUniqueName()
  defer { UIPasteboard.remove(withName: board.name) }
  var sent: [NativeEvent] = []
  func open(readOnly: Bool = false) -> DocumentInputView {
    let view = DocumentInputView()
    view.pasteboard = board
    view.onInputEvent.handler = { payload in
      let event = try! JSONDecoder().decode(NativeEvent.self, from: Data((payload["json"] as! String).utf8))
      if ["edits", "copy", "refused"].contains(event.type) { sent.append(event) }
    }
    view.frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    view.layoutIfNeeded()
    view.setReadOnly(readOnly)
    view.install(#"{"revision":0,"blocks":[{"ref":"a","kind":"paragraph","runs":[{"text":"één"}]},{"ref":"b","kind":"bullet","runs":[{"text":"two"}]}]}"#)
    view.input.selectedRange = NSRange(location: 1, length: 4)
    sent = []
    return view
  }
  func answer(_ view: DocumentInputView, _ rest: String, id: Int) { view.deliver(#"{"type":"copied","id":\#(id)\#(rest)}"#) }
  func data(_ type: String) -> String? { board.data(forPasteboardType: type).map { String(decoding: $0, as: UTF8.self) } }
  let (fragment, html) = (DocumentInputView.fragmentType, DocumentInputView.htmlType)
  // What Safari reads: with HTML alone it takes the rich text that iOS makes of it.
  func archived() -> String? {
    let archive = board.data(forPasteboardType: DocumentInputView.archiveType).flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) }
    let page = (archive as? [String: Any])?["WebMainResource"] as? [String: Any]
    guard page?["WebResourceMIMEType"] as? String == "text/html", page?["WebResourceTextEncodingName"] as? String == "UTF-8" else { return nil }
    return (page?["WebResourceData"] as? Data).map { String(decoding: $0, as: UTF8.self) }
  }
  let selected = InputSelection(from: InputPoint(block: "a", offset: 1), to: InputPoint(block: "b", offset: 1))
  let forms = #","fragment":"{\"é\":1}","html":"<p data-pm-slice=\"1 1 []\">é</p>""#

  // The text is there at once, and its structure beside it once JavaScript has answered. A page nobody can edit can be copied.
  for readOnly in [false, true] {
    let view = open(readOnly: readOnly)
    view.input.copy(nil)
    let id = sent.first?.id ?? 0
    expect(board.string == "én\nt" && data(fragment) == nil && data(html) == nil, "A copy put \(board.items) on the pasteboard")
    expect(sent.map(\.type) == ["copy"] && id > 0 && sent[0].revision == 0 && sent[0].range == selected, "A copy asked for \(sent)")
    // iOS raises the count by itself a moment after a copy, with the same on the pasteboard.
    let count = board.changeCount
    board.items = board.items
    expect(board.changeCount != count, "The count did not rise")
    answer(view, forms, id: id)
    expect(board.string == "én\nt" && board.items.count == 1, "With its structure, the text is \(board.string ?? "none")")
    expect(data(fragment) == #"{"é":1}"# && data(html) == #"<meta charset="utf-8"><p data-pm-slice="1 1 []">é</p>"#, "The structure is \(board.items)")
    expect(archived() == data(html), "The web archive has \(archived() ?? "nothing")")
  }

  // An answer that comes after something else was copied, or that has nothing to add, changes nothing.
  do {
    let view = open()
    view.input.copy(nil)
    let id = sent[0].id!
    board.string = "other"
    let count = board.changeCount
    answer(view, forms, id: id)
    expect(board.string == "other" && board.changeCount == count, "An old answer replaced what was copied since")
    // Nor does one to a copy that another view has replaced by the same text.
    view.input.copy(nil)
    let replaced = sent[1].id!
    let other = open()
    other.input.copy(nil)
    answer(view, forms, id: replaced)
    expect(sent.count == 1 && board.string == "én\nt" && data(html) == nil, "An answer to a replaced copy put \(board.items) on the pasteboard")
    sent = []
    view.input.copy(nil)
    answer(view, "", id: sent[0].id!)
    expect(board.string == "én\nt" && data(html) == nil && archived() == nil, "An answer without structure put \(board.items) on the pasteboard")
  }

  // The page had changed: it is asked again for what is selected now, if that is the same text, and not without end.
  do {
    let view = open()
    view.input.copy(nil)
    let id = sent[0].id!
    view.deliver(#"{"type":"remote","patch":{"base":0,"revision":1,"operations":[{"type":"replaceRuns","block":"a","range":{"from":0,"to":0},"runs":[{"text":"xy"}]}]}}"#)
    answer(view, #","stale":true"#, id: id)
    expect(sent.count == 2 && sent[1].id == id && sent[1].revision == 1 && sent[1].range?.from == InputPoint(block: "a", offset: 3), "It asked again for \(sent)")
    for _ in 0..<3 { answer(view, #","stale":true"#, id: id) }
    expect(sent.count == 3, "It asked \(sent.count) times")
    view.input.copy(nil)
    view.input.selectedRange = NSRange(location: 0, length: 1)
    answer(view, #","stale":true"#, id: sent[3].id!)
    expect(sent.count == 4 && board.string == "én\nt", "It asked for another selection: \(sent)")
  }

  // Cut: the copy first, then the deletion; none on a page that is read only.
  do {
    let view = open()
    view.input.cut(nil)
    expect(board.string == "én\nt" && sent.map(\.type) == ["copy", "edits"], "A cut sent \(sent)")
    expect(sent[1].edits?.map(\.edit.type) == [.delete] && sent[1].edits?[0].edit.range == selected, "A cut deletes \(sent[1])")
  }

  // Paste: with the structure that one of our editors put there, and as text whatever else is there, or if that is asked for.
  func pasted(_ item: [String: Any], plain: Bool = false) -> InputEdit? {
    let view = open()
    board.setItems([item])
    if plain { view.input.pasteAndMatchStyle(nil) } else { view.input.paste(nil) }
    expect(sent.count == 1 && sent[0].edits?.count == 1, "A paste sent \(sent)")
    return sent[0].edits?[0].edit
  }
  let text = ["public.utf8-plain-text": "é\r\n\u{fffc}" as Any]
  let web = "<meta charset='utf-8'><p data-pm-slice=\"1 1 []\">é</p>"
  let both = text.merging([fragment: Data("{}".utf8), html: Data(web.utf8)]) { $1 }
  let edit = pasted(both)
  expect(edit?.type == .paste && edit?.range == selected && edit?.text == "é\n\u{fffc}" && edit?.fragment == "{}" && edit?.html == web, "Pasted \(String(describing: edit))")
  let words = ["public.utf8-plain-text": "é\nx" as Any]
  let long = String(repeating: "x", count: DocumentInputView.formLimit)
  for (item, plain) in [
    (both.merging(words) { $1 }, true),
    (words.merging([html: Data("<p>é</p>".utf8)]) { $1 }, false),
    (words.merging([html: Data((web + long).utf8), fragment: Data((long + "x").utf8)]) { $1 }, false),
    (words.merging([fragment: Data([0xff, 0xfe])]) { $1 }, false),
  ] {
    let edit = pasted(item, plain: plain)
    expect(edit?.text == "é\nx" && edit?.fragment == nil && edit?.html == nil, "Pasted \(String(describing: edit).prefix(200))")
  }
  // Text beside a structure may be longer than text alone may.
  expect(pasted(both.merging(["public.utf8-plain-text": String(long.prefix(30_000)) as Any]) { $1 })?.fragment == "{}", "A long copy of an editor's was not sent")
  // But not without end: what is beside it can be no copy at all.
  do {
    let view = open()
    board.setItems([both.merging(["public.utf8-plain-text": (long + "x") as Any]) { $1 }])
    view.input.paste(nil)
    expect(sent.map(\.type) == ["refused"] && sent[0].reason == .tooLarge, "A paste of \(long.count + 1) characters sent \(sent.map(\.type))")
  }
}

// A key (WEB-12) the caret is at is told to JavaScript, which offers its item, and the choice goes in its place.
do {
  var sent: [NativeEvent] = []
  /// Where the caret was told to be, and "edits" for each batch.
  var order: [String] = []
  func open(_ blocks: String, readOnly: Bool = false) -> DocumentInputView {
    let view = DocumentInputView()
    view.onInputEvent.handler = { payload in
      let event = try! JSONDecoder().decode(NativeEvent.self, from: Data((payload["json"] as! String).utf8))
      if let caret = event.selectionIntent?.selection.to.offset { order.append("\(caret)") } else if event.type == "edits" { order.append("edits") }
      if event.type != "selection" && event.type != "timing" { sent.append(event) }
    }
    view.frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    view.layoutIfNeeded()
    view.setReadOnly(readOnly)
    view.install("{\"revision\":0,\"blocks\":[\(blocks)]}")
    view.textViewDidBeginEditing(view.input)
    sent = []
    return view
  }
  func line(_ text: String, _ ref: String = "a", _ kind: String = "paragraph") -> String { "{\"ref\":\"\(ref)\",\"kind\":\"\(kind)\",\"runs\":[{\"text\":\"\(text)\"}]}" }
  func tap(_ view: DocumentInputView, _ offset: Int) {
    view.input.selectedRange = NSRange(location: offset, length: 0)
    view.textViewDidChangeSelection(view.input)
  }
  /// The key told with the caret at an offset of a line.
  func key(_ text: String, _ caret: Int, kind: String = "paragraph", readOnly: Bool = false) -> String? {
    let view = open(line(text, "a", kind), readOnly: readOnly)
    tap(view, caret)
    expect(sent.allSatisfy { $0.type == "mention" && $0.mention?.key == true } && sent.count < 2, "At \(caret) of \(text) it sent \(sent)")
    return sent.first?.mention?.query
  }

  // In the key, right after it and behind the character that ends it; not before it, and not further on.
  expect((0...12).map { key("See WEB-12, now", $0) != nil } == (0...12).map { (5...11).contains($0) }, "A key is told of at the wrong places")
  for text in ["WEB-12", "(WEB-12)", "“WEB-12”", "a—WEB-12?", "x\\u2028WEB-12"] {
    expect(key(text, (text.replacingOccurrences(of: "\\u2028", with: "\n") as NSString).range(of: "WEB-12").upperBound) == "WEB-12", "No key in \(text)")
  }
  // Something else, as on the web.
  for (text, caret) in [("x/WEB-12", 8), ("WEB-12-b", 6), ("@WEB-12", 7), ("covid-19", 8), ("WEB-0", 5), ("WEB12", 5), ("WEB-", 4), ("aWEB-12b", 7), ("TOOLONGPREFIX-1", 15)] {
    expect(key(text, caret) == nil, "\(text) is told as a key")
  }
  expect(key("WEB-12", 6, kind: "codeBlock") == nil && key("WEB-12", 6, readOnly: true) == nil, "A key in code, or in a text nobody can edit, is told")
  for mark in [#"{"type":"code"}"#, #"{"type":"link","href":"https://example.org/"}"#] {
    let view = open("{\"ref\":\"a\",\"kind\":\"paragraph\",\"runs\":[{\"text\":\"WEB\"},{\"text\":\"-12\",\"marks\":[\(mark)]}]}")
    tap(view, 6)
    expect(sent.isEmpty, "A key in \(mark) is told")
  }

  // Typed: each digit goes on with the same number, a space behind it changes nothing, and the next letter ends it.
  let view = open(line("See "))
  tap(view, 4)
  var (revision, length) = (0, 4)
  func type(_ text: String) {
    view.input.insertText(text)
    for event in sent.filter({ $0.type == "edits" }) {
      for member in event.edits! {
        let caret = "{\"block\":\"a\",\"offset\":\(length + text.utf16.count)}"
        view.deliver("{\"type\":\"acks\",\"acks\":[{\"sequence\":\(member.sequence),\"status\":\"applied\",\"patch\":{\"base\":\(revision),\"revision\":\(revision + 1),\"operations\":[{\"type\":\"replaceRuns\",\"block\":\"a\",\"range\":{\"from\":\(length),\"to\":\(length)},\"runs\":[{\"text\":\"\(text)\"}]}]},\"selection\":{\"from\":\(caret),\"to\":\(caret)}}]}")
        revision += 1
        length += text.utf16.count
      }
    }
    sent.removeAll { $0.type == "edits" }
  }
  for letter in "WEB-12" { type(String(letter)) }
  expect(sent.map { $0.mention?.query } == ["WEB-1", "WEB-12"] && Set(sent.map { $0.mention?.id }).count == 1, "Typing a key told \(sent)")
  type(" ")
  expect(sent.count == 2 && !view.listOpen, "The space behind the key told \(sent.dropFirst(2))")
  let id = sent[1].mention!.id
  // Someone else writes before it: it is the same key, further on, and the choice still goes there.
  view.deliver("{\"type\":\"remote\",\"patch\":{\"base\":\(revision),\"revision\":\(revision + 1),\"operations\":[{\"type\":\"replaceRuns\",\"block\":\"a\",\"range\":{\"from\":0,\"to\":0},\"runs\":[{\"text\":\"I \"}]}]}}")
  revision += 1
  length += 2
  expect(sent.allSatisfy { $0.mention?.id == id }, "A change before the key ended it: \(sent)")
  sent = []
  view.insertInline(id, "{}")
  let edit = sent.last?.edits?.first?.edit
  expect(edit?.type == .insertInline && edit?.expected == "WEB-12" && edit?.range?.from.offset == 6 && edit?.range?.to.offset == 12, "The choice sent \(sent)")
  expect(sent.first?.type == "mention" && sent.first?.mention == nil, "The offer stays after the choice")
  expect(view.input.text == "I See WEB-12 ", "The view shows \(view.input.text ?? "")")
  // The link in its place, with the caret behind the space. Backspace is asked for before the caret is told to be anywhere
  // else: the controller gives the key back only while it is there (`unlinkKey`).
  let link = "{\"text\":\"\u{fffc}\",\"atom\":{\"kind\":\"known\",\"label\":\"WEB-12 Fix\",\"href\":\"/page/p1\",\"page\":true}}"
  let behind = "{\"block\":\"a\",\"offset\":8}"
  order = []
  view.deliver("{\"type\":\"acks\",\"acks\":[{\"sequence\":\(sent.last!.edits![0].sequence),\"status\":\"applied\",\"patch\":{\"base\":\(revision),\"revision\":\(revision + 1),\"operations\":[{\"type\":\"replaceRuns\",\"block\":\"a\",\"range\":{\"from\":6,\"to\":12},\"runs\":[\(link)]}]},\"selection\":{\"from\":\(behind),\"to\":\(behind)}}]}")
  expect(order.last == "8", "After the choice the caret was told at \(order)")
  order = []
  view.input.deleteBackward()
  let back = sent.last?.edits?.first?.edit
  expect(order == ["edits"] && back?.type == .delete && back?.range?.from.offset == 7 && back?.range?.to.offset == 8, "Backspace after the link sent \(order), \(String(describing: back))")

  // Not while the text doesn't have the keyboard.
  let left = open(line("WEB-12"))
  tap(left, 6)
  left.textViewDidEndEditing(left.input)
  expect(sent.count == 2 && sent[1].mention == nil, "Leaving the text keeps the offer: \(sent)")
}

// A link to an item: what is drawn, what VoiceOver reads, and what can be done with it.
do {
  let title = String(repeating: "A long title ", count: 20)
  func atom(_ rest: String) -> String { "{\"text\":\"\u{fffc}\",\"atom\":{\"kind\":\"known\",\(rest)}}" }
  let item = atom("\"label\":\"WEB-12 \(title)\",\"href\":\"/page/p1\",\"page\":true,\"spoken\":\"WEB 12, Fix, Doing\",\"item\":{\"key\":\"WEB-12\",\"status\":{\"name\":\"Doing\",\"color\":\"blue\",\"group\":\"in_progress\"}}")
  let chip = atom("\"label\":\"site\",\"href\":\"https://example.org/\"")
  let view = DocumentInputView()
  view.frame = CGRect(x: 0, y: 0, width: 400, height: 600)
  view.layoutIfNeeded()
  view.install("{\"revision\":0,\"blocks\":[{\"ref\":\"a\",\"kind\":\"bullet\",\"depth\":2,\"runs\":[\(item),{\"text\":\" and \"},\(chip)]}]}")
  let drawn = view.input.textStorage.attribute(.attachment, at: 0, effectiveRange: nil) as! NSTextAttachment
  expect(drawn.accessibilityLabel == "WEB 12, Fix, Doing", "VoiceOver reads \(drawn.accessibilityLabel ?? "nothing")")
  let width = drawn.image?.size.width ?? 0
  expect(width > 100 && width < 350, "The link is \(width) wide in a line of 400")
  func menu(_ offset: Int) -> [String] {
    view.editMenuItems(for: NSRange(location: offset, length: 0)).compactMap { ($0 as? UICommand)?.propertyList as? String }
  }
  expect(menu(0) == ["openLink"] && menu(1) == ["openLink"], "The menu of a link to a page has \(menu(0))")
  expect(menu(6) == ["openLink", "showAsLink"], "The menu of a chip has \(menu(6))")
  // Every category of a status is drawn, each in its own way: one that couldn't be read would leave the text empty.
  var drawings = Set<Data>()
  for group in ["backlog", "todo", "in_progress", "done", "cancelled"] {
    let link = atom("\"label\":\"WEB-1 Fix\",\"href\":\"/page/p1\",\"page\":true,\"item\":{\"key\":\"WEB-1\",\"status\":{\"name\":\"State\",\"color\":\"gray\",\"group\":\"\(group)\"}}")
    let view = DocumentInputView()
    view.frame = CGRect(x: 0, y: 0, width: 400, height: 600)
    view.layoutIfNeeded()
    view.install("{\"revision\":0,\"blocks\":[{\"ref\":\"a\",\"kind\":\"paragraph\",\"runs\":[\(link)]}]}")
    expect(view.input.textStorage.length > 0, "An item that is \(group) leaves the text empty")
    let drawn = view.input.textStorage.attribute(.attachment, at: 0, effectiveRange: nil) as? NSTextAttachment
    expect(drawings.insert(drawn?.image?.pngData() ?? Data()).inserted, "An item that is \(group) is drawn as another category")
  }
}
print("ok")
