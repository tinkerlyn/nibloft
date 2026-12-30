import Foundation

struct InputPoint: Codable, Equatable {
  var block: String
  var offset: Int
}

struct InputSelection: Codable, Equatable {
  var from: InputPoint
  var to: InputPoint

  init(_ point: InputPoint) { self.init(from: point, to: point) }
  init(from: InputPoint, to: InputPoint) { self.from = from; self.to = to }

  var acrossBlocks: Bool { from.block != to.block }
}

struct InputSpan: Codable, Equatable {
  var from: Int
  var to: Int

  var nsRange: NSRange { NSRange(location: from, length: to - from) }

  func valid(in text: String) -> Bool {
    from <= to && text.scalarBoundary(from) && text.scalarBoundary(to)
  }

  func overlaps(_ other: InputSpan) -> Bool {
    from < other.to && other.from < to
  }

  func map(_ offset: Int, inserted: Int, after: Bool) -> Int {
    if offset < from || (offset == from && !after) { return offset }
    if offset >= to { return offset + inserted - (to - from) }
    return from + (after ? inserted : 0)
  }
}

struct InputMark: Codable, Equatable {
  enum Kind: String, Codable { case bold, italic, underline, strike, code, link, color, highlight }
  var type: Kind
  var href: String?
  var color: String?
}

/// An inline atom: one U+FFFC drawn with its label.
struct InputAtom: Codable, Equatable {
  enum Kind: String, Codable { case known, opaque }
  var kind: Kind
  var label: String
  /// Link chips: the address. Links to pages: the page's address in the app.
  var href: String?
  /// A link to a page or an item, which can't be shown as a link.
  var page: Bool?
  /// A link to an item: its key, with which the label begins, and its status.
  var item: InputAtomItem?
  /// What VoiceOver reads where that is not the label.
  var spoken: String?
}

struct InputAtomItem: Codable, Equatable {
  struct Status: Codable, Equatable {
    enum Group: String, Codable { case backlog, todo, inProgress = "in_progress", done, cancelled }
    var name: String
    var color: String
    var group: Group
  }
  var key: String
  var status: Status?
}

struct InputRun: Codable, Equatable {
  var text: String
  var marks: [InputMark]?
  var atom: InputAtom?
}

enum BlockKind: String, Codable {
  case paragraph, heading1, heading2, heading3, bullet, ordered, task, codeBlock, divider, card
  var atom: Bool { self == .card || self == .divider }
  var list: Bool { self == .bullet || self == .ordered || self == .task }
}

enum BlockAlign: String, Codable { case left, center, right, justify }

/// One callout around a block. Neighbouring blocks with the same ref at the same place share one box.
struct InputCallout: Codable, Equatable {
  var ref: String
  var emoji: String?
  var background: String?
  /// The quotes and the list nesting around the callout, which indent its box.
  var quote: Int?
  var depth: Int?
  /// On the callout's first block, which shows the emoji, and on its last one.
  var first: Bool?
  var last: Bool?
}

/// One toggle a block belongs to. Its title belongs to it too.
struct InputToggle: Codable, Equatable {
  /// The quotes and callouts around the toggle, inside which its column for the arrow lies.
  var quote: Int?
  var callouts: Int?
}

/// On the title of a toggle: whether what the toggle holds is on display, below the title.
enum InputDisclosure: String, Codable { case open, closed }

struct InputBlockStyle: Codable, Equatable {
  var kind: BlockKind
  var depth: Int?
  var checked: Bool?
  var quote: Int?
  var callouts: [InputCallout]?
  var toggles: [InputToggle]?
  var toggle: InputDisclosure?
  var marker: String?
  var continuation: Bool?
  var align: BlockAlign?
  var color: String?
  var label: String?
  var icon: String?
  var preview: String?
}

struct InputBlock: Codable, Equatable {
  var ref: String
  var kind: BlockKind
  var depth: Int?
  var checked: Bool?
  var quote: Int?
  var callouts: [InputCallout]?
  /// The outermost first.
  var toggles: [InputToggle]?
  var toggle: InputDisclosure?
  var marker: String?
  var continuation: Bool?
  var align: BlockAlign?
  var color: String?
  var label: String?
  var icon: String?
  var preview: String?
  var runs: [InputRun]
  var protected: [InputSpan]?

