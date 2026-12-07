import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const script = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://nibloft.test";
const attachment = "/api/files/attachment";
const me = "/api/auth/me";
const apiCache = "nibloft-api";

function worker() {
  const stores = new Map<string, Map<string, Response>>();
  const fetch = vi.fn<(request: Request) => Promise<Response>>();
  const key = (request: string | Request) => new URL(typeof request === "string" ? request : request.url, origin).href;
  const caches = {
    has: async (name: string) => stores.has(name),
    delete: async (name: string) => stores.delete(name),
    match: async (request: string | Request, { cacheName }: { cacheName: string }) => stores.get(cacheName)?.get(key(request))?.clone(),
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        put: async (request: string | Request, response: Response) => store.set(key(request), response.clone()),
        delete: async (request: Request) => store.delete(key(request)),
      };
    },
  };
  type WorkerEvent = {
    request?: Request;
    data?: { type: string };
    waitUntil: (work: Promise<unknown>) => void;
    respondWith?: (response: Promise<Response>) => void;
  };
  let listeners: Map<string, (event: WorkerEvent) => void>;
  function start() {
    listeners = new Map();
    runInNewContext(script, {
      URL,
      Response,
      Headers,
      caches,
      fetch,
      self: {
        location: { origin },
        addEventListener: (type: string, listener: (event: WorkerEvent) => void) => listeners.set(type, listener),
      },
    });
  }
  start();
  return {
    fetch,
    start,
    caches,
    async request(path: string) {
      const work: Promise<unknown>[] = [];
      let result: Promise<Response> | undefined;
      listeners.get("fetch")!({
        request: new Request(origin + path),
        waitUntil: (promise) => work.push(promise),
        respondWith: (response) => (result = response),
      });
      await Promise.all(work);
      return (await result)!;
    },
    async endSession() {
      const work: Promise<unknown>[] = [];
      listeners.get("message")?.({
        data: { type: "nibloft:session-ended" },
        waitUntil: (promise) => work.push(promise),
      });
      await Promise.all(work);
    },
  };
}

describe("the service worker's offline copies", () => {
  it("deletes the API cache on a live session 401, including attachments", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(Response.json({ user: { id: "alice" } })).mockResolvedValueOnce(new Response("Private file"));
    await sw.request(me);
    await sw.request(attachment);
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect(await (await sw.request(attachment)).text()).toBe("Private file");

    sw.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await sw.request(me)).status).toBe(401);
    expect(await sw.caches.has(apiCache)).toBe(false);
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect((await sw.request(attachment)).type).toBe("error");
  });

  it("drops delayed responses after sign-out and stays closed across worker restarts", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(Response.json({ user: { id: "alice" } }));
    await sw.request(me);
    let sendFile!: (response: Response) => void;
    sw.fetch.mockReturnValueOnce(new Promise((resolve) => (sendFile = resolve)));
    const delayed = sw.request(attachment);
    await sw.endSession();
    sendFile(new Response("Old file"));
    await delayed;

    sw.start();
    sw.fetch.mockResolvedValueOnce(new Response("Fresh response"));
    await sw.request(attachment);
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect((await sw.request(attachment)).type).toBe("error");
    expect(await sw.caches.has(apiCache)).toBe(false);

    sw.fetch.mockResolvedValueOnce(Response.json({ user: { id: "bob" } })).mockResolvedValueOnce(new Response("New file"));
    await sw.request(me);
    await sw.request(attachment);
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect(await (await sw.request(attachment)).text()).toBe("New file");
  });

  it("does not rebuild the cache from a still-valid cookie while offline logout is pending", async () => {
    const sw = worker();
    await (await sw.caches.open("nibloft-session")).put("/.nibloft/sign-out-pending", new Response());
    sw.fetch.mockResolvedValueOnce(Response.json({ user: { id: "alice" } }));
    expect((await sw.request(me)).type).toBe("error");
    expect(await sw.caches.has(apiCache)).toBe(false);
  });
});
