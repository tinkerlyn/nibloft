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
    // Without a cache name, like the browser, it looks in every cache.
    match: async (request: string | Request, options?: { cacheName?: string }) => {
      const names = options?.cacheName ? [options.cacheName] : [...stores.keys()];
      for (const name of names) {
        const hit = stores.get(name)?.get(key(request));
        if (hit) return hit.clone();
      }
      return undefined;
    },
    keys: async () => [...stores.keys()],
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        put: async (request: string | Request, response: Response) => store.set(key(request), response.clone()),
        delete: async (request: string | Request) => store.delete(key(request)),
        keys: async () => [...store.keys()].map((href) => new Request(href)),
        match: async (request: string | Request) => store.get(key(request))?.clone(),
      };
    },
  };
  type WorkerEvent = {
    request?: Pick<Request, "url" | "method" | "mode" | "destination">;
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
        clients: { claim: async () => {} },
        addEventListener: (type: string, listener: (event: WorkerEvent) => void) => listeners.set(type, listener),
      },
    });
  }
  start();
  return {
    fetch,
    start,
    caches,
    /** A request as the browser makes it: `Request` cannot be given a destination, so a plain object stands for it. */
    async request(path: string, init: { mode?: RequestMode; destination?: RequestDestination } = {}) {
      const work: Promise<unknown>[] = [];
      let result: Promise<Response> | undefined;
      const request = { url: origin + path, method: "GET", mode: init.mode ?? "cors", destination: init.destination ?? "" } as Request;
      listeners.get("fetch")!({
        request,
        waitUntil: (promise) => work.push(promise),
        respondWith: (response) => (result = response),
      });
      await Promise.all(work);
      return (await result)!;
    },
    /** Starts the worker as a new version does: its activation clears out what the old one left. */
    async activate() {
      const work: Promise<unknown>[] = [];
      listeners.get("activate")!({ waitUntil: (promise) => work.push(promise) });
      await Promise.all(work);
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

const shell = "<!doctype html><title>Nibloft</title>";
const html = () => new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } });
const js = (code = "export default 1") => new Response(code, { headers: { "content-type": "text/javascript" } });
const chunk = "/assets/GraphPage-abc123.js";

describe("the service worker's copies of the app's files", () => {
  async function cached(sw: ReturnType<typeof worker>, address: string) {
    const cache = await sw.caches.open("nibloft-shell-v1");
    return cache.match(address);
  }

  it("does not keep the app's page under the address of a script, and does not answer a script with it", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(html());
    const answer = await sw.request(chunk, { destination: "script" });
    expect(answer.status).toBe(404);
    expect(await answer.text()).not.toContain("Nibloft");
    expect(await cached(sw, chunk)).toBeUndefined();

    // The chunk is asked for again: nothing from the first answer is served.
    sw.fetch.mockResolvedValueOnce(js("export default 2"));
    expect(await (await sw.request(chunk, { destination: "script" })).text()).toBe("export default 2");
  });

  it("keeps a proper script, and serves it again without the network", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(js());
    await sw.request(chunk, { destination: "script" });
    expect(await (await cached(sw, chunk))!.text()).toBe("export default 1");
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect(await (await sw.request(chunk, { destination: "script" })).text()).toBe("export default 1");
  });

  it("keeps no answer that is an error, a redirect, a partial one, or of the wrong kind", async () => {
    const sw = worker();
    const redirected = js();
    Object.defineProperty(redirected, "redirected", { value: true });
    const wrong: [string, Response, RequestDestination][] = [
      ["/assets/a.js", new Response("Not found", { status: 404, headers: { "content-type": "text/javascript" } }), "script"],
      ["/assets/b.js", new Response("{}", { headers: { "content-type": "application/json" } }), "script"],
      ["/assets/c.js", new Response("x"), "script"],
      ["/assets/d.js", redirected, "script"],
      ["/assets/e.css", new Response("body{}", { headers: { "content-type": "text/plain" } }), "style"],
      ["/assets/f.png", html(), "image"],
      ["/assets/g.woff2", html(), "font"],
      ["/assets/h.js", new Response("x", { status: 206, headers: { "content-type": "text/javascript" } }), "script"],
    ];
    for (const [path, response, destination] of wrong) {
      sw.fetch.mockResolvedValueOnce(response);
      await sw.request(path, { destination });
      expect(await cached(sw, path), path).toBeUndefined();
    }
  });

  it("keeps styles and images that are what they should be", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(new Response("body{}", { headers: { "content-type": "text/css" } }));
    await sw.request("/assets/index-1.css", { destination: "style" });
    sw.fetch.mockResolvedValueOnce(new Response("png", { headers: { "content-type": "image/png" } }));
    await sw.request("/icon-192.png", { destination: "image" });
    expect(await cached(sw, "/assets/index-1.css")).toBeDefined();
    expect(await cached(sw, "/icon-192.png")).toBeDefined();
  });

  it("does not use a page that an earlier version left under a script's address", async () => {
    const sw = worker();
    await (await sw.caches.open("nibloft-shell-v1")).put(chunk, html());
    sw.fetch.mockResolvedValueOnce(js("export default 3"));
    expect(await (await sw.request(chunk, { destination: "script" })).text()).toBe("export default 3");
    expect(await (await cached(sw, chunk))!.text()).toBe("export default 3");

    await (await sw.caches.open("nibloft-shell-v1")).put("/assets/gone.js", html());
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    await expect(sw.request("/assets/gone.js", { destination: "script" })).rejects.toThrow("Offline");
  });

  it("clears the wrong copies when a new version takes over, and keeps the good ones", async () => {
    const sw = worker();
    const cache = await sw.caches.open("nibloft-shell-v1");
    await cache.put("/assets/poisoned.js", html());
    await cache.put("/assets/other.css", html());
    await cache.put("/assets/good.js", js());
    await cache.put("/index.html", html());
    await sw.activate();
    expect(await cached(sw, "/assets/poisoned.js")).toBeUndefined();
    expect(await cached(sw, "/assets/other.css")).toBeUndefined();
    expect(await (await cached(sw, "/assets/good.js"))!.text()).toBe("export default 1");
    expect(await (await cached(sw, "/index.html"))!.text()).toBe(shell);
  });

  it("opens the app without a connection: the page and the chunks already seen", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(html());
    await sw.request("/page/abc", { mode: "navigate" });
    sw.fetch.mockResolvedValueOnce(js());
    await sw.request(chunk, { destination: "script" });

    sw.fetch.mockRejectedValue(new TypeError("Offline"));
    expect(await (await sw.request("/page/other", { mode: "navigate" })).text()).toBe(shell);
    expect(await (await sw.request(chunk, { destination: "script" })).text()).toBe("export default 1");
  });

  it("keeps the page as the shell only when a page was asked for and a page came back", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(new Response("Licence", { headers: { "content-type": "text/plain" } }));
    await sw.request("/LICENSE.txt", { mode: "navigate" });
    sw.fetch.mockResolvedValueOnce(new Response("Server error", { status: 500, headers: { "content-type": "text/html" } }));
    await sw.request("/page/abc", { mode: "navigate" });
    expect(await cached(sw, "/index.html")).toBeUndefined();
    sw.fetch.mockResolvedValueOnce(html());
    await sw.request("/page/abc", { mode: "navigate" });
    expect(await (await cached(sw, "/index.html"))!.text()).toBe(shell);
  });
});
