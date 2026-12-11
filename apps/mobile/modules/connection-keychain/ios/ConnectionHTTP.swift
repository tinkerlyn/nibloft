import Foundation
import Network

final class ConnectionHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private final class Transfer {
    let id: String
    let limit: Int
    let binary: Bool
    let complete: @Sendable ([String: Any]) -> Void
    var body = Data()
    var archive: OperatorBackup?
    var streaming = false
    var sent = false
    var lastPercent = -1
    var progress: (@Sendable (Int) -> Void)?
    var deadline: DispatchWorkItem?
    var idle: DispatchSourceTimer?

    init(id: String, limit: Int, binary: Bool, complete: @escaping @Sendable ([String: Any]) -> Void) {
      self.id = id
      self.limit = limit
      self.binary = binary
      self.complete = complete
    }
  }

  private let queue = DispatchQueue(label: "dev.nibloft.connection.http")
  private var transfers: [Int: Transfer] = [:]
  private var tasks: [String: URLSessionDataTask] = [:]
  private lazy var session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.httpCookieAcceptPolicy = .never
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.waitsForConnectivity = false
    configuration.timeoutIntervalForResource = OperatorBackup.totalTimeout
    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    return URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
  }()

  func start(id: String, request: URLRequest, limit: Int, binary: Bool = false,
             upload: URL? = nil, archive: OperatorBackup? = nil, progress: (@Sendable (Int) -> Void)? = nil, complete: @escaping @Sendable ([String: Any]) -> Void) {
    queue.async {
      let task = upload.map { self.session.uploadTask(with: request, fromFile: $0) } ?? self.session.dataTask(with: request)
      let transfer = Transfer(id: id, limit: limit, binary: binary, complete: complete)
      transfer.progress = progress
      transfer.archive = archive
      self.transfers[task.taskIdentifier] = transfer
      self.tasks[id] = task
      let deadline = DispatchWorkItem { [weak self, weak task] in
        guard let self, let task else { return }
        self.finish(task, with: ["error": "timeout", "delivery": "unknown"])
        task.cancel()
      }
      transfer.deadline = deadline
      self.queue.asyncAfter(deadline: .now() + request.timeoutInterval, execute: deadline)
      if archive != nil {
        let idle = DispatchSource.makeTimerSource(queue: self.queue)
        idle.setEventHandler { [weak self, weak task] in
          guard let self, let task else { return }
          self.finish(task, with: ["error": "timeout", "delivery": "unknown"])
          task.cancel()
        }
        transfer.idle = idle
        self.noteActivity(transfer)
        idle.resume()
      }
      task.resume()
    }
  }

  func cancel(_ id: String) {
    queue.async { self.tasks[id]?.cancel() }
  }

  func shutdown() {
    queue.async { self.session.invalidateAndCancel() }
  }

  private func finish(_ task: URLSessionTask, with result: [String: Any]) {
    guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
    tasks.removeValue(forKey: transfer.id)
    transfer.deadline?.cancel()
    transfer.idle?.cancel()
    let exported = (result["status"] as? Int) == 200 && transfer.streaming && result["error"] == nil
    transfer.archive?.close(keep: exported)
    transfer.complete(result)
  }

  private func noteActivity(_ transfer: Transfer) {
    transfer.idle?.schedule(deadline: .now() + OperatorBackup.idleTimeout)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let transfer = transfers[dataTask.taskIdentifier] else { completionHandler(.cancel); return }
    noteActivity(transfer)
    transfer.sent = true
    let http = response as? HTTPURLResponse
    if let archive = transfer.archive, http?.statusCode == 200 {
      let mime = http?.value(forHTTPHeaderField: "Content-Type")?.split(separator: ";").first?.lowercased()
      let declaredLength = http?.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init) ?? -1
      let problem = mime == "application/zip" ? archive.open(expectedLength: max(declaredLength, response.expectedContentLength)) : "malformed"
      if let problem {
        finish(dataTask, with: ["error": problem, "delivery": "unknown"])
        completionHandler(.cancel)
        return
      }
      transfer.streaming = true
      completionHandler(.allow)
      return
    }
    let declaredLength = http?.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init) ?? -1
    let allowsBody = dataTask.originalRequest?.httpMethod != "HEAD" && http?.statusCode != 204 && http?.statusCode != 304
    if allowsBody && max(declaredLength, response.expectedContentLength) > Int64(transfer.limit) {
      finish(dataTask, with: ["error": "response_too_large"])
      completionHandler(.cancel)
    } else {
      completionHandler(.allow)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let transfer = transfers[dataTask.taskIdentifier] else { return }
    noteActivity(transfer)
    if transfer.streaming, let archive = transfer.archive {
      if let problem = archive.append(data) {
        finish(dataTask, with: ["error": problem, "delivery": "unknown"])
        dataTask.cancel()
      }
      return
    }
    guard data.count <= transfer.limit - transfer.body.count else {
      finish(dataTask, with: ["error": "response_too_large"])
      dataTask.cancel()
      return
    }
    transfer.body.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    guard let transfer = transfers[task.taskIdentifier], totalBytesSent > 0 else { return }
    transfer.sent = true
    guard let progress = transfer.progress, totalBytesExpectedToSend > 0 else { return }
    let percent = Int(min(100, totalBytesSent * 100 / totalBytesExpectedToSend))
    if percent != transfer.lastPercent {
      transfer.lastPercent = percent
      progress(percent)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
    guard let transfer = transfers[task.taskIdentifier] else { return }
    transfer.sent = transfer.sent || metrics.transactionMetrics.contains {
      $0.countOfRequestHeaderBytesSent > 0 || $0.countOfRequestBodyBytesSent > 0
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let transfer = transfers[task.taskIdentifier] else { return }
    if let error {
      let (code, beforeSend) = Self.failure(error)
      finish(task, with: ["error": code, "delivery": !transfer.sent && beforeSend ? "unsent" : "unknown"])
      return
    }
    guard let response = task.response as? HTTPURLResponse else {
      finish(task, with: ["error": "offline", "delivery": "unknown"])
      return
    }
    if transfer.streaming && transfer.archive?.validZip != true {
      finish(task, with: ["error": "malformed", "delivery": "unknown"])
      return
    }
    var headers: [String: String] = [:]
    for (name, value) in response.allHeaderFields {
      let name = String(describing: name).lowercased()
      if name != "set-cookie" && name != "set-cookie2" { headers[name] = String(describing: value) }
    }
    var result: [String: Any] = ["status": response.statusCode, "headers": headers]
    if transfer.binary && (200 ..< 300).contains(response.statusCode) {
      result["body"] = ""
      result["base64"] = transfer.body.base64EncodedString()
    } else {
      result["body"] = String(decoding: transfer.body, as: UTF8.self)
    }
    finish(task, with: result)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let isTLS = challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
    completionHandler(isTLS ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
  }

  static func request(_ address: String, method: String, headers: [String: String], body: String?, timeoutMs: Double) -> URLRequest? {
    guard let url = URL(string: address), let host = url.host, !host.isEmpty,
      url.user == nil, url.password == nil, url.fragment == nil, allowsScheme(url, host: host) else { return nil }
    var request = URLRequest(url: url, timeoutInterval: timeoutMs / 1000)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    request.httpBody = body.map { Data($0.utf8) }
    for (name, value) in headers where !["cookie", "cookie2", "host", "proxy-authorization"].contains(name.lowercased()) {
      request.setValue(value, forHTTPHeaderField: name)
    }
    return request
  }

  static let accountAssetLimit = 2 * 1024 * 1024

  static func multipart(_ file: [String: String], fields: [String: String]) -> (body: Data, contentType: String)? {
    let boundary = UUID().uuidString
    func validName(_ value: String) -> Bool {
      !value.isEmpty && value.utf8.count <= 200 && !value.unicodeScalars.contains {
        CharacterSet.controlCharacters.contains($0) || $0 == "\"" || $0 == "\\"
      }
    }
    let limit = accountAssetLimit
    guard let name = file["filename"], validName(name),
      let type = file["contentType"], type.range(of: #"^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$"#, options: .regularExpression) != nil,
      let encoded = file["base64"], encoded.utf8.count <= (limit + 2) / 3 * 4,
      let bytes = Data(base64Encoded: encoded), !bytes.isEmpty, bytes.count <= limit,
      fields.count <= 16 else { return nil }

    var body = Data()
    for (key, value) in fields.sorted(by: { $0.key < $1.key }) {
      guard validName(key), value.utf8.count <= 1024 else { return nil }
      body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n".utf8))
    }
    guard body.count + bytes.count <= limit else { return nil }
    body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(name)\"\r\nContent-Type: \(type)\r\n\r\n".utf8))
    body.append(bytes)
    body.append(Data("\r\n--\(boundary)--\r\n".utf8))
    return (body, "multipart/form-data; boundary=\(boundary)")
  }

  private static func allowsScheme(_ url: URL, host: String) -> Bool {
    if url.scheme == "https" { return true }
#if DEBUG
    return url.scheme == "http" && (host == "localhost" || host == "::1" || host == "[::1]" || (host.hasPrefix("127.") && IPv4Address(host) != nil))
#else
    return false
#endif
  }

  static func failure(_ error: Error) -> (code: String, beforeSend: Bool) {
    guard let error = error as? URLError else { return ("offline", false) }
    switch error.code {
    case .cancelled: return ("cancelled", false)
    case .timedOut: return ("timeout", false)
    case .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet, .cannotConnectToHost:
      return ("offline", true)
    case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
         .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
         .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
      return ("tls", true)
    default: return ("offline", false)
    }
  }
}
