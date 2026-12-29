import ExpoModulesCore
import UIKit

/// The system controls React Native has no wrapper for: UISegmentedControl, a UIButton that opens a UIMenu (pull-down
/// or pop-up), UIStepper and UISearchTextField. Each view reports the size UIKit wants through `onIntrinsicSize`, so
/// the React Native wrapper can give it that size and the control keeps its system metrics at every text size.
public final class NibloftControlsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NibloftControls")

    View(ControlsSegmentedView.self) {
      ViewName("SegmentedControl")
      // Not "onChange": React Native's own views have that one, and a debug build refuses the clash.
      Events("onIntrinsicSize", "onChoose")
      Prop("labels") { (view: ControlsSegmentedView, labels: [String]) in view.setLabels(labels) }
      Prop("selectedIndex") { (view: ControlsSegmentedView, index: Int) in view.setSelectedIndex(index) }
      Prop("enabled") { (view: ControlsSegmentedView, enabled: Bool) in view.control.isEnabled = enabled }
      Prop("label") { (view: ControlsSegmentedView, label: String?) in view.control.accessibilityLabel = label }
    }

    View(ControlsMenuButtonView.self) {
      ViewName("MenuButton")
      Events("onIntrinsicSize", "onPick")
      Prop("configuration") { (view: ControlsMenuButtonView, json: String) in view.configure(json) }
      AsyncFunction("focus") { (view: ControlsMenuButtonView) in view.focusButton() }.runOnQueue(.main)
    }

    View(ControlsStepperView.self) {
      ViewName("Stepper")
      Events("onIntrinsicSize", "onStep")
      Prop("value") { (view: ControlsStepperView, value: Double) in view.setValue(value) }
      Prop("minimumValue") { (view: ControlsStepperView, value: Double) in view.stepper.minimumValue = value }
      Prop("maximumValue") { (view: ControlsStepperView, value: Double) in view.stepper.maximumValue = value }
      Prop("stepValue") { (view: ControlsStepperView, value: Double) in view.stepper.stepValue = max(value, .ulpOfOne) }
      Prop("wraps") { (view: ControlsStepperView, value: Bool) in view.stepper.wraps = value }
      Prop("enabled") { (view: ControlsStepperView, value: Bool) in view.stepper.isEnabled = value }
      Prop("label") { (view: ControlsStepperView, value: String?) in view.stepper.accessibilityLabel = value }
      Prop("valueText") { (view: ControlsStepperView, value: String?) in view.stepper.accessibilityValue = value }
    }

    View(ControlsSearchFieldView.self) {
      ViewName("SearchField")
      Events("onIntrinsicSize", "onChangeText", "onSubmit", "onKeyCommand", "onFocusChange")
      Prop("placeholder") { (view: ControlsSearchFieldView, value: String) in view.setPlaceholder(value) }
      Prop("value") { (view: ControlsSearchFieldView, value: String?) in view.setText(value ?? "") }
      Prop("autoFocus") { (view: ControlsSearchFieldView, value: Bool) in view.autoFocus = value }
      Prop("returnKey") { (view: ControlsSearchFieldView, value: String?) in view.setReturnKey(value) }
      Prop("label") { (view: ControlsSearchFieldView, value: String?) in view.field.accessibilityLabel = value }
      AsyncFunction("focus") { (view: ControlsSearchFieldView) in view.focus() }.runOnQueue(.main)
      AsyncFunction("blur") { (view: ControlsSearchFieldView) in view.field.resignFirstResponder() }.runOnQueue(.main)
    }
  }
}

/// Base for a view that hosts one UIKit control: lays it out to fill the React Native frame and reports the control's
/// preferred size whenever its content or the text size changes.
class ControlsHostView: ExpoView {
  // Expo installs handlers by reflecting only the concrete view's stored properties.
  // An inherited dispatcher silently leaves React Native at the fallback size.
  var sizeEvent: EventDispatcher { fatalError("Subclasses supply their onIntrinsicSize dispatcher") }
  private var reported: CGSize = .zero

