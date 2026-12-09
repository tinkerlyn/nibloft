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

struct InputRun: Codable, Equatable {
  var text: String
  var marks: [InputMark]?
}

enum BlockKind: String, Codable {
  case paragraph, heading1, heading2, heading3, bullet, ordered, task, quote, divider, opaque
  var atom: Bool { self == .opaque || self == .divider }
  var list: Bool { self == .bullet || self == .ordered || self == .task }
}

struct InputBlockStyle: Codable, Equatable {
  var kind: BlockKind
  var depth: Int?
  var checked: Bool?
  var number: Int?
  var label: String?
}

struct InputBlock: Codable, Equatable {
  var ref: String
  var kind: BlockKind
  var depth: Int?
  var checked: Bool?
  var number: Int?
  var label: String?
  var runs: [InputRun]
  var protected: [InputSpan]?

  var text: String { kind.atom ? "\u{fffc}" : runs.map(\.text).joined() }

  mutating func setStyle(_ style: InputBlockStyle) {
    kind = style.kind
    depth = style.depth
    checked = style.checked
    number = style.number
    label = style.label
  }

  func slice(_ from: Int, _ to: Int) -> [InputRun] {
    var offset = 0
    return runs.compactMap { run in
      let length = run.text.utf16.count
      let start = max(0, from - offset)
      let end = min(length, to - offset)
      offset += length
      guard start < end else { return nil }
      return InputRun(text: (run.text as NSString).substring(with: NSRange(location: start, length: end - start)), marks: run.marks)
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
}

struct InputAcknowledgment: Codable {
  enum Status: String, Codable { case applied, refused }
  var sequence: Int
  var status: Status
  var patch: InputPatch?
  var selection: InputSelection?
  var reason: InputRefusal?
}

struct InputDelivery: Codable {
  enum Kind: String, Codable { case remote, ack, snapshot }
  var type: Kind
  var patch: InputPatch?
  var ack: InputAcknowledgment?
  var snapshot: InputSnapshot?
}

struct InputEdit: Codable {
  enum Kind: String, Codable {
    case insert, delete, replace, split, joinBackward, joinForward, indent, outdent, toggleTask, toggleMark, undo, redo
  }
  var type: Kind
  var at: InputPoint?
  var range: InputSelection?
  var text: String?
  var mark: InputMark?
}

struct NativeIntent: Codable {
  var revision: Int
  var sequence: Int
  var edit: InputEdit
}

struct NativeSelection: Codable {
  var revision: Int
  var selection: InputSelection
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
  var intent: NativeIntent?
  var selectionIntent: NativeSelection?
  var event: NativeComposition?
  var reason: InputRefusal?
  var sequence: Int?
  var milliseconds: Double?
}

enum InputFailure: Error { case invalidPatch }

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

struct DocumentCoordinates {
  struct Entry {
    var block: InputBlock
    var range: NSRange
  }

  let entries: [Entry]
  let length: Int

  init(_ blocks: [InputBlock]) {
    var offset = 0
    entries = blocks.map { block in
      let size = block.text.utf16.count
      let entry = Entry(block: block, range: NSRange(location: offset, length: size))
      offset += size + 1
      return entry
    }
    length = max(0, offset - 1)
  }

  func point(_ offset: Int) -> InputPoint? {
    guard offset >= 0, offset <= length,
          let entry = entries.first(where: { offset <= NSMaxRange($0.range) }) else { return nil }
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

  func offset(_ point: InputPoint) -> Int? {
    guard let entry = entries.first(where: { $0.block.ref == point.block }),
          entry.block.text.scalarBoundary(point.offset) else { return nil }
    return entry.range.location + point.offset
  }

  func refuses(_ target: InputSelection, structural: Bool = false) -> InputRefusal? {
    guard let first = entries.firstIndex(where: { $0.block.ref == target.from.block }),
          let last = entries.firstIndex(where: { $0.block.ref == target.to.block }),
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
