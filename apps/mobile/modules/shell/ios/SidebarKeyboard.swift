enum SidebarKeyboard {
  static func navigationCommands<Command>(
    editing: Bool,
    arrows: [String],
    make: (String) -> Command
  ) -> [Command]? {
    guard !editing else { return nil }
    return (arrows + ["\r", " "]).map(make)
  }
}
