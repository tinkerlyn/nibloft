import Foundation

/// What `DocumentInputView` does around its queue, without UIKit: the display and the selection change only through the
/// deliveries, and each operation of a patch moves the selection and the requests.
struct InputScreen {
  var snapshot: InputSnapshot
  var selection: InputSelection?
  var requests = InputQueue()
  /// The batches and refusals sent to JavaScript.
  var sent: [(revision: Int, edits: [NativeBatchMember])] = []
  var refusals: [RefusedInput] = []
  /// Keys that UIKit hands over while the view sets its selection, with what the view has selected by then. `captured`:
  /// UIKit names the range itself, taken from another moment than the selection.
  var handedOver: [(action: InputAction, selected: InputSelection)] = []
  var captured: InputSelection?
  /// It does so as the view takes the caret an answer names, not as it draws the answer's change.
  var atLanding = false
  /// Seconds, as the view's clock gives them.
  var now = 100.0

  init(_ blocks: [InputBlock]) { snapshot = InputSnapshot(revision: 1, blocks: blocks) }

  var coordinates: DocumentCoordinates { DocumentCoordinates(snapshot.blocks) }

  /// The person selects something: with the keyboard, the finger or a menu.
  mutating func select(_ next: InputSelection) {
    if next != selection { requests.generation += 1 }
    selection = next
  }

  mutating func submit(_ action: InputAction, range: InputSelection? = nil) {
    guard let target = range ?? selection else { return }
    let follows = action != .task && (range == nil || range == selection) && requests.busy
    requests.add(InputRequest(action: action, target: target, generation: requests.generation, received: now, followsCaret: follows,
                              replacement: range != nil && range != selection))
    send()
  }

  /// The link prompt's answer.
  mutating func answer(_ href: String?) {
    requests.answerPrompt(href, now: now)
    send()
  }

  /// Text composed over the selection while these deliveries wait, as `updateMarked` and `finishComposition` do it over
  /// several blocks: the deletion goes as composing begins, the text once it ends.
  mutating func compose(_ text: String, during deliveries: (inout InputScreen) -> [InputDelivery]) throws {
    let target = selection!
    submit(.backward)
    guard requests.busy else { return }
    let waiting = deliveries(&self)
    composing = true
    requests.add(InputRequest(action: .text(text), target: target, generation: requests.generation, received: now, followsCaret: true))
    for delivery in waiting { try deliver(delivery) }
    composing = false
    send()
  }
  private var composing = false
  private var mutating = false

  mutating func send() {
    if composing || mutating { return }
    let (edits, refused) = requests.next(in: snapshot.blocks, coordinates: coordinates, selection: selection, now: now)
    refusals += refused
    if !edits.isEmpty { sent.append((snapshot.revision, edits)) }
  }

  mutating func deliver(_ delivery: InputDelivery) throws {
    requests.beginDelivery(over: selection)
    defer { requests.endDelivery(); send() }
    switch delivery.type {
    case .snapshot:
      guard let snapshot = delivery.snapshot else { return }
      self.snapshot = snapshot
      requests.clear()
      setSelection(selection)
    case .remote: try apply(delivery.patch!, by: .others)
    case .state, .copied: return
    case .acks:
      guard let acks = delivery.acks, requests.awaits(acks) else { return }
      for (index, ack) in acks.enumerated() {
        if let patch = ack.patch { try apply(patch, by: .person) }
        guard let member = requests.pending?[index] else { return }
        if ack.status == .refused {
          if let refusal = requests.settle(ack, at: index, now: now) { refusals.append(refusal) }
        } else if let landing = ack.selection {
          requests.applied(index, landing: landing)
          if member.request.generation == requests.generation { atLanding = false; setSelection(landing) }
        }
      }
      requests.finish()
    }
  }

  private mutating func apply(_ patch: InputPatch, by author: Author) throws {
    guard patch.base == snapshot.revision, patch.revision == patch.base + 1 else { throw InputFailure.invalidPatch }
    var next = snapshot.blocks
    for op in patch.operations {
      let before = next
      try op.apply(to: &next)
      selection = selection.flatMap { mapSelection($0, through: op, before: before, next: next, mode: .selection) }
      requests.rebase(through: op, before: before, next: next, by: author)
    }
    snapshot = InputSnapshot(revision: patch.revision, blocks: next)
    setSelection(selection)
  }

  /// The view sets its selection, and UIKit hands over the keys that waited.
  private mutating func setSelection(_ retained: InputSelection?) {
    mutating = true
    for key in atLanding ? [] : handedOver {
      selection = key.selected
      submit(key.action, range: captured)
    }
    if !atLanding { handedOver = [] }
    mutating = false
    selection = retained
  }
}
