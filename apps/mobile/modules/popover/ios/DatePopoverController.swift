import UIKit

/// An inline calendar like Calendar and Reminders. Every change is sent at once; there is no Save.
/// Dates and times are calendar components in UTC, so a wall time in a DST gap round-trips unchanged.
final class DatePopoverController: PopoverContentController {
  private var draft: DateDraftValue
  private var labels: DateLabels
  private let language: String
  private let mondayFirst: Bool
  private let dayOnly: Bool
  private let noEnd: Bool
  private var editingEnd = false

  private let utc = TimeZone(secondsFromGMT: 0)!
  private let dayFormatter = DateFormatter()
  private let timeFormatter = DateFormatter()
  private let stack = UIStackView()
  private let segments = UISegmentedControl()
  private let calendarPicker = UIDatePicker()
  private let timeRow = UIStackView()
  private let timeLabel = UILabel()
  private let timePicker = UIDatePicker()
  private let endRow = UIStackView()
  private let endLabel = UILabel()
  private let endSwitch = UISwitch()
  private let includeRow = UIStackView()
  private let includeLabel = UILabel()
  private let includeSwitch = UISwitch()
  private let buttons = UIStackView()
  private let clearButton = UIButton(configuration: .plain())
  private let todayButton = UIButton(configuration: .plain())

  init(_ configuration: PopoverConfiguration) {
    let date = configuration.date!
    draft = date.draft
    labels = date.labels
    language = date.language
    mondayFirst = date.mondayFirst
    dayOnly = date.dayOnly == true
    noEnd = date.noEnd == true
    super.init(nibName: nil, bundle: nil)
    for formatter in [dayFormatter, timeFormatter] {
      formatter.locale = Locale(identifier: "en_US_POSIX")
      formatter.timeZone = utc
      formatter.calendar = Calendar(identifier: .gregorian)
      formatter.isLenient = false
    }
    dayFormatter.dateFormat = "yyyy-MM-dd"
    timeFormatter.dateFormat = "HH:mm"
  }

  required init?(coder: NSCoder) { nil }

  override func viewDidLoad() {
    super.viewDidLoad()
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = utc
    calendar.firstWeekday = mondayFirst ? 2 : 1
    let prefers12Hours = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current)?.contains("a") == true

    calendarPicker.datePickerMode = .date
    calendarPicker.preferredDatePickerStyle = .inline
    calendarPicker.locale = Locale(identifier: language)
    calendarPicker.calendar = calendar
    calendarPicker.timeZone = utc
    calendarPicker.addTarget(self, action: #selector(pickedDay), for: .valueChanged)

    timePicker.datePickerMode = .time
    timePicker.preferredDatePickerStyle = .compact
    timePicker.locale = Locale(identifier: "\(language)-u-hc-\(prefers12Hours ? "h12" : "h23")")
    timePicker.calendar = calendar
    timePicker.timeZone = utc
    timePicker.addTarget(self, action: #selector(pickedTime), for: .valueChanged)

    segments.addTarget(self, action: #selector(switchedPart), for: .valueChanged)
    endSwitch.addTarget(self, action: #selector(toggledEnd), for: .valueChanged)
    includeSwitch.addTarget(self, action: #selector(toggledTime), for: .valueChanged)

    for (row, label, control) in [(timeRow, timeLabel, timePicker as UIView), (endRow, endLabel, endSwitch), (includeRow, includeLabel, includeSwitch)] {
      label.font = .preferredFont(forTextStyle: .body)
      label.adjustsFontForContentSizeCategory = true
      label.numberOfLines = 0
      row.axis = .horizontal
      row.alignment = .center
      row.spacing = 12
      row.addArrangedSubview(label)
      row.addArrangedSubview(control)
      control.setContentHuggingPriority(.required, for: .horizontal)
      control.setContentCompressionResistancePriority(.required, for: .horizontal)
      row.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    }

    var clear = UIButton.Configuration.plain()
    clear.baseForegroundColor = .systemRed
    clear.contentInsets = .zero
    clearButton.configuration = clear
    clearButton.addAction(UIAction { [weak self] _ in self?.clear() }, for: .primaryActionTriggered)
    var today = UIButton.Configuration.plain()
    today.contentInsets = .zero
    todayButton.configuration = today
    todayButton.addAction(UIAction { [weak self] _ in self?.pickToday() }, for: .primaryActionTriggered)
    buttons.axis = .horizontal
    buttons.distribution = .equalSpacing
    buttons.addArrangedSubview(clearButton)
    buttons.addArrangedSubview(todayButton)
    buttons.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true

    stack.axis = .vertical
    stack.spacing = 8
    stack.isLayoutMarginsRelativeArrangement = true
    stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 16)
    stack.translatesAutoresizingMaskIntoConstraints = false
    let items: [UIView] = dayOnly
      ? [calendarPicker]
      : noEnd
        ? [calendarPicker, timeRow, separator(), includeRow, separator(), buttons]
        : [segments, calendarPicker, timeRow, separator(), endRow, includeRow, separator(), buttons]
    for item in items {
      stack.addArrangedSubview(item)
    }
    view.addSubview(stack)
    // Keep the calendar whole while the popover grows to a new height, for example when the time row appears.
    calendarPicker.setContentCompressionResistancePriority(.required, for: .vertical)
    let bottom = stack.bottomAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.bottomAnchor)
    bottom.priority = .defaultHigh
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      bottom
    ])
    editingEnd = false
    refresh()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    if navigationController != nil { view.backgroundColor = .systemGroupedBackground }
  }

