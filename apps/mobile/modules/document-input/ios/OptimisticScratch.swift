import Foundation

/// A batch's scratch copy of the one block its text members edit, with the batch's earlier members applied.
///
/// Swift computes each member's target against it: where the caret lands after the keys before it, which grapheme a
/// backspace removes, where a captured range moved to. It is never drawn; the text view shows an edit only after
/// JavaScript acknowledges it. This is the seam for optimistic display: drawing this copy would show the keys before
/// their acknowledgment.
struct OptimisticScratch {
  /// The displayed blocks with the scratch block in place of the displayed one.
  private(set) var blocks: [InputBlock]
  let ref: String
  private let index: Int
  /// The splices the earlier members made, as the patch operations JavaScript is expected to answer with.
  private(set) var operations: [(op: InputOperation, before: [InputBlock], next: [InputBlock])] = []
  /// For each UTF-16 unit of the scratch text, the batch member that inserted it.
  private var owners: [Int?]

  init?(_ displayed: [InputBlock], ref: String) {
    guard let index = displayed.firstIndex(where: { $0.ref == ref }), !displayed[index].kind.atom else { return nil }
    blocks = displayed
    self.ref = ref
    self.index = index
    owners = Array(repeating: nil, count: displayed[index].text.utf16.count)
  }

  var block: InputBlock { blocks[index] }

  /// The earlier members whose inserted text lies inside the span.
  func dependencies(_ span: InputSpan) -> Set<Int> {
    guard span.from < span.to, span.to <= owners.count else { return [] }
    return Set(owners[span.from..<span.to].compactMap { $0 })
  }

  /// A target captured against the displayed text, moved past the earlier members. Nil when one changed its interior.
  func map(_ target: InputSelection, mode: SelectionMapping) -> InputSelection? {
    var result: InputSelection? = target
    for step in operations {
      result = result.flatMap { mapSelection($0, through: step.op, before: step.before, next: step.next, mode: mode) }
    }
    return result
  }

  /// Applies a member's splice, keeping the block's runs and shifting its protected spans as the model would.
  mutating func apply(_ span: InputSpan, text: String, member: Int) throws {
    let inserted = text.utf16.count
    let difference = inserted - (span.to - span.from)
    let protected = block.protected?.map { $0.from >= span.to ? InputSpan(from: $0.from + difference, to: $0.to + difference) : $0 }
    let op = InputOperation(type: .replaceRuns, block: ref, range: span, runs: text.isEmpty ? [] : [InputRun(text: text, marks: nil)], protected: protected)
    let before = blocks
    try op.apply(to: &blocks)
    operations.append((op, before, blocks))
    owners.replaceSubrange(span.from..<span.to, with: Array(repeating: member, count: inserted))
  }
}