  var text: String { kind.atom ? "\u{fffc}" : runs.map(\.text).joined() }
  /// The UTF-16 length of `text`, without joining the runs.
  var length: Int { kind.atom ? 1 : runs.reduce(0) { $0 + $1.text.utf16.count } }
  /// Indented like a list item: an item, or a later paragraph of one.
  var listIndented: Bool { kind.list || continuation == true }
  /// Whether its line can hold mentions, dates and chips: code and the title of a toggle are text alone.
  var takesItems: Bool { !kind.atom && kind != .codeBlock && toggle == nil }

  mutating func setStyle(_ style: InputBlockStyle) {
    kind = style.kind
    depth = style.depth
    checked = style.checked
    quote = style.quote
    callouts = style.callouts
    toggles = style.toggles
    toggle = style.toggle
    marker = style.marker
    continuation = style.continuation
    align = style.align
    color = style.color
    label = style.label
    icon = style.icon
    preview = style.preview
  }

  /// The run holding the UTF-16 offset, if any.
  func run(at offset: Int) -> InputRun? {
    var start = 0
    for run in runs {
      let end = start + run.text.utf16.count
      if offset >= start && offset < end { return run }
      start = end
    }
    return nil
  }

  /// What a refusal calls the block: a card's label, or how its text starts.
  var name: String? {
    if kind == .card { return label }
    let text = plainText(0, length).trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { return nil }
    return text.count > 40 ? text.prefix(40).trimmingCharacters(in: .whitespaces) + "…" : text
  }

  /// Plain text for the pasteboard: atom labels and card previews in place of U+FFFC, and the lines of code as they are stored.
  func plainText(_ from: Int, _ to: Int) -> String {
    switch kind {
    case .card: return preview ?? label ?? ""
    case .divider: return ""
    case .codeBlock: return slice(from, to).map(\.text).joined().replacingOccurrences(of: "\u{2028}", with: "\n")
    default: return slice(from, to).map { $0.atom?.label ?? $0.text }.joined()
    }
  }

  func slice(_ from: Int, _ to: Int) -> [InputRun] {
    var offset = 0
    return runs.compactMap { run in
      let length = run.text.utf16.count
      let start = max(0, from - offset)
      let end = min(length, to - offset)
      offset += length
      guard start < end else { return nil }
      return InputRun(text: (run.text as NSString).substring(with: NSRange(location: start, length: end - start)), marks: run.marks, atom: run.atom)
    }
  }
}

struct InputSnapshot: Codable {
  var revision: Int
  var blocks: [InputBlock]
}

struct InputOperation: Codable {
  enum Kind: String, Codable { case replaceBlocks, replaceRuns, attributes }
  var type: Kind
  var index: Int?
  var count: Int?
  var blocks: [InputBlock]?
  var block: String?
  var range: InputSpan?
  var runs: [InputRun]?
  var protected: [InputSpan]?
  var style: InputBlockStyle?

  func apply(to blocks: inout [InputBlock]) throws {
    switch type {
    case .replaceBlocks:
      guard let index, let count, let replacement = self.blocks,
            index >= 0, index <= blocks.count, count >= 0, count <= blocks.count - index else { throw InputFailure.invalidPatch }
      blocks.replaceSubrange(index..<(index + count), with: replacement)
    case .replaceRuns, .attributes:
      guard let index = blocks.firstIndex(where: { $0.ref == block }), let range, let runs,
            range.valid(in: blocks[index].text) else { throw InputFailure.invalidPatch }
      var target = blocks[index]
      if type == .attributes {
        guard (target.text as NSString).substring(with: range.nsRange).sameUTF16(as: runs.map(\.text).joined()),
              style == nil || (!target.kind.atom && style?.kind.atom == false) || style?.kind == target.kind else {
          throw InputFailure.invalidPatch
        }
        if let style { target.setStyle(style) }
      } else {
        guard !target.kind.atom else { throw InputFailure.invalidPatch }
        target.protected = self.protected
      }
      if !target.kind.atom {
        target.runs = target.slice(0, range.from) + runs + target.slice(range.to, target.text.utf16.count)
      }
      blocks[index] = target
    }
  }
}