  var hosted: UIView { fatalError("Subclasses return their control") }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLegibilityWeight.self]) { (view: ControlsHostView, _: UITraitCollection) in
      view.textSizeChanged()
      view.reportSize()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    hosted.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      textSizeChanged()
      reportSize()
    }
  }

  /// Fonts that follow Dynamic Type are set again here.
  func textSizeChanged() {}

  /// The size the control wants; the default asks Auto Layout.
  func preferredSize() -> CGSize {
    hosted.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
  }

  func reportSize() {
    // Events sent before the view is mounted are lost; didMoveToWindow reports again.
    guard window != nil else { return }
    let size = preferredSize()
    let rounded = CGSize(width: ceil(size.width), height: ceil(size.height))
    guard rounded.width > 0, rounded.height > 0, rounded != reported else { return }
    reported = rounded
    sizeEvent(["width": rounded.width, "height": rounded.height])
  }
}

// MARK: - Segmented control

final class ControlsSegmentedView: ControlsHostView {
  let control = UISegmentedControl()
  let onChoose = EventDispatcher()
  private var selected = UISegmentedControl.noSegment

  let onIntrinsicSize = EventDispatcher()
  override var sizeEvent: EventDispatcher { onIntrinsicSize }
  override var hosted: UIView { control }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    control.apportionsSegmentWidthsByContent = true
    control.addTarget(self, action: #selector(changed), for: .valueChanged)
    textSizeChanged()
    addSubview(control)
  }

  override func textSizeChanged() {
    // The system size (13 pt medium), scaled with Dynamic Type like the rest of the screen.
    let font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13, weight: .medium), compatibleWith: traitCollection)
    control.setTitleTextAttributes([.font: font], for: .normal)
    control.setTitleTextAttributes([.font: UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13, weight: .semibold), compatibleWith: traitCollection)], for: .selected)
  }

  override func preferredSize() -> CGSize {
    let intrinsic = control.intrinsicContentSize
    // Allow room for the bold selected title in every segment, including after a locale change.
    let attributes = control.titleTextAttributes(for: .selected)
    let width = (0..<control.numberOfSegments).reduce(CGFloat.zero) { total, index in
      let title = (control.titleForSegment(at: index) ?? "") as NSString
      return total + max(44, ceil(title.size(withAttributes: attributes).width) + 24)
    }
    return CGSize(width: max(intrinsic.width, width), height: intrinsic.height)
  }

  func setLabels(_ labels: [String]) {
    let current = (0..<control.numberOfSegments).map { control.titleForSegment(at: $0) ?? "" }
    guard current != labels else { return }
    control.removeAllSegments()
    for (index, label) in labels.enumerated() {
      control.insertSegment(withTitle: label, at: index, animated: false)
    }
    control.selectedSegmentIndex = selected < labels.count ? selected : UISegmentedControl.noSegment
    reportSize()
  }

  func setSelectedIndex(_ index: Int) {
    selected = index
    if index < control.numberOfSegments, control.selectedSegmentIndex != index {
      control.selectedSegmentIndex = index < 0 ? UISegmentedControl.noSegment : index
    }
  }

  @objc private func changed() {
    let index = control.selectedSegmentIndex
    guard index != UISegmentedControl.noSegment else { return }
    selected = index
    onChoose(["index": index])
  }
}

// MARK: - Menu button

struct ControlsMenuNode: Decodable {
  let type: String
  let id: String?
  let title: String
  let subtitle: String?
  let symbol: String?
  let state: String?
  let destructive: Bool?
  let disabled: Bool?
  let inline: Bool?
  let single: Bool?
  let children: [ControlsMenuNode]?
}

struct ControlsMenuButtonConfiguration: Decodable {
  let title: String?
  let symbol: String?
  let style: String?
  let textStyle: String?
  let label: String?
  let valueText: String?
  let popup: Bool?
  let indicator: Bool?
  let disabled: Bool?
  let menuTitle: String?
  let items: [ControlsMenuNode]
}

final class ControlsMenuButtonView: ControlsHostView {
  let button = UIButton(type: .system)
  let onPick = EventDispatcher()
  private var configuration: ControlsMenuButtonConfiguration?

