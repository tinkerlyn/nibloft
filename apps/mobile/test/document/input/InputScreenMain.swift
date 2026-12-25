// The input without UIKit (`InputScreen`) behind a pipe: one JSON command per line, one JSON answer per line. For
// queue.random.test.ts, which has it edit a real Document.
import Foundation

struct Command: Decodable {
  var time: Double?
  var snapshot: InputSnapshot?
  var select: InputSelection?
  var action: String?
  var text: String?
  /// What a paste holds beside its text.
  var fragment: String?
  var html: String?
  var deliver: InputDelivery?
}
struct Answer: Encodable {
  var revision: Int
  /// The batch this command sent, with the time each of its edits was asked for.
  var edits: [NativeBatchMember]
  var asked: [Double]
  var refusals: [String]
  var selection: InputSelection?
  var busy: Bool
  /// What a copy of the selection puts on the pasteboard.
  var copied: String?
}

var screen = InputScreen([])
while let line = readLine() {
  let command = try JSONDecoder().decode(Command.self, from: Data(line.utf8))
  if let time = command.time { screen.now = time }
  let (sent, refused) = (screen.sent.count, screen.refusals.count)
  if let snapshot = command.snapshot { screen = InputScreen(snapshot.blocks); screen.snapshot = snapshot }
  if let selection = command.select { screen.select(selection) }
  switch command.action {
  case "backward": screen.submit(.backward)
  case "text": screen.submit(.text(command.text ?? ""))
  case "paste":
    let forms = CopiedForms(fragment: command.fragment, html: command.html)
    screen.submit(.paste(command.text ?? "", copied: forms == CopiedForms() ? nil : forms))
  case "undo": screen.submit(.undo)
  case "moveUp": screen.submit(.moveUp)
  case "moveDown": screen.submit(.moveDown)
  case "bold": screen.submit(.mark(.bold))
  case "bullet", "heading1": screen.submit(.blockType(command.action!))
  case "quote": screen.submit(.insertBlock("quote"))
  default: break
  }
  if let delivery = command.deliver { try screen.deliver(delivery) }
  let batch = screen.sent.count > sent ? screen.sent.last : nil
  let answer = Answer(revision: batch?.revision ?? screen.snapshot.revision, edits: batch?.edits ?? [],
                      asked: batch == nil ? [] : (screen.requests.pending ?? []).map(\.request.received),
                      refusals: screen.refusals.dropFirst(refused).map(\.reason.rawValue), selection: screen.selection, busy: screen.requests.busy,
                      copied: screen.selection.flatMap(screen.coordinates.range).flatMap(screen.coordinates.plainText))
  // Node reads lines, and U+2028, the line break in a block, ends one for it.
  print(String(decoding: try JSONEncoder().encode(answer), as: UTF8.self).replacingOccurrences(of: "\u{2028}", with: "\\u2028"))
  fflush(stdout)
}