struct InputPatch: Codable {
  var base: Int
  var revision: Int
  var operations: [InputOperation]
}

enum InputRefusal: String, Codable, Error {
  case stale, conflict, protected, invalidRange = "invalid-range", invalidText = "invalid-text", unsupported, undoUnavailable = "undo-unavailable"
  case tooLarge = "too-large", readOnly = "read-only"
  /// Someone else changed the blocks of an edit over several of them; a deletion over blocks that undo could not bring back.
  case changed, rangeTooLarge = "range-too-large"
  /// It would change what a closed toggle holds, which nobody sees.
  case closed
}

/// A refusal to report, with the name of the block in the way if there is one.
struct RefusedInput: Error, Equatable {
  var reason: InputRefusal
  var name: String?
}

struct InputAcknowledgment: Codable {
  enum Status: String, Codable { case applied, refused }
  var sequence: Int
  var status: Status
  var patch: InputPatch?
  var selection: InputSelection?
  var reason: InputRefusal?
  var name: String?
}

struct InputDelivery: Codable {
  enum Kind: String, Codable { case remote, acks, snapshot, state, copied }
  var type: Kind
  var patch: InputPatch?
  var acks: [InputAcknowledgment]?
  var snapshot: InputSnapshot?
  var canUndo: Bool?
  var canRedo: Bool?
  /// What a `copy` event asked for, or that the page has changed since.
  var id: Int?
  var fragment: String?
  var html: String?
  var stale: Bool?

  var patches: [InputPatch] { patch.map { [$0] } ?? acks?.compactMap(\.patch) ?? [] }
}

struct InputEdit: Codable {
  enum Kind: String, Codable {
    case insert, delete, replace, split, joinBackward, joinForward, indent, outdent, toggleTask, toggleCallout, toggleDetails, toggleMark, undo, redo
    case setLink, paste, deleteBlock, moveBlock, setBlockType, insertBlock, insertInline, showLinkAs
    case indentCode, outdentCode, exitCode, formatBlocks
  }
  var type: Kind
  var at: InputPoint?
  var range: InputSelection?
  var text: String?
  var mark: InputMark?
  var href: String?
  var block: String?
  var blockType: String?
  /// Over several blocks: a text block type, "quote", "callout", "indent" or "outdent".
  var format: String?
  var expected: String?
  var inline: String?
  var style: String?
  var direction: String?
  /// What a paste holds with its structure.
  var fragment: String?
  var html: String?

  /// The block of a text insertion, replacement or deletion inside one block: the members a batch holds before its last.
  var textBlock: String? {
    switch type {
    case .insert: return at?.block
    case .delete, .replace: return range.flatMap { $0.from.block == $0.to.block ? $0.from.block : nil }
    default: return nil
    }
  }

  /// The span inside `textBlock` that the edit replaces, and the text it puts there.
  var textSplice: (span: InputSpan, text: String)? {
    guard textBlock != nil else { return nil }
    if type == .insert, let at { return (InputSpan(from: at.offset, to: at.offset), text ?? "") }
    guard let range else { return nil }
    return (InputSpan(from: range.from.offset, to: range.to.offset), type == .delete ? "" : text ?? "")
  }
}

struct NativeBatchMember: Codable {
  var sequence: Int
  var edit: InputEdit
}

struct NativeSelection: Codable {
  var revision: Int
  var selection: InputSelection
  var focused: Bool
}

/// What JavaScript is told of the "@" being typed, or of the key the caret is at (`MentionQuery` in protocol.ts), in points of the view.
struct NativeMention: Codable, Equatable {
  var id: Int
  var query: String
  /// `query` is a key.
  var key: Bool?
  var x: Double
  var top: Double
  var height: Double
  var bottom: Double
}

struct NativeComposition: Codable {
  enum Phase: String, Codable { case begin, update, end }
  var phase: Phase
  var revision: Int
  var target: InputSelection
  var markedLength: Int
}

struct NativeEvent: Codable {
  var type: String
  var revision: Int?
  var edits: [NativeBatchMember]?
  var selectionIntent: NativeSelection?
  var event: NativeComposition?
  var reason: InputRefusal?
  var name: String?
  var sequence: Int?
  var milliseconds: Double?
  var block: String?
  var href: String?
  var offset: Double?
  var mention: NativeMention?
  var key: String?
  var id: Int?
  var range: InputSelection?
  var open: Bool?
  var active: Bool?
}

