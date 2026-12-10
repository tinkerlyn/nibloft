@main
enum SidebarKeyboardCheck {
  static func main() {
    let arrows = ["↑", "↓", "←", "→"]
    let arrowsAndText = arrows + ["\r", " "]
    let inactive = SidebarKeyboard.navigationCommands(editing: false, arrows: arrows) { $0 }
    precondition(inactive == arrowsAndText, "Sidebar navigation must include the arrows, Return and Space")
    let editing = SidebarKeyboard.navigationCommands(editing: true, arrows: arrows) { $0 }
    precondition(editing == nil, "The rename editor must receive the arrows, Return and Space")
    print("Sidebar keyboard commands are withheld during inline rename")
  }
}
