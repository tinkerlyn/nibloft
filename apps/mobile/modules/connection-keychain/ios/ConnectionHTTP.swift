import Foundation
import Network

final class ConnectionHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private final class Transfer {
    let id: String
    let limit: Int
    let complete: @Sendable ([String: Any]) -> Void
    var body = Data()
    var sent = false
    var deadline: DispatchWorkItem?

    init(id: String, limit: Int, complete: @escaping @Sendable ([String: Any]) -> Void) {
      self.id = id
      self.limit = limit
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
    configuration.timeoutIntervalForResource = 120
    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    return URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
  }()

  func start(id: String, request: URLRequest, limit: Int, complete: @escaping @Sendable ([String: Any]) -> Void) {
    queue.async {
      let task = self.session.dataTask(with: request)
      let transfer = Transfer(id: id, limit: limit, complete: complete)
      self.transfers[task.taskIdentifier] = transfer
      self.tasks[id] = task
      let deadline = DispatchWorkItem { [weak self, weak task] in
        guard let self, let task else { return }
        self.finish(task, with: ["error": "timeout", "delivery": "unknown"])
        task.cancel()
      }
      transfer.deadline = deadline
      self.queue.asyncAfter(deadline: .now() + request.timeoutInterval, execute: deadline)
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
    transfer.complete(result)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let transfer = transfers[dataTask.taskIdentifier] else { completionHandler(.cancel); return }
    transfer.sent = true
    let http = response as? HTTPURLResponse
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
    guard data.count <= transfer.limit - transfer.body.count else {
      finish(dataTask, with: ["error": "response_too_large"])
      dataTask.cancel()
      return
    }
    transfer.body.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    if totalBytesSent > 0 { transfers[task.taskIdentifier]?.sent = true }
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
    var headers: [String: String] = [:]
    for (name, value) in response.allHeaderFields {
      let name = String(describing: name).lowercased()
      if name != "set-cookie" && name != "set-cookie2" { headers[name] = String(describing: value) }
    }
    finish(task, with: ["status": response.statusCode, "headers": headers, "body": String(decoding: transfer.body, as: UTF8.self)])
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
