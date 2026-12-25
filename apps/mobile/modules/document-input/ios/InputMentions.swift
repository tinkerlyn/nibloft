import UIKit

/// The "@" being typed and the word after it, up to the caret. JavaScript draws the list it chooses from.
struct TypedMention {
  /// Another number for each "@", so that a choice made for one never replaces another.
  let id: Int
  var word: InputSelection
  /// What JavaScript was told last.
  var reported: NativeMention?
  /// The node chosen for the word, until everything typed before the choice is on display.
  var chosen: String?
}

/// What JavaScript is told of it (`MentionQuery` in protocol.ts), in points of this view.
struct NativeMention: Codable, Equatable {
  var id: Int
  var query: String
  var x: Double
  var top: Double
  var height: Double
  var bottom: Double
}

extension DocumentInputView {
  /// The longest word the list searches for, in UTF-16 units.
  private static var longestQuery: Int { 60 }

  /// The word from an "@" to the caret, while it is one: in one line of one block, with no other "@" or item in it.
  private func word(from start: InputPoint) -> (range: InputSelection, text: String)? {
    guard let selection, selection.from == selection.to, selection.from.block == start.block, selection.from.offset > start.offset,
          let index = coordinates.index(of: start.block), !projection.blocks[index].kind.atom else { return nil }
    let length = selection.from.offset - start.offset
    guard length <= Self.longestQuery + 1 else { return nil }
    let text = (projection.blocks[index].text as NSString).substring(with: NSRange(location: start.offset, length: length))
    guard text.hasPrefix("@"), text.dropFirst().rangeOfCharacter(from: CharacterSet(charactersIn: "@\u{fffc}\u{2028}")) == nil else { return nil }
    return (InputSelection(from: start, to: selection.from), text)
  }

  /// The person typed an "@", alone or with more after it: the list opens for it at the start of a word, as on the web.
  func beginMention() {
    guard !readOnly, let caret = selection?.from, let index = coordinates.index(of: caret.block), !projection.blocks[index].kind.atom else { return }
    let before = (projection.blocks[index].text as NSString).substring(to: caret.offset) as NSString
    let sign = before.range(of: "@", options: .backwards)
    guard sign.location != NSNotFound else { return }
    if sign.location > 0 {
      let previous = before.substring(with: NSRange(location: sign.location - 1, length: 1))
      guard previous == "\u{fffc}" || previous.rangeOfCharacter(from: .whitespacesAndNewlines) != nil else { return }
    }
    guard let word = word(from: InputPoint(block: caret.block, offset: sign.location)), coordinates.refuses(word.range) == nil else { return }
    if mention != nil { endMention() }
    mentionCount += 1
    mention = TypedMention(id: mentionCount, word: word.range)
    refreshMention()
  }

  /// Follows the word: tells JavaScript what it is now and where it stands, or that it is none any more.
  func refreshMention() {
    guard let current = mention, !composing else { return }
    guard !readOnly, let word = word(from: current.word.from) else { endMention(); return }
    mention?.word = word.range
    guard let range = coordinates.range(word.range), let from = input.position(from: input.beginningOfDocument, offset: range.location),
          let to = input.position(from: from, offset: 1), let sign = input.textRange(from: from, to: to) else { return }
    let rect = input.convert(input.firstRect(for: sign), to: self)
    guard rect.minX.isFinite, rect.minY.isFinite, rect.height.isFinite, !rect.isNull else { return }
    let told = NativeMention(id: current.id, query: String(word.text.dropFirst()), x: Double(rect.minX.rounded()), top: Double(rect.minY.rounded()),
                             height: Double(rect.height.rounded()), bottom: Double((bounds.height - keyboardOverlap).rounded()))
    guard told != current.reported else { return }
    mention?.reported = told
    emit(NativeEvent(type: "mention", mention: told))
  }

  /// A patch moved or changed the text. Someone else's change to the word ends it, as does text of theirs right after it:
  /// a choice would replace characters the person did not type.
  func followMention(_ op: InputOperation, before: [InputBlock], next: [InputBlock], remote: Bool) {
    guard let word = mention?.word else { return }
    if let mapped = mapSelection(word, through: op, before: before, next: next, mode: remote ? .edit : .selection), mapped.from.block == word.from.block {
      mention?.word = mapped
    } else {
      endMention()
    }
  }

  func endMention() {
    guard let ended = mention else { return }
    mention = nil
    listOpen = false
    emit(NativeEvent(type: "mention"))
    if ended.chosen != nil { refuse(.conflict) }
  }

  /// The person chose from the list made for the "@" with this number. A word that is gone by now takes nothing.
  func insertInline(_ id: Int, _ inline: String) {
    guard mention?.id == id else { refuse(.conflict); return }
    mention?.chosen = inline
    submitChoice()
  }

  /// Sends the choice once what was typed before it is on display, so that it replaces the word as the person sees it.
  func submitChoice() {
    guard let inline = mention?.chosen, idle else { return }
    guard let start = mention?.word.from, let word = word(from: start), let range = coordinates.range(word.range) else { endMention(); return }
    mention?.chosen = nil
    endMention()
    submit(.inline(inline, expected: word.text), range: range)
  }

  /// The keys the open list takes, by the names JavaScript knows them by.
  static let listKeys: [(input: String, name: String)] = [
    (UIKeyCommand.inputUpArrow, "up"), (UIKeyCommand.inputDownArrow, "down"), ("\r", "choose"), ("\t", "choose"), (UIKeyCommand.inputEscape, "close"),
  ]

  func listKey(_ name: String) { emit(NativeEvent(type: "listKey", key: name)) }

  /// Return and Tab of the on-screen keyboard, which are typed text and no key commands, choose from the open list.
  func choosesFromList(_ text: String) -> Bool {
    guard listOpen, text == "\n" || text == "\t" else { return false }
    listKey("choose")
    return true
  }

  /// The menu's Mention: types the "@" at the caret, after a space where it would otherwise stand in a word.
  func typeMentionSign() {
    guard let caret = selection?.to, let index = coordinates.index(of: caret.block), let location = coordinates.offset(caret) else { return }
    let before = projection.blocks[index].kind.atom ? "" : (projection.blocks[index].text as NSString).substring(to: caret.offset)
    let joined = before.last.map { !$0.isWhitespace && $0 != "\u{fffc}" } ?? false
    submit(.text(joined ? " @" : "@"), range: NSRange(location: location, length: 0))
  }

  // Link chips

  /// The link chip at the start of a range, or just before a caret, and where it stands.
  func linkChip(at range: NSRange) -> (href: String, place: NSRange)? {
    guard let point = coordinates.point(range.location), let index = coordinates.index(of: point.block) else { return nil }
    let block = projection.blocks[index]
    if let href = block.run(at: point.offset)?.atom?.href { return (href, NSRange(location: range.location, length: 0)) }
    guard range.length == 0, point.offset > 0, let href = block.run(at: point.offset - 1)?.atom?.href else { return nil }
    return (href, NSRange(location: range.location - 1, length: 0))
  }

  /// Shows the link at the caret or the selection as a chip, or the chip there as a link.
  func showLink(as style: String) {
    let range = input.selectedRange
    if style == "link", let chip = linkChip(at: range) { submit(.showLinkAs(style), range: chip.place) }
    else if style == "chip", linkHref(at: range) != nil { submit(.showLinkAs(style), range: NSRange(location: range.location, length: 0)) }
    else { refuse(.unsupported) }
  }
}
