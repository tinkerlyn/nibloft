import Foundation

// Keys in a code block. No UIKit, as in `InputQueue`.

extension BlockKind {
  /// Tab and Shift-Tab move something here: a list's item, or lines of code.
  var indents: Bool { list || self == .codeBlock }
}

extension InputQueue {
  /// The edit for a request inside one code block, where it is another one than in a line of text; nil where it is the same.
  func codeEdit(_ request: InputRequest) -> InputEdit? {
    let target = request.target
    switch request.action {
    case .text("\n") where !request.replacement && target.from != target.to:
      return InputEdit(type: .replace, range: target, text: "\u{2028}")
    // The on-screen keyboard's Tab is typed text.
    case .text("\t") where !request.replacement, .indent:
      return InputEdit(type: .indentCode, range: target)
    case .outdent:
      return InputEdit(type: .outdentCode, range: target)
    case .softBreak:
      return InputEdit(type: .exitCode, at: target.to)
    default:
      return nil
    }
  }
}