enum InputFailure: Error { case invalidPatch }

/// Whose change a patch shows: the person's own edits come back with their acknowledgments, everyone else's by themselves.
enum Author { case person, others }

enum SelectionMapping: Equatable {
  case selection, edit(by: Author), composition
  var isEdit: Bool { if case .edit = self { return true } else { return false } }
}


/// Whether an operation is in the way of an edit from one block to a later one. By others, every change to one of these
/// blocks is, wherever in it, and so is a new block between them: the edit would delete what the person never saw. By the
/// person themselves (typing that shows only after they selected), a change between the two ends is, as in one block.
private func conflicts(_ op: InputOperation, across target: InputSelection, before: [InputBlock], by author: Author) -> Bool {
  guard let first = before.firstIndex(where: { $0.ref == target.from.block }),
        let last = before.firstIndex(where: { $0.ref == target.to.block }), first < last else { return true }
  if op.type == .replaceBlocks {
    guard let index = op.index, let count = op.count else { return true }
    return count == 0 ? index > first && index <= last : index <= last && index + count > first
  }
  guard let changed = before.firstIndex(where: { $0.ref == op.block }) else { return true }
  guard (first...last).contains(changed) else { return false }
  if author == .others { return true }
  guard op.type == .replaceRuns, let span = op.range else { return false }
  if changed == first { return span.to > target.from.offset }
  return changed < last || span.from < target.to.offset
}

/// Maps a selection or a request's target through one patch operation. Edit targets whose interior changed, or whose
/// block a structural operation removed or rewrote, map to nil, and so do those over several blocks that it `conflicts` with.
func mapSelection(_ target: InputSelection, through op: InputOperation, before: [InputBlock], next: [InputBlock], mode: SelectionMapping) -> InputSelection? {
  let collapsed = target.from == target.to
  if case .edit(let author) = mode, target.acrossBlocks, conflicts(op, across: target, before: before, by: author) { return nil }
  if op.type == .replaceRuns, let span = op.range, let ref = op.block, let runs = op.runs {
    let inserted = runs.reduce(0) { $0 + $1.text.utf16.count }
    let overlaps = target.from.block == ref && target.to.block == ref && span.overlaps(InputSpan(from: target.from.offset, to: target.to.offset))
    if overlaps && mode.isEdit { return nil }
    var result = target
    if target.from.block == ref { result.from.offset = span.map(target.from.offset, inserted: inserted, after: true) }
    if collapsed || (overlaps && mode == .composition) { return InputSelection(result.from) }
    if target.to.block == ref { result.to.offset = span.map(target.to.offset, inserted: inserted, after: false) }
    return result.from.block == result.to.block && result.from.offset > result.to.offset ? InputSelection(result.from) : result
  }
  guard op.type == .replaceBlocks else { return target }
  func map(_ point: InputPoint) -> InputPoint? {
    if let surviving = next.first(where: { $0.ref == point.block }) {
      let original = before.first(where: { $0.ref == point.block })
      if mode != .selection && (original?.text.sameUTF16(as: surviving.text) != true || original?.kind != surviving.kind || original?.protected != surviving.protected) { return nil }
      var offset = min(point.offset, surviving.text.utf16.count)
      if !surviving.text.scalarBoundary(offset) { offset -= 1 }
      return InputPoint(block: point.block, offset: offset)
    }
    guard mode == .selection, !next.isEmpty else { return nil }
    let replacement = next[min(op.index ?? 0, next.count - 1)]
    return InputPoint(block: replacement.ref, offset: 0)
  }
  guard let from = map(target.from), let to = map(target.to) else { return nil }
  let result = InputSelection(from: from, to: to)
  return DocumentCoordinates(next).range(result) != nil ? result : InputSelection(from)
}

extension String {
  func scalarBoundary(_ offset: Int) -> Bool {
    guard offset >= 0, offset <= utf16.count else { return false }
    if offset == 0 || offset == utf16.count { return true }
    let string = self as NSString
    return !(0xd800...0xdbff).contains(string.character(at: offset - 1)) || !(0xdc00...0xdfff).contains(string.character(at: offset))
  }

