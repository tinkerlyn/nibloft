/** How a socket ended: the close frame's code and reason, or the transport's own failure (`error`, with code 0). */
export type SocketClosed = { code: number; reason: string; error?: string };
export type SocketEvents = {
  open(): void;
  message(bytes: Uint8Array): void;
  /** Called once, unless the app closed the socket itself. Nothing follows it. */
  closed(event: SocketClosed): void;
};
export type Socket = { send(bytes: Uint8Array): void; close(): void };
/**
 * Opens a WebSocket under the rules of the app's requests: TLS, no redirects, no cookies and no stored credentials, and
 * no headers of the app's own. The events come after it returned.
 */
export type SocketTransport = (url: string, events: SocketEvents) => Socket;
