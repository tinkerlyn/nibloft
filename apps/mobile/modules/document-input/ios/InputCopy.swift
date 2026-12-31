import UIKit
import UniformTypeIdentifiers

/// The pasteboard. A copy puts its text there at once, and asks JavaScript for the same with its structure, which goes
/// there beside it: for this app, and as HTML for the web's editor and other apps. A paste takes along what a Nibloft
/// editor copied; which of it is content is JavaScript's to say, as any app can write to a pasteboard.
extension DocumentInputView {
  /// This app's own form of what was copied (`Copied` in the document model), as JSON.
  static let fragmentType = "com.nibloft.document-fragment"
  static let htmlType = "public.html"
  /// The same HTML as Safari takes it. iOS makes rich text of any HTML, and Safari reads that before the HTML itself: it
  /// has no quotes, to-dos or mentions. A web archive it reads before both.
  static let archiveType = "com.apple.webarchive"
  static let textType = "public.utf8-plain-text"
  /// Which copy it is, beside its text until the structure is there. The pasteboard's change count cannot tell: iOS
  /// raises it by itself a moment after a copy.
  static let copyType = "com.nibloft.document-copy"
  /// The most UTF-8 bytes of either form that a paste takes along, as JavaScript reads no more.
  static let formLimit = InputQueue.formLimit

  /// Whether the text of the range is on the pasteboard now.
  @discardableResult func copy(_ range: NSRange) -> Bool {
    guard let text = coordinates.plainText(range), let selection = coordinates.selection(range) else { return false }
    let copy = CopiedText(id: Int.random(in: 1...(1 << 52)), text: text)
    let count = pasteboard.changeCount
    pasteboard.setItems([[Self.textType: text, Self.copyType: copy.mark]])
    guard pasteboard.changeCount != count else { return false }
    copied = copy
    askForStructure(of: selection)
    return true
  }

  private func askForStructure(of selection: InputSelection) {
    copied?.asked += 1
    emit(NativeEvent(type: "copy", revision: projection.revision, id: copied?.id, range: selection))
  }

  func addStructure(_ delivery: InputDelivery) {
    // Whatever else was copied since stays.
    guard let copy = copied, delivery.id == copy.id, holds(copy) else { return }
    if delivery.stale == true {
      // The page had changed before the question arrived. It is asked again while the same is still selected.
      guard copy.asked < 3, let selection, coordinates.plainText(input.selectedRange) == copy.text else { return }
      return askForStructure(of: selection)
    }
    copied = nil
    var forms: [String: Any] = [:]
    if let fragment = delivery.fragment { forms[Self.fragmentType] = Data(fragment.utf8) }
    // Without a charset, HTML is read as another one than UTF-8 by some apps.
    if let html = delivery.html {
      let html = Data(("<meta charset=\"utf-8\">" + html).utf8)
      forms[Self.htmlType] = html
      forms[Self.archiveType] = webArchive(html)
    }
    guard !forms.isEmpty else { return }
    forms[Self.textType] = copy.text
    pasteboard.setItems([forms])
  }

  private func webArchive(_ html: Data) -> Data? {
    let page: [String: Any] = [
      "WebResourceData": html, "WebResourceMIMEType": "text/html", "WebResourceTextEncodingName": "UTF-8",
      "WebResourceURL": "about:blank", "WebResourceFrameName": "",
    ]
    return try? PropertyListSerialization.data(fromPropertyList: ["WebMainResource": page], format: .binary, options: 0)
  }

  /// Asked for by its type first: iOS may ask the person before an app reads what another one copied.
  private func holds(_ copy: CopiedText) -> Bool {
    pasteboard.contains(pasteboardTypes: [Self.copyType]) && pasteboard.data(forPasteboardType: Self.copyType) == copy.mark
  }

  /// Pastes in place of the selection: with its structure what a Nibloft editor copied, and as plain text anything else.
  /// Files alone are on the pasteboard. Not where there is a text, too: a picture of the copied cells or words comes along with
  /// them. The text can also be the names of the files.
  var pastesFiles: Bool {
    guard takesFiles else { return false }
    let files = pasteboard.itemProviders.filter(Self.isFile)
    guard !files.isEmpty, pasteboard.hasStrings else { return !files.isEmpty }
    let names = files.compactMap(\.suggestedName)
    let lines = (pasteboard.string ?? "").split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    return lines.allSatisfy { line in names.contains { $0 == line || ($0 as NSString).deletingPathExtension == (line as NSString).deletingPathExtension } }
  }

  private static func isFile(_ provider: NSItemProvider) -> Bool {
    let types = provider.registeredTypeIdentifiers.compactMap(UTType.init).filter { $0.conforms(to: .data) }
    return types.contains { $0.conforms(to: .image) || $0.conforms(to: .movie) } ||
      (provider.suggestedName != nil && types.contains { !$0.conforms(to: .text) && !$0.conforms(to: .url) })
  }

  func paste(withStructure: Bool) {
    if pastesFiles { emit(NativeEvent(type: "pasteFiles")); return }
    guard let text = pasteboard.string else { return }
    submit(.paste(text, copied: withStructure ? copiedForms() : nil))
  }

  private func copiedForms() -> CopiedForms? {
    func form(_ type: String) -> String? {
      guard let data = pasteboard.data(forPasteboardType: type), data.count <= Self.formLimit else { return nil }
      return String(data: data, encoding: .utf8)
    }
    // The web's editor marks what it copied. Other HTML is not read.
    let forms = CopiedForms(fragment: form(Self.fragmentType), html: form(Self.htmlType).flatMap { $0.contains("data-pm-slice") ? $0 : nil })
    return forms == CopiedForms() ? nil : forms
  }
}

/// What was copied last, until its structure is on the pasteboard too. `id`: a random number that JavaScript can hold.
struct CopiedText {
  let id: Int
  let text: String
  var asked = 0
  var mark: Data { Data(String(id).utf8) }
}