  func sameUTF16(as other: String) -> Bool {
    utf16.elementsEqual(other.utf16)
  }
}

/// Display offsets of a projection's blocks. Building it walks the blocks once without joining their text; lookups by
/// offset and by ref do not walk them again, and a patch that only changes text derives the next one without a walk.
final class DocumentCoordinates {
  struct Entry {
    var block: InputBlock
    var range: NSRange
  }

  /// The blocks with their display ranges, made on access.
  struct Entries: RandomAccessCollection {
    fileprivate let blocks: [InputBlock]
    fileprivate let starts: [Int]
    fileprivate let lengths: [Int]
    var startIndex: Int { 0 }
    var endIndex: Int { blocks.count }
    subscript(position: Int) -> Entry { Entry(block: blocks[position], range: NSRange(location: starts[position], length: lengths[position])) }
  }

  /// Block index by ref, built on first use and shared by coordinates whose blocks keep their refs and order.
  private final class RefIndex {
    private let refs: [String]
    lazy var map: [String: Int] = {
      var map: [String: Int] = [:]
      map.reserveCapacity(refs.count)
      for (position, ref) in refs.enumerated() { map[ref] = position }
      return map
    }()

    init(_ refs: [String]) { self.refs = refs }
  }

  let entries: Entries
  let length: Int
  private let refs: RefIndex

  convenience init(_ blocks: [InputBlock]) {
    var starts: [Int] = []
    var lengths: [Int] = []
    starts.reserveCapacity(blocks.count)
    lengths.reserveCapacity(blocks.count)
    var offset = 0
    for block in blocks {
      let size = block.length
      starts.append(offset)
      lengths.append(size)
      offset += size + 1
    }
    self.init(entries: Entries(blocks: blocks, starts: starts, lengths: lengths), refs: RefIndex(blocks.map(\.ref)))
  }

  private init(entries: Entries, refs: RefIndex) {
    self.entries = entries
    self.refs = refs
    length = entries.blocks.isEmpty ? 0 : entries.starts[entries.count - 1] + entries.lengths[entries.count - 1]
  }

  /// The coordinates of blocks that keep these blocks' refs and order, of which only those at `changed` may differ.
  func updating(_ blocks: [InputBlock], changed: [Int]) -> DocumentCoordinates? {
    guard blocks.count == entries.count, changed.allSatisfy({ blocks.indices.contains($0) && blocks[$0].ref == entries.blocks[$0].ref }) else {
      return nil
    }
    var lengths = entries.lengths
    var first = blocks.count
    for position in changed {
      let size = blocks[position].length
      if size != lengths[position] {
        lengths[position] = size
        first = min(first, position)
      }
    }
    var starts = entries.starts
    if first < blocks.count {
      var offset = starts[first]
      for position in first..<blocks.count {
        starts[position] = offset
        offset += lengths[position] + 1
      }
    }
    return DocumentCoordinates(entries: Entries(blocks: blocks, starts: starts, lengths: lengths), refs: refs)
  }

  func index(of ref: String) -> Int? { refs.map[ref] }

  /// The block holding a display offset; an offset on a separator belongs to the block before it.
  func entryIndex(at offset: Int) -> Int? {
    guard !entries.isEmpty, offset >= 0, offset <= length else { return nil }
    var low = 0
    var high = entries.count - 1
    while low < high {
      let middle = (low + high) / 2
      if offset <= entries.starts[middle] + entries.lengths[middle] { high = middle } else { low = middle + 1 }
    }
    return low
  }

  func point(_ offset: Int) -> InputPoint? {
    guard let index = entryIndex(at: offset) else { return nil }
    let entry = entries[index]
    let local = offset - entry.range.location
    guard entry.block.text.scalarBoundary(local) else { return nil }
    return InputPoint(block: entry.block.ref, offset: local)
  }

  func selection(_ range: NSRange) -> InputSelection? {
    guard range.location <= length, range.length <= length - range.location,
          let from = point(range.location), let to = point(NSMaxRange(range)) else { return nil }
    return InputSelection(from: from, to: to)
  }

  func range(_ selection: InputSelection) -> NSRange? {
    guard let from = offset(selection.from), let to = offset(selection.to), from <= to else { return nil }
    return NSRange(location: from, length: to - from)
  }

