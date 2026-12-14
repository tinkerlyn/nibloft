import ExpoModulesCore
import UIKit

public final class NibloftPopoverModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftPopover")

    View(PopoverAnchorView.self) {
      ViewName("Anchor")
      Events("onPopoverEvent", "onDismiss", "onMenuAction")
      Prop("configuration") { (view: PopoverAnchorView, value: String?) in view.setConfiguration(value) }
      Prop("open") { (view: PopoverAnchorView, value: Bool) in view.setOpen(value) }
      Prop("menu") { (view: PopoverAnchorView, value: String?) in view.setMenu(value) }
      OnViewDidUpdateProps { (view: PopoverAnchorView) in view.sync() }
    }

    View(MenuButtonView.self) {
      ViewName("MenuButton")
      Events("onMenuAction")
      Prop("menu") { (view: MenuButtonView, value: String) in view.setMenu(value) }
      Prop("symbol") { (view: MenuButtonView, value: String) in view.setSymbol(value) }
      Prop("label") { (view: MenuButtonView, value: String) in view.setLabel(value) }
      Prop("color") { (view: MenuButtonView, value: UIColor) in view.setColor(value) }
      Prop("title") { (view: MenuButtonView, value: String?) in view.setTitle(value ?? "") }
    }

    View(SegmentedView.self) {
      ViewName("Segmented")
      Events("onSelect", "onContentWidth")
      Prop("items") { (view: SegmentedView, value: String) in view.setItems(value) }
      Prop("selected") { (view: SegmentedView, value: String) in view.setSelected(value) }
    }

    View(CheckboxView.self) {
      ViewName("Checkbox")
      Prop("checked") { (view: CheckboxView, value: Bool) in view.setChecked(value) }
      Prop("color") { (view: CheckboxView, value: UIColor) in view.setColor(value) }
      Prop("uncheckedColor") { (view: CheckboxView, value: UIColor) in view.setUncheckedColor(value) }
    }
  }
}
