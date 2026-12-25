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

  static func install() {
    let selector = #selector(setter: UITextView.selectedRange)
    let method = class_getInstanceMethod(UITextView.self, selector)!
    typealias Setter = @convention(c) (UITextView, Selector, NSRange) -> Void
    let original = unsafeBitCast(method_getImplementation(method), to: Setter.self)
    let moved: @convention(block) (UITextView, NSRange) -> Void = { view, range in
      original(view, selector, range)
      guard !waiting.isEmpty else { return }
      for key in waiting.removeFirst() { type(key, in: view) }
    }
    method_setImplementation(method, imp_implementationWithBlock(moved))
  }

  static func type(_ key: String, in view: UITextView, replacing range: NSRange? = nil) {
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
  private var revision = 0
  private var unanswered: [[String: Any]] = []

  init(_ lines: [String]) {
    self.lines = lines
    view.onInputEvent.handler = { [unowned self] payload in
      let event = Self.object(payload["json"] as! String)
      if event["type"] as? String == "edits" { unanswered.append(event) }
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

  func type(_ text: String) { for key in text { Keyboard.type(String(key), in: view.input) } }

  func answer() {
    let batch = unanswered.removeFirst()
    expect(batch["revision"] as? Int == revision, "A batch for revision \(batch["revision"] ?? "none") at \(revision)")
    let acks = (batch["edits"] as! [[String: Any]]).map { member -> [String: Any] in
      let edit = member["edit"] as! [String: Any]
      let range = edit["range"] as? [String: Any]
      let from = (edit["at"] ?? range?["from"]) as! [String: Any]
      let to = (edit["at"] ?? range?["to"]) as! [String: Any]
      let line = Int(from["block"] as! String)!
      let patch = splice(line, from["offset"] as! Int, to["offset"] as! Int, edit["text"] as? String ?? "")
      let caret: [String: Any] = ["block": "\(line)", "offset": from["offset"] as! Int + (edit["text"] as? String ?? "").utf16.count]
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
    lines[line] = (lines[line] as NSString).replacingCharacters(in: NSRange(location: from, length: to - from), with: text)
    revision += 1
    let runs: [[String: Any]] = text.isEmpty ? [] : [["text": text]]
    return ["base": revision - 1, "revision": revision,
            "operations": [["type": "replaceRuns", "block": "\(line)", "range": ["from": from, "to": to], "runs": runs] as [String: Any]]]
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
print("ok")