  /// What a range covers, for the pasteboard: its text with every line break in it, also one at its edge, and atom labels
  /// and card previews in place of U+FFFC. Past the title of a closed toggle it covers what the toggle holds, as on the web.
  /// Nil for none.
  func plainText(_ range: NSRange) -> String? {
    guard range.length > 0, let first = entryIndex(at: range.location), let last = entryIndex(at: NSMaxRange(range)) else { return nil }
    return (first...last).map { index in
      let entry = entries[index]
      let from = max(0, range.location - entry.range.location)
      let to = min(entry.range.length, NSMaxRange(range) - entry.range.location)
      let text = from < to ? entry.block.plainText(from, to) : ""
      guard index < last, entry.block.toggle == .closed, let held = entry.block.preview else { return text }
      return "\(text)\n\(held)"
    }.joined(separator: "\n")
  }

  func offset(_ point: InputPoint) -> Int? {
    guard let index = index(of: point.block) else { return nil }
    let entry = entries[index]
    guard entry.block.text.scalarBoundary(point.offset) else { return nil }
    return entry.range.location + point.offset
  }

  func refuses(_ target: InputSelection, structural: Bool = false) -> InputRefusal? {
    guard let first = index(of: target.from.block),
          let last = index(of: target.to.block),
          first <= last, range(target) != nil else { return .invalidRange }
    for index in first...last {
      let entry = entries[index]
      let from = index == first ? target.from.offset : 0
      let to = index == last ? target.to.offset : entry.range.length
      if entry.block.kind.atom { return .protected }
      if entry.block.protected?.contains(where: { structural || $0.overlaps(InputSpan(from: from, to: to)) }) == true {
        return .protected
      }
    }
    return nil
  }
}

/// Refusal checks against blocks with the same refs, in the same order, as a projection's coordinates: the display, or a
/// batch's scratch copy, which differs from it only in the text of one block. Uses the coordinates' ref index instead
/// of walking the blocks.
struct BlockRefusals {
  let coordinates: DocumentCoordinates
  let blocks: [InputBlock]

  func index(of ref: String) -> Int? {
    guard let index = coordinates.index(of: ref), blocks.indices.contains(index), blocks[index].ref == ref else {
      return blocks.firstIndex { $0.ref == ref }
    }
    return index
  }

  func refuses(_ target: InputSelection, structural: Bool = false) -> InputRefusal? {
    guard let first = index(of: target.from.block), let last = index(of: target.to.block), first <= last,
          blocks[first].text.scalarBoundary(target.from.offset), blocks[last].text.scalarBoundary(target.to.offset),
          first < last || target.from.offset <= target.to.offset else { return .invalidRange }
    for index in first...last {
      let block = blocks[index]
      let from = index == first ? target.from.offset : 0
      let to = index == last ? target.to.offset : block.length
      if block.kind.atom { return .protected }
      if block.protected?.contains(where: { structural || $0.overlaps(InputSpan(from: from, to: to)) }) == true {
        return .protected
      }
    }
    return nil
  }
  /// Why an edit from one block to a later one is refused, and the block in the way: a card, protected content, or a
  /// closed toggle, whose content would go or change with its title. Dividers go with the rest. The model joins what is left
  /// of the first and the last block, so protected content anywhere in those counts; a card does not where the range only
  /// touches its edge. What a closed toggle holds lies behind its title: a range that ends in the title does not reach it.
  func refusal(across target: InputSelection) -> RefusedInput? {
    guard let first = index(of: target.from.block), let last = index(of: target.to.block), first < last,
          blocks[first].text.scalarBoundary(target.from.offset), blocks[last].text.scalarBoundary(target.to.offset) else {
      return RefusedInput(reason: .invalidRange)
    }
    for index in first...last {
      let block = blocks[index]
      let touched = (index == first && target.from.offset == block.length) || (index == last && target.to.offset == 0)
      if block.kind == .card ? !touched : block.protected?.isEmpty == false { return RefusedInput(reason: .protected, name: block.name) }
      if index < last && block.toggle == .closed { return RefusedInput(reason: .closed, name: block.name) }
    }
    return nil
  }
}
