struct ShellAction: Decodable, Equatable {
  let id: String
  let title: String
  var reason: String? = nil
  var destructive: Bool? = nil
  var group: Int? = nil
}

/// Derive inline and VoiceOver actions independently from the full context menu.
struct SidebarActions {
  enum Creation: Equatable {
    case hidden
    case document
    case menu([String])
  }

  let more: [ShellAction]
  let voice: [ShellAction]
  let command: ShellAction?
  let creation: Creation

  init(_ actions: [ShellAction], types: [String], isSection: Bool = false) {
    func creates(_ action: ShellAction) -> Bool { action.id == "new" || action.id == "spaceNew" }
    more = isSection ? [] : actions.filter { !creates($0) }
    voice = actions.filter { $0.reason == nil && $0.id != "open" }
    command = actions.first { creates($0) && $0.reason == nil }
    if command == nil || types.isEmpty { creation = .hidden }
    else if types == ["document"] { creation = .document }
    else { creation = .menu(types) }
  }
}
