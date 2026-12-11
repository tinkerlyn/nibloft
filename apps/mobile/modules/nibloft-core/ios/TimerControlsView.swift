import AVFoundation
import ExpoModulesCore
import UIKit

final class TimerControlsView: ExpoView {
  let onMode = EventDispatcher()
  private let modes = UISegmentedControl()
  private let menu = UIButton(type: .system)
  private var titles: [String] = []
  private var selectedMode = 0
  private var editable = true
  private var modeLabel = ""
  private var menuTitle = ""

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addSubview(modes)
    addSubview(menu)
    modes.addTarget(self, action: #selector(selectMode), for: .valueChanged)
    menu.showsMenuAsPrimaryAction = true
    menu.isPointerInteractionEnabled = true
    menu.titleLabel?.font = .preferredFont(forTextStyle: .body)
    menu.titleLabel?.adjustsFontForContentSizeCategory = true
    menu.titleLabel?.numberOfLines = 0
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: TimerControlsView, _: UITraitCollection) in
      view.updatePresentation()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    modes.frame = bounds
    menu.frame = bounds
  }

  func setModes(_ titles: [String]) {
    self.titles = titles
    modes.removeAllSegments()
    for (index, title) in titles.enumerated() {
      modes.insertSegment(withTitle: title, at: index, animated: false)
    }
    updatePresentation()
  }

  func select(_ index: Int) { selectedMode = index; updatePresentation() }
  func setEditable(_ editable: Bool) { self.editable = editable; updatePresentation() }
  func setModeLabel(_ label: String) { modeLabel = label; updatePresentation() }

  func setMenuTitle(_ title: String) { menuTitle = title; updatePresentation() }

  private func updatePresentation() {
    let category = traitCollection.preferredContentSizeCategory
    let useMenu = [.accessibilityLarge, .accessibilityExtraLarge, .accessibilityExtraExtraLarge, .accessibilityExtraExtraExtraLarge].contains(category)
    modes.isHidden = useMenu
    menu.isHidden = !useMenu
    modes.accessibilityLabel = modeLabel
    modes.selectedSegmentIndex = titles.indices.contains(selectedMode) ? selectedMode : UISegmentedControl.noSegment
    for index in titles.indices { modes.setEnabled(editable || index == selectedMode, forSegmentAt: index) }
    guard titles.indices.contains(selectedMode) else { return }
    menu.setTitle(menuTitle, for: .normal)
    menu.menu = UIMenu(children: titles.enumerated().map { index, text in
      UIAction(title: text, attributes: editable || index == selectedMode ? [] : .disabled, state: index == selectedMode ? .on : .off) { [weak self] _ in
        self?.onMode(["index": index])
      }
    })
  }

  @objc private func selectMode() { onMode(["index": modes.selectedSegmentIndex]) }
}

final class TimerSymbolView: ExpoView {
  private let image = UIImageView()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    image.contentMode = .scaleAspectFit
    isUserInteractionEnabled = false
    addSubview(image)
  }

  override func layoutSubviews() { super.layoutSubviews(); image.frame = bounds }
  func setSymbol(_ symbol: String) { image.image = UIImage(systemName: symbol) }
  func setColor(_ color: UIColor) { image.tintColor = color }
}

final class TimerSheetBar: ExpoView {
  let onDone = EventDispatcher()
  private let bar = UINavigationBar()
  private let item = UINavigationItem()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    bar.items = [item]
    addSubview(bar)
  }

  override func layoutSubviews() { super.layoutSubviews(); bar.frame = bounds }
  func setTitle(_ title: String) { item.title = title }
  func setDone(_ label: String) {
    item.rightBarButtonItem = UIBarButtonItem(title: label, primaryAction: UIAction { [weak self] _ in self?.onDone([:]) })
  }
}

// Two-note completion sound from apps/server/plugins/timer/assets/model.js.
final class TimerChime {
  private var player: AVAudioPlayer?

  func play() {
    do {
      let sampleRate = 22_050
      let length = Int(Double(sampleRate) * 0.87)
      var wav = Data()
      func ascii(_ text: String) { wav.append(contentsOf: text.utf8) }
      func word(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
      func number(_ value: Int) { withUnsafeBytes(of: UInt32(value).littleEndian) { wav.append(contentsOf: $0) } }
      ascii("RIFF")
      number(36 + length * 2)
      ascii("WAVEfmt ")
      number(16)
      word(1)
      word(1)
      number(sampleRate)
      number(sampleRate * 2)
      word(2)
      word(16)
      ascii("data")
      number(length * 2)
      for index in 0..<length {
        let time = Double(index) / Double(sampleRate)
        func note(_ frequency: Double, _ age: Double) -> Double {
          guard age >= 0, age < 0.65 else { return 0 }
          let gain = age < 0.02 ? 0.2 * age / 0.02 : 0.2 * pow(0.005, (age - 0.02) / 0.58)
          return sin(2 * .pi * frequency * age) * gain
        }
        let sample = Int16((note(660, time) + note(880, time - 0.22)) * Double(Int16.max))
        word(UInt16(bitPattern: sample))
      }
      player = try AVAudioPlayer(data: wav)
      player?.play()
    } catch {
      player = nil
    }
  }
}
