struct ShellAction: Decodable, Equatable {
  let id: String
  let title: String
  var reason: String? = nil
  var destructive: Bool? = nil
  var group: Int? = nil
}

/// Split the touch controls without changing the full long-press or swipe menu.
struct SidebarActions {
  enum Creation: Equatable {
    case hidden
    case document
    case menu([String])
  }

  let more: [ShellAction]
  let command: ShellAction?
  let creation: Creation

  init(_ actions: [ShellAction], types: [String]) {
    func creates(_ action: ShellAction) -> Bool { action.id == "new" || action.id == "spaceNew" }
    more = actions.filter { !creates($0) }
    command = actions.first { creates($0) && $0.reason == nil }
    if command == nil || types.isEmpty { creation = .hidden }
    else if types == ["document"] { creation = .document }
    else { creation = .menu(types) }
  }
}
