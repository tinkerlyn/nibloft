// One PDF pane driven by file-panes.test.ts. Only the PencilKit projection and host are stand-ins.
// The erase, undo, redo, refusal, refresh and resend paths are the native module's own.
import Foundation

struct Input: Decodable {
  var updates: [InkUpdate]?
  var erase: [Int]?
  var action: String?
}
struct Output: Encodable {
  var items: [InkItem]
  var canUndo: Bool
  var canRedo: Bool
  var commits: [InkCommit]
  var errors: [String]
}

@MainActor final class Pane: InkViewHost {
  let model = InkViewModel()
  var inkBusy = false
  let inkOffScreen = false
  let inkClockMs = 0.0
  let inkUndoDropped = "undoDropped"
  var commits = [InkCommit]()
  var errors = [String]()
  var later = [@MainActor () -> Void]()

  init() {
    model.host = self
    model.requiresSettlement = true
    model.later = { [unowned self] in later.append($0) }
  }
  func inkSend(_ json: String, detached: Bool) { commits.append(try! JSONDecoder().decode(InkCommit.self, from: Data(json.utf8))) }
  func inkResend(_ json: String) { inkSend(json, detached: true) }
  func inkReport(_ error: Error) { errors.append(error.localizedDescription) }
  func inkRefresh() {}
  func inkUndoChanged() {}

  func run(_ input: Input) throws -> Output {
    commits = []
    errors = []
    if let updates = input.updates { model.setUpdate(String(decoding: try JSONEncoder().encode(updates), as: UTF8.self)) }
    if let erase = input.erase {
      let space = InkSpace.pdf(page: 1, space: PDFInkSpace())
      let projection = try model.items.map(space.project)
      var result = projection.flatMap { $0 }
      let partial = input.action == "cut"
      for i in erase.sorted(by: >) {
        if partial {
          result[i].mask = PKStrokeMask(cgPath: 1)
          result[i].maskedPathRanges = [0...0.25, 0.75...1]
        } else { result.remove(at: i) }
      }
      let edits = try space.erase(model.items, projection: projection, result: result, partial: partial)
      // The view refuses a stale erase itself and the page shows the message (StudyInkView reports it).
      do { try model.edit(InkCommit(endedAtMs: 0, kind: .erase, edits: edits)) } catch { errors.append(error.localizedDescription) }
    }
    switch input.action {
    case "undo": model.undo()
    case "redo": model.redo()
    case "detach": model.detach {}
    case "touch": inkBusy = true
    case "cancel": inkBusy = false; model.idle()
    default: break
    }
    while !later.isEmpty { later.removeFirst()() }
    return Output(items: model.items, canUndo: model.canUndo, canRedo: model.canRedo, commits: commits, errors: errors)
  }
}

try MainActor.assumeIsolated {
  let pane = Pane()
  while let line = readLine() {
    let output = try pane.run(JSONDecoder().decode(Input.self, from: Data(line.utf8)))
    FileHandle.standardOutput.write(try JSONEncoder().encode(output) + Data([10]))
  }
}
