import UIKit

/// The "@" being typed and the word after it, up to the caret, or a key (WEB-12) the caret is at. JavaScript draws the list
/// it chooses from.
struct TypedMention {
  /// Another number for each "@", so that a choice made for one never replaces another.
  let id: Int
  var word: InputSelection
  /// The word is a key, wherever in it or right after it the caret is.
  var key = false
  /// What JavaScript was told last.
  var reported: NativeMention?
  /// The node chosen for the word, until everything typed before the choice is on display.
  var chosen: String?
}

/// Where a key was last looked for.
struct KeyPlace: Equatable {
  var revision: Int
  var selection: InputSelection
  var focused: Bool
}

extension DocumentInputView {
  /// A key as the web finds one: it stands alone, but for quotes, brackets and punctuation around it.
  private static let writtenKey = try! NSRegularExpression(
    pattern: #"(?<![^\s(\[{"'«„“‘‚‹¿¡—–])[A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]{0,15}(?=$|[\s.,;:!?…)\]}"'»”“’›—–])"#)
  /// Longer than any key and the character after it, in UTF-16 units.
  private static var longestKey: Int { 28 }

  /// The key the caret stands in, right after, or behind the one character that ends it. "covid-19" and the like, all in
  /// small letters, are words, and what is in code or a link stays as it is.
  private func keyAtCaret() -> (range: InputSelection, text: String)? {
    guard !readOnly, textFocused, let selection, selection.from == selection.to, let index = coordinates.index(of: selection.from.block),
          projection.blocks[index].takesItems else { return nil }
    let (block, caret) = (projection.blocks[index], selection.from.offset)
    let text = block.text as NSString
    let start = max(0, caret - Self.longestKey)
    let near = NSRange(location: start, length: min(text.length, caret + Self.longestKey) - start)
    // The text outside the range counts for what stands before and after a key.
    let keys = Self.writtenKey.matches(in: text as String, options: [.withTransparentBounds, .withoutAnchoringBounds], range: near).map(\.range)
    guard let key = keys.last(where: { $0.location < caret && caret <= NSMaxRange($0) + 1 }) else { return nil }
    let word = text.substring(with: key)
    guard word.contains(where: \.isUppercase), block.slice(key.location, NSMaxRange(key)).allSatisfy({ run in
      run.atom == nil && !(run.marks ?? []).contains { $0.type == .code || $0.type == .link }
    }) else { return nil }
    let range = InputSelection(from: InputPoint(block: block.ref, offset: key.location), to: InputPoint(block: block.ref, offset: NSMaxRange(key)))
    return coordinates.refuses(range) == nil ? (range, word) : nil
  }

  /// Offers the item of the key the caret is at, while no "@" is being typed. The same number goes on for the same key, so
  /// that one longer digit is no new offer.
  private func followKey() {
    guard mention?.key != false, let selection else { return }
    let place = KeyPlace(revision: projection.revision, selection: selection, focused: textFocused)
    // Asked on every layout: most of the time there is no key, and nothing has changed.
    if mention == nil, place == keySought { return }
    keySought = place
    guard let found = keyAtCaret() else { endMention(); return }
    if mention?.word.from != found.range.from {
      endMention()
      mentionCount += 1
      mention = TypedMention(id: mentionCount, word: found.range, key: true)
    }
    mention?.word = found.range
    report(found.range, query: found.text)
  }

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
    guard !readOnly, let caret = selection?.from, let index = coordinates.index(of: caret.block),
          projection.blocks[index].takesItems else { return }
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
    guard !composing else { return }
    // A key in a comment becomes a link by itself.
    guard let current = mention, !current.key else { if !comment { followKey() }; return }
    guard !readOnly, let word = word(from: current.word.from) else { endMention(); return }
    mention?.word = word.range
    report(word.range, query: String(word.text.dropFirst()))
  }

  /// Tells JavaScript what the word is and where it begins in the view, if that is news.
  private func report(_ word: InputSelection, query: String) {
    guard let current = mention, let range = coordinates.range(word), let from = input.position(from: input.beginningOfDocument, offset: range.location),
          let to = input.position(from: from, offset: 1), let sign = input.textRange(from: from, to: to) else { return }
    let rect = input.convert(input.firstRect(for: sign), to: self)
    guard rect.minX.isFinite, rect.minY.isFinite, rect.height.isFinite, !rect.isNull else { return }
    let told = NativeMention(id: current.id, query: query, key: current.key ? true : nil, x: Double(rect.minX.rounded()), top: Double(rect.minY.rounded()),
                             height: Double(rect.height.rounded()), bottom: Double((bounds.height - keyboardOverlap).rounded()))
    guard told != current.reported else { return }
    mention?.reported = told
    emit(NativeEvent(type: "mention", mention: told))
  }

  /// A patch moved or changed the text. Someone else's change to the word ends it, as does text of theirs right after it:
  /// a choice would replace characters the person did not type.
  func followMention(_ op: InputOperation, before: [InputBlock], next: [InputBlock], remote: Bool) {
    guard let word = mention?.word else { return }
    if let mapped = mapSelection(word, through: op, before: before, next: next, mode: remote ? .edit(by: .others) : .selection), mapped.from.block == word.from.block {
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
    guard let current = mention, let inline = current.chosen, idle else { return }
    guard let word = current.key ? keyAtCaret() : word(from: current.word.from), word.range.from == current.word.from,
          !current.key || word.text == current.reported?.query, let range = coordinates.range(word.range) else { endMention(); return }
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

  /// The link chip or the link to a page at the start of a range, or just before a caret, and where it stands.
  func linkChip(at range: NSRange) -> (href: String, page: Bool, place: NSRange)? {
    guard let point = coordinates.point(range.location), let index = coordinates.index(of: point.block) else { return nil }
    let block = projection.blocks[index]
    if let atom = block.run(at: point.offset)?.atom, let href = atom.href {
      return (href, atom.page == true, NSRange(location: range.location, length: 0))
    }
    guard range.length == 0, point.offset > 0, let atom = block.run(at: point.offset - 1)?.atom, let href = atom.href else { return nil }
    return (href, atom.page == true, NSRange(location: range.location - 1, length: 0))
  }

  /// Shows the link at the caret or the selection as a chip, or the chip there as a link.
  func showLink(as style: String) {
    let range = input.selectedRange
    if style == "link", let chip = linkChip(at: range), !chip.page { submit(.showLinkAs(style), range: chip.place) }
    else if style == "chip", linkHref(at: range) != nil { submit(.showLinkAs(style), range: NSRange(location: range.location, length: 0)) }
    else { refuse(.unsupported) }
  }
}
