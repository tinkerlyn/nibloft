import { createServer, constants, type IncomingHttpHeaders, type ServerHttp2Session } from "node:http2";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

export type FakeRequest = {
  headers: IncomingHttpHeaders;
  body: string;
  session: number;
  stream: number;
  at: number;
  acknowledged: boolean;
};

export type FakeAction =
  | { kind: "reply"; status: number; reason?: string; timestamp?: number; retryAfter?: string; delayMs?: number }
  | { kind: "reset" | "reset_stream" | "refuse" | "hang" }
  | { kind: "goaway"; processed: boolean };

export async function fakeApns(maxConcurrentStreams = 16, now = Date.now) {
  const requests: FakeRequest[] = [];
  const sessions = new Map<ServerHttp2Session, number>();
  const server = createServer({ settings: { maxConcurrentStreams } });
  let sessionIds = 0;
  let active = 0;
  let peak = 0;
  let script: (request: FakeRequest) => FakeAction = () => ({ kind: "reply", status: 200 });
  server.on("session", (session) => {
    sessions.set(session, ++sessionIds);
    session.on("error", () => {});
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    const session = stream.session as ServerHttp2Session;
    active++;
    peak = Math.max(peak, active);
    let timer: NodeJS.Timeout | undefined;
    stream.on("error", () => {});
    stream.once("close", () => {
      active--;
      clearTimeout(timer);
    });
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      if (stream.aborted || !body) return;
      const request: FakeRequest = {
        headers,
        body,
        session: sessions.get(session)!,
        stream: stream.id!,
        at: now(),
        acknowledged: false,
      };
      requests.push(request);
      const action = script(request);
      if (action.kind === "hang") return;
      if (action.kind === "reset") {
        session.destroy();
        return;
      }
      if (action.kind === "reset_stream") {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
        return;
      }
      if (action.kind === "refuse") {
        stream.close(constants.NGHTTP2_REFUSED_STREAM);
        return;
      }
      if (action.kind === "goaway") {
        session.goaway(constants.NGHTTP2_NO_ERROR, action.processed ? request.stream : Math.max(0, request.stream - 2));
        timer = setTimeout(() => session.destroy(), 5);
        return;
      }
      if (action.kind !== "reply") return;
      const reply = () => {
        if (stream.closed || stream.destroyed) return;
        stream.respond({
          ":status": action.status,
          ...(action.retryAfter ? { "retry-after": action.retryAfter } : {}),
        });
        request.acknowledged = action.status === 200;
        stream.end(action.reason ? JSON.stringify({ reason: action.reason, timestamp: action.timestamp }) : undefined);
      };
      if (action.delayMs) timer = setTimeout(reply, action.delayMs);
      else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    script(next: typeof script) {
      script = next;
    },
    get sessionCount() {
      return sessionIds;
    },
    get peak() {
      return peak;
    },
    async close() {
      const closed = once(server, "close");
      for (const session of sessions.keys()) session.destroy();
      server.close();
      await closed;
    },
  };
}

export type FakeApns = Awaited<ReturnType<typeof fakeApns>>;
