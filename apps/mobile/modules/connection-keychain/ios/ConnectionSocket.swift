import Foundation

/// WebSockets to a server, under the rules of the app's requests: the session of `ConnectionHTTP` (no cookies, stored
/// credentials or cache), TLS, no redirects, and no headers of the app's own. React Native's socket adds the shared
/// cookies to its handshake, and a Nibloft server refuses a device that sends its session cookie.
final class ConnectionSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  enum Event {
    case opened
    case message(Data)
    /// The close frame's code and reason, or the failure that ended the socket without one (code 0).
    case closed(code: Int, reason: String, error: String?)
  }

  private final class Connection {
    let id: String
    let emit: @Sendable (Event) -> Void
    /// A ping without its pong yet: a second one due before it comes ends the socket.
    var waiting = false

    init(id: String, emit: @escaping @Sendable (Event) -> Void) {
      self.id = id
      self.emit = emit
    }
  }

  /// A room's whole state, 16 MiB, in its frame.
  static let messageLimit = 17 * 1024 * 1024
  private static let pingInterval: TimeInterval = 20

  private let queue = DispatchQueue(label: "dev.nibloft.connection.socket")
  private lazy var session = ConnectionHTTP.session(delegate: self, queue: queue)
  private var connections: [Int: Connection] = [:]
  private var tasks: [String: URLSessionWebSocketTask] = [:]

  /// The caller gives up a socket that does not open in time: a request's timeout would also end an idle one.
  static func request(_ address: String) -> URLRequest? {
    guard let url = ConnectionHTTP.url(address, secure: "wss", plain: "ws") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 24 * 60 * 60)
    request.httpShouldHandleCookies = false
    return request
  }

  func open(id: String, request: URLRequest, emit: @escaping @Sendable (Event) -> Void) {
    queue.async {
      let task = self.session.webSocketTask(with: request)
      task.maximumMessageSize = Self.messageLimit
      self.connections[task.taskIdentifier] = Connection(id: id, emit: emit)
      self.tasks[id] = task
      task.resume()
      self.receive(task)
    }
  }

  func send(id: String, data: Data) {
    // A failure to send ends the task, which `didCompleteWithError` reports.
    queue.async { self.tasks[id]?.send(.data(data)) { _ in } }
  }

  /// Ends the socket with a close frame. Nothing is reported of it any more.
  func close(id: String) {
    queue.async {
      guard let task = self.tasks.removeValue(forKey: id) else { return }
      self.connections.removeValue(forKey: task.taskIdentifier)
      task.cancel(with: .normalClosure, reason: nil)
    }
  }

  func shutdown() {
    queue.async {
      self.connections = [:]
      self.tasks = [:]
      self.session.invalidateAndCancel()
    }
  }

  private func receive(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self, weak task] result in
      guard let self, let task else { return }
      self.queue.async {
        guard let connection = self.connections[task.taskIdentifier] else { return }
        switch result {
        case let .success(.data(data)):
          connection.emit(.message(data))
          self.receive(task)
        case .success:
          // The room's protocol is binary.
          self.receive(task)
        case let .failure(error):
          // The close frame, or the end of the task, is reported next. A message over the limit reports neither.
          self.queue.asyncAfter(deadline: .now() + 1) { self.finish(task, code: 0, reason: "", error: ConnectionHTTP.failure(error).code) }
        }
      }
    }
  }

  private func finish(_ task: URLSessionWebSocketTask, code: Int, reason: String, error: String?) {
    guard let connection = connections.removeValue(forKey: task.taskIdentifier) else { return }
    tasks.removeValue(forKey: connection.id)
    connection.emit(.closed(code: code, reason: reason, error: error))
    task.cancel()
  }

  /// A connection lost without a word, as when the network changes, is noticed by a ping that no pong answers.
  private func ping(_ task: URLSessionWebSocketTask) {
    queue.asyncAfter(deadline: .now() + Self.pingInterval) { [weak self, weak task] in
      guard let self, let task, let connection = self.connections[task.taskIdentifier] else { return }
      if connection.waiting { return self.finish(task, code: 0, reason: "", error: "timeout") }
      connection.waiting = true
      task.sendPing { [weak self] error in
        guard let self, error == nil else { return }
        self.queue.async { connection.waiting = false }
      }
      self.ping(task)
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    connections[webSocketTask.taskIdentifier]?.emit(.opened)
    ping(webSocketTask)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    finish(webSocketTask, code: closeCode.rawValue, reason: reason.map { String(decoding: $0, as: UTF8.self) } ?? "", error: nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let task = task as? URLSessionWebSocketTask else { return }
    finish(task, code: 0, reason: "", error: error.map { ConnectionHTTP.failure($0).code } ?? "offline")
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
    completionHandler(ConnectionHTTP.answer(to: challenge), nil)
  }
}