  let onIntrinsicSize = EventDispatcher()
  override var sizeEvent: EventDispatcher { onIntrinsicSize }
  override var hosted: UIView { button }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.showsMenuAsPrimaryAction = true
    button.isPointerInteractionEnabled = true
    addSubview(button)
  }

  override var preferredFocusEnvironments: [UIFocusEnvironment] { [button] }

  override func preferredSize() -> CGSize { button.intrinsicContentSize }

  override func textSizeChanged() {
    if let configuration { apply(configuration) }
  }

  func focusButton() {
    setNeedsFocusUpdate()
    updateFocusIfNeeded()
    UIAccessibility.post(notification: .layoutChanged, argument: button)
  }

  func configure(_ json: String) {
    guard let value = try? JSONDecoder().decode(ControlsMenuButtonConfiguration.self, from: Data(json.utf8)) else { return }
    configuration = value
    apply(value)
  }

  private func apply(_ c: ControlsMenuButtonConfiguration) {
    var config: UIButton.Configuration
    switch c.style {
    case "plain": config = .plain()
    case "tinted": config = .tinted()
    case "bordered": config = .bordered()
    case "borderedProminent", "filled": config = .filled()
    case "glass": config = .glass()
    case "prominentGlass": config = .prominentGlass()
    default: config = .gray()
    }
    config.cornerStyle = .capsule
    config.buttonSize = .medium
    let textStyle = Self.textStyle(c.textStyle)
    let font = UIFont.preferredFont(forTextStyle: textStyle, compatibleWith: traitCollection)
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var attributes = incoming
      attributes.font = font
      return attributes
    }
    let symbolConfiguration = UIImage.SymbolConfiguration(font: UIFont.preferredFont(forTextStyle: textStyle, compatibleWith: traitCollection), scale: .small)
    if let symbol = c.symbol {
      config.image = UIImage(systemName: symbol, withConfiguration: symbolConfiguration)
      config.imagePadding = 6
    }
    if let indicator = c.indicator {
      // A full-row menu supplies its own indicator next to the wrapping value.
      config.indicator = indicator ? .popup : .none
    }
    if c.popup != true {
      config.title = c.title
      // The task filter can be a user-supplied space name. Its full text is also
      // shown below the toolbar and included in the accessibility label.
      if c.title != nil { config.titleLineBreakMode = .byTruncatingTail }
    }
    button.configuration = config
    button.accessibilityLabel = c.label
    button.accessibilityValue = c.popup == true ? c.items.first { $0.state == "on" }?.title : c.valueText
    button.isEnabled = c.disabled != true
    button.menu = UIMenu(title: c.menuTitle ?? "", children: c.items.map(element))
    button.changesSelectionAsPrimaryAction = c.popup == true
    reportSize()
  }

  private func element(_ node: ControlsMenuNode) -> UIMenuElement {
    let image = node.symbol.flatMap { UIImage(systemName: $0) }
    if node.type == "menu" {
      var options: UIMenu.Options = []
      if node.inline == true { options.insert(.displayInline) }
      if node.single == true { options.insert(.singleSelection) }
      let menu = UIMenu(title: node.title, image: image, options: options, children: (node.children ?? []).map(element))
      menu.subtitle = node.subtitle
      return menu
    }
    var attributes: UIMenuElement.Attributes = []
    if node.destructive == true { attributes.insert(.destructive) }
    if node.disabled == true { attributes.insert(.disabled) }
    let state: UIMenuElement.State = node.state == "on" ? .on : node.state == "mixed" ? .mixed : .off
    let id = node.id ?? node.title
    let action = UIAction(title: node.title, subtitle: node.subtitle, image: image, attributes: attributes, state: state) { [weak self] _ in
      self?.onPick(["id": id])
    }
    return action
  }

  static func textStyle(_ name: String?) -> UIFont.TextStyle {
    switch name {
    case "body": return .body
    case "footnote": return .footnote
    case "callout": return .callout
    case "headline": return .headline
    default: return .subheadline
    }
  }
}

// MARK: - Stepper

final class ControlsStepperView: ControlsHostView {
  let stepper = UIStepper()
  let onStep = EventDispatcher()
  private var value: Double = 0

  let onIntrinsicSize = EventDispatcher()
  override var sizeEvent: EventDispatcher { onIntrinsicSize }
  override var hosted: UIView { stepper }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    stepper.addTarget(self, action: #selector(changed), for: .valueChanged)
    addSubview(stepper)
  }