  override func update(_ configuration: PopoverConfiguration) {
    guard let date = configuration.date else { return }
    labels = date.labels
    if isViewLoaded { refresh() }
  }

  private func separator() -> UIView {
    let line = UIView()
    line.backgroundColor = .separator
    line.heightAnchor.constraint(equalToConstant: 1 / max(1, UIScreen.main.scale)).isActive = true
    return line
  }

  private func shortDay(_ day: String) -> String {
    guard let date = dayFormatter.date(from: day) else { return "–" }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: language)
    formatter.timeZone = utc
    formatter.setLocalizedDateFormatFromTemplate("MMMd")
    return formatter.string(from: date)
  }

  private var today: String { todayFormatter().string(from: Date()) }

  private func todayFormatter() -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = .current
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter
  }

  private func refresh() {
    segments.removeAllSegments()
    segments.insertSegment(withTitle: labels.start + " · " + shortDay(draft.start), at: 0, animated: false)
    segments.insertSegment(withTitle: labels.end + " · " + shortDay(draft.end.isEmpty ? draft.start : draft.end), at: 1, animated: false)
    segments.selectedSegmentIndex = editingEnd ? 1 : 0
    segments.isHidden = !draft.hasEnd

    let day = editingEnd ? draft.end : draft.start
    calendarPicker.accessibilityLabel = draft.hasEnd ? (editingEnd ? labels.end : labels.start) : labels.date
    if let date = dayFormatter.date(from: day) ?? dayFormatter.date(from: draft.start) ?? dayFormatter.date(from: today) {
      if calendarPicker.date != date { calendarPicker.setDate(date, animated: false) }
    }

    let time = editingEnd ? draft.endTime : draft.startTime
    let timeTitle = draft.hasEnd ? (editingEnd ? labels.endTime : labels.startTime) : labels.time
    timeLabel.text = timeTitle
    timePicker.accessibilityLabel = timeTitle
    if let date = timeFormatter.date(from: time.isEmpty ? "09:00" : time), timePicker.date != date {
      timePicker.setDate(date, animated: false)
    }
    timeRow.isHidden = !draft.withTime

    endLabel.text = labels.endDate
    endSwitch.isOn = draft.hasEnd
    endSwitch.accessibilityLabel = labels.endDate
    includeLabel.text = labels.includeTime
    includeSwitch.isOn = draft.withTime
    includeSwitch.accessibilityLabel = labels.includeTime

    clearButton.configuration?.title = labels.clear
    clearButton.isEnabled = !draft.start.isEmpty
    todayButton.configuration?.title = labels.today
    todayButton.isHidden = !draft.start.isEmpty

    preferredContentSize = fittedSize(width: 340, maxHeight: 720)
  }

  private func join(_ day: String, _ time: String) -> String {
    draft.withTime && !time.isEmpty ? day + "T" + time : day
  }

  /// The end never precedes the start, as on the web.
  private func clamp() {
    guard draft.hasEnd, !draft.start.isEmpty, !draft.end.isEmpty else { return }
    if join(draft.end, draft.endTime) < join(draft.start, draft.startTime) {
      draft.end = draft.start
      draft.endTime = draft.startTime
    }
  }

  private func emit() {
    clamp()
    send?([
      "type": "date",
      "start": draft.start,
      "startTime": draft.startTime,
      "end": draft.end,
      "endTime": draft.endTime,
      "hasEnd": draft.hasEnd,
      "withTime": draft.withTime
    ])
    refresh()
  }

  @objc private func pickedDay() {
    let day = dayFormatter.string(from: calendarPicker.date)
    if editingEnd {
      draft.end = day
      if draft.start.isEmpty { draft.start = day }
    } else {
      draft.start = day
      if draft.hasEnd && draft.end.isEmpty { draft.end = day }
    }
    emit()
    if dayOnly { finish?() }
  }

  @objc private func pickedTime() {
    let time = timeFormatter.string(from: timePicker.date)
    if draft.start.isEmpty { draft.start = today }
    if editingEnd {
      draft.endTime = time
      if draft.end.isEmpty { draft.end = draft.start }
    } else {
      draft.startTime = time
    }
    emit()
  }

  @objc private func switchedPart() {
    editingEnd = segments.selectedSegmentIndex == 1
    refresh()
  }

  @objc private func toggledEnd() {
    draft.hasEnd = endSwitch.isOn
    if draft.hasEnd {
      if draft.end.isEmpty { draft.end = draft.start }
      if draft.endTime.isEmpty { draft.endTime = draft.startTime }
    }
    editingEnd = draft.hasEnd
    emit()
  }

  @objc private func toggledTime() {
    draft.withTime = includeSwitch.isOn
    if draft.withTime {
      if draft.startTime.isEmpty { draft.startTime = "09:00" }
      if draft.hasEnd && draft.endTime.isEmpty { draft.endTime = draft.startTime }
    }
    emit()
  }

  private func pickToday() {
    draft.start = today
    if draft.hasEnd && draft.end.isEmpty { draft.end = draft.start }
    emit()
  }

  private func clear() {
    draft = DateDraftValue(start: "", startTime: "", end: "", endTime: "", hasEnd: false, withTime: draft.withTime)
    editingEnd = false
    emit()
    finish?()
  }
}
