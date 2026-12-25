import { createRequire } from "node:module";

const { WebSocket } = createRequire(new URL("../../../server/package.json", import.meta.url))("ws");

/**
 * The app's socket transport (`src/connection/socket.ts`) over Node's `ws`, in place of the native one: no cookies, no
 * redirects and no headers of its own. `sockets` holds every socket opened, with its frames both ways; `drop` cuts one
 * without a close frame. `headers` adds what the native socket must never send.
 */
export function wsTransport(ca, { headers } = {}) {
  const sockets = [];
  const transport = (url, events) => {
    const ws = new WebSocket(url, { ca, headers, followRedirects: false, maxPayload: 17 * 1024 * 1024 });
    const entry = { url, open: true, sent: [], received: [], closed: undefined, drop: () => ws.terminate() };
    sockets.push(entry);
    let silent = false;
    ws.on("open", () => silent || events.open());
    ws.on("message", (data) => {
      const bytes = new Uint8Array(data);
      entry.received.push(bytes);
      if (!silent) events.message(bytes);
    });
    ws.on("error", () => undefined);
    ws.on("close", (code, reason) => {
      entry.open = false;
      // 1006 stands for a socket that ended without a close frame.
      entry.closed = code === 1006 ? { code: 0, reason: "", error: "offline" } : { code, reason: reason.toString() };
      if (!silent) events.closed(entry.closed);
    });
    return {
      send: (bytes) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        entry.sent.push(bytes);
        ws.send(bytes);
      },
      close: () => {
        silent = true;
        ws.close(1000);
      },
    };
  };
  return { transport, sockets };
}