  override func preferredSize() -> CGSize { stepper.intrinsicContentSize }

  func setValue(_ next: Double) {
    value = next
    if stepper.value != next { stepper.value = next }
  }

  @objc private func changed() {
    value = stepper.value
    onStep(["value": value])
  }
}

// MARK: - Search field

final class ControlsSearchTextField: UISearchTextField {
  var route: (String) -> Void = { _ in }

  override var keyCommands: [UIKeyCommand]? {
    let keys = [
      (UIKeyCommand.inputUpArrow, "previous"),
      (UIKeyCommand.inputDownArrow, "next"),
      (UIKeyCommand.inputEscape, "close"),
    ]
    return (super.keyCommands ?? []) + keys.map { input, command in
      let action = UIKeyCommand(title: "", action: #selector(pressed), input: input, propertyList: command)
      action.wantsPriorityOverSystemBehavior = true
      return action
    }
  }

  @objc private func pressed(_ command: UIKeyCommand) {
    if let value = command.propertyList as? String { route(value) }
  }
}

final class ControlsSearchFieldView: ControlsHostView, UITextFieldDelegate {
  let field = ControlsSearchTextField()
  let onChangeText = EventDispatcher()
  let onSubmit = EventDispatcher()
  let onKeyCommand = EventDispatcher()
  let onFocusChange = EventDispatcher()
  var autoFocus = false
  private var placeholder = ""
  private var focusedOnce = false

  let onIntrinsicSize = EventDispatcher()
  override var sizeEvent: EventDispatcher { onIntrinsicSize }
  override var hosted: UIView { field }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    field.delegate = self
    field.adjustsFontForContentSizeCategory = true
    field.font = .preferredFont(forTextStyle: .body)
    field.returnKeyType = .search
    field.clearButtonMode = .whileEditing
    field.addTarget(self, action: #selector(edited), for: .editingChanged)
    field.route = { [weak self] command in self?.onKeyCommand(["command": command]) }
    addSubview(field)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil, autoFocus, !focusedOnce {
      focusedOnce = true
      focus()
    }
  }

  override func textSizeChanged() { updatePlaceholder() }

  override func preferredSize() -> CGSize {
    // UISearchTextField's own height at this text size; the width follows the React Native layout.
    CGSize(width: max(bounds.width, 1), height: max(36, field.intrinsicContentSize.height))
  }

  func setPlaceholder(_ value: String) {
    placeholder = value
    if field.accessibilityLabel == nil { field.accessibilityLabel = value }
    updatePlaceholder()
  }

  /// Texts sent to JS that it hasn't echoed back yet. Props arrive late when typing outruns JS, so an older echo must not
  /// overwrite newer keystrokes (React Native's TextInput guards the same way with an event counter).
  private var sent: [String] = []

  func setText(_ value: String) {
    if let index = sent.firstIndex(of: value) {
      sent.removeFirst(index + 1)
      return
    }
    sent.removeAll()
    guard field.markedTextRange == nil, field.text != value else { return }
    field.text = value
  }

  private func send(_ text: String) {
    sent.append(text)
    if sent.count > 20 { sent.removeFirst() }
    onChangeText(["text": text])
  }

  func setReturnKey(_ value: String?) {
    field.returnKeyType = value == "done" ? .done : value == "go" ? .go : .search
  }

  private func updatePlaceholder() {
    let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
    field.attributedPlaceholder = NSAttributedString(string: placeholder, attributes: [.font: font, .foregroundColor: UIColor.secondaryLabel])
  }

  func focus() {
    DispatchQueue.main.async { [weak self] in _ = self?.field.becomeFirstResponder() }
  }

  @objc private func edited() {
    if field.markedTextRange == nil { send(field.text ?? "") }
  }

  func textFieldDidBeginEditing(_ textField: UITextField) { onFocusChange(["focused": true]) }
  func textFieldDidEndEditing(_ textField: UITextField) { onFocusChange(["focused": false]) }

  func textFieldShouldClear(_ textField: UITextField) -> Bool {
    DispatchQueue.main.async { [weak self] in self?.send("") }
    return true
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    onSubmit(["text": field.text ?? ""])
    return false
  }
}
