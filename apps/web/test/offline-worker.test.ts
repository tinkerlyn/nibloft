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
  const fetch = vi.fn<(request: Request, init?: RequestInit) => Promise<Response>>();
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
    clientId?: string;
    resultingClientId?: string;
    data?: { type: string };
    waitUntil: (work: Promise<unknown>) => void;
    respondWith?: (response: Promise<Response>) => void;
  };
  /** The open tabs, the one being opened included. */
  const windows = [{ id: "opening" }];
  const assetAccess = new Map<string, (accountId: string, path: string) => boolean>();
  let listeners: Map<string, (event: WorkerEvent) => void>;
  function start() {
    listeners = new Map();
    runInNewContext(script, {
      URL,
      Response,
      Headers,
      MessageChannel,
      setTimeout,
      clearTimeout,
      caches,
      fetch,
      self: {
        location: { origin },
        clients: {
          claim: async () => {},
          matchAll: async () => windows,
          async get(id: string) {
            const allowed = assetAccess.get(id);
            return (
              allowed && {
                postMessage(message: { type: string; accountId: string; path: string }, [port]: MessagePort[]) {
                  if (message.type !== "nibloft:offline-asset") throw new Error("Unexpected worker message");
                  port!.postMessage(allowed(message.accountId, message.path));
                  port!.close();
                },
              }
            );
          },
        },
        addEventListener: (type: string, listener: (event: WorkerEvent) => void) => listeners.set(type, listener),
      },
    });
  }
  start();
  return {
    fetch,
    start,
    caches,
    assetAccess,
    windows,
    /** A request as the browser makes it: `Request` cannot be given a destination, so a plain object stands for it. */
    async request(
      path: string,
      init: {
        mode?: RequestMode;
        destination?: RequestDestination;
        guarded?: boolean;
        clientId?: string;
        ahead?: boolean;
        method?: string;
        range?: string;
      } = {},
    ) {
      const work: Promise<unknown>[] = [];
      let result: Promise<Response> | undefined;
      const headers = new Headers(init.guarded === false ? {} : { "x-nibloft-app-read": "1" });
      if (init.ahead) headers.set("x-nibloft-ahead", "1");
      if (init.range) headers.set("range", init.range);
      const request = { url: origin + path, method: init.method ?? "GET", mode: init.mode ?? "cors", destination: init.destination ?? "", headers } as Request;
      listeners.get("fetch")!({
        request,
        clientId: init.clientId,
        resultingClientId: init.mode === "navigate" ? "opening" : "",
        waitUntil: (promise) => work.push(promise),
        respondWith: (response) => (result = response),
      });
      await Promise.all(work);
      const response = (await result)!;
      // Keeping a copy only starts once the answer has come.
      await Promise.all(work);
      return response;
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
  const liveReads = [
    "/api/admin/machine-keys",
    "/api/admin/machine-keys/audit?keyId=example&before=second",
    "/api/%61dmin/machine-keys/audit",
    "/api/machine/v1/instance/policy",
    "/api/auth/me/policy",
    "/api/auth/team-invitations",
    "/api/auth/workspaces/space/policy",
    "/api/mobile/v1/account/policy",
    "/api/pages/page/public-link",
    "/api/public/token",
    "/api/public/token/pages/page/file",
    "/api/public/token/attachments/attachment?w=600",
    "/api/forms/token",
  ];

  it.each(liveReads)("uses only a fresh network response for %s", async (path) => {
    const sw = worker();
    const cache = await sw.caches.open(apiCache);
    await cache.put(me, Response.json({ user: { id: "alice" } }));
    await cache.put(path, new Response("Old copy"));

    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    await expect(sw.request(path)).rejects.toThrow("Offline");

    sw.fetch.mockResolvedValueOnce(new Response("Live response"));
    expect(await (await sw.request(path)).text()).toBe("Live response");
    const mode = path.includes("/attachments/") ? "no-cache" : "no-store";
    expect(sw.fetch).toHaveBeenLastCalledWith(expect.objectContaining({ url: origin + path }), { cache: mode });
    expect(await (await cache.match(path))?.text()).toBe("Old copy");
  });

  it.each([
    ["/api/attachments/a?w=640", "no-cache"],
    ["/api/attachments/a?download", "no-cache"],
    ["/api/public/token/attachments/a", "no-cache"],
    ["/api/users/u/avatar?v=1.webp", "no-cache"],
    ["/api/icons/i/image", "no-cache"],
    ["/api/plugins/timer/client.js", "no-cache"],
    ["/api/plugins/timer/assets/lib/a.js", "no-cache"],
    ["/api/attachments/a/annotations", "no-store"],
    ["/api/attachments/a/info", "no-store"],
    ["/api/plugins", "no-store"],
    ["/api/plugins/timer/entries", "no-store"],
    ["/api/pages/p/content", "no-store"],
    ["/api/icons", "no-store"],
  ])("asks the server for %s every time, with %s", async (path, cache) => {
    const sw = worker();
    await (await sw.caches.open(apiCache)).put(path, new Response("Copy"));
    for (const answer of [new Response("From the server"), new Response("Refused", { status: 403 })]) {
      sw.fetch.mockResolvedValueOnce(answer.clone());
      expect(await (await sw.request(path)).text()).toBe(await answer.text());
      expect(sw.fetch).toHaveBeenLastCalledWith(expect.anything(), { cache });
    }
    expect(sw.fetch).toHaveBeenCalledTimes(2);
    // A refusal removes the copy for offline use; public addresses never have one.
    if (!path.startsWith("/api/public/")) expect(await sw.caches.match(path)).toBeUndefined();
  });

  it.each(["/api/search?q=web-1", "/api/items/by-key/web-1", "/api/items/by-keys?keys=WEB-1", "/api/pages/p/links?ids=q"])(
    "never keeps %s: it answers what was typed",
    async (path) => {
      const sw = worker();
      // Left to the browser: nothing is kept, and nothing kept can answer it once the access has ended.
      expect(await sw.request(path)).toBeUndefined();
    },
  );

  it.each(["/api/comments/files/f", "/api/comments/files/f?w=640"])("never keeps %s: nothing would tell that its comment is gone", async (path) => {
    expect(await worker().request(path)).toBeUndefined();
  });

  it("asks for a part of a file without the browser's copy", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(new Response("part", { status: 206 }));
    expect((await sw.request("/api/attachments/a", { range: "bytes=0-3" })).status).toBe(206);
    expect(sw.fetch).toHaveBeenLastCalledWith(expect.anything(), { cache: "no-store" });
  });

  it("removes old live-only copies on activation and retains other offline data", async () => {
    const sw = worker();
    const cache = await sw.caches.open(apiCache);
    const shellCache = await sw.caches.open("nibloft-shell-v1");
    const session = await sw.caches.open("nibloft-session");
    await session.put("/.nibloft/sign-out-pending", new Response());
    await cache.put(me, Response.json({ user: { id: "alice" } }));
    await cache.put(attachment, new Response("Offline file"));
    for (const path of liveReads) {
      await cache.put(path, new Response("Old copy"));
      await shellCache.put(path, new Response("Old copy"));
    }

    await sw.activate();
    for (const path of liveReads) {
      expect(await cache.match(path), path).toBeUndefined();
      expect(await shellCache.match(path), path).toBeUndefined();
    }
    expect(await cache.match(me)).toBeDefined();
    expect(await (await cache.match(attachment))?.text()).toBe("Offline file");
    expect(await session.match("/.nibloft/sign-out-pending")).toBeDefined();

    sw.fetch.mockResolvedValueOnce(new Response("Fresh metadata"));
    await sw.request(liveReads[0]!);
    expect(await cache.match(liveReads[0]!)).toBeUndefined();
    expect(await shellCache.match(liveReads[0]!)).toBeUndefined();
  });

  it("evicts an API copy when a fresh response says no-store and never serves a cached no-store response", async () => {
    const sw = worker();
    const cache = await sw.caches.open(apiCache);
    const response = () => new Response("Fresh only", { headers: { "cache-control": "Private, NO-STORE" } });
    await cache.put(attachment, new Response("Old file"));
    sw.fetch.mockResolvedValueOnce(response());
    expect(await (await sw.request(attachment)).text()).toBe("Fresh only");
    expect(await cache.match(attachment)).toBeUndefined();

    await cache.put(attachment, response());
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect((await sw.request(attachment)).type).toBe("error");
  });

  describe("of what was read ahead of a click", () => {
    const [detail, database, comments] = ["/api/pages/p1", "/api/databases/p1", "/api/pages/p1/comments"];
    async function pointedAt(...paths: string[]) {
      const sw = worker();
      const cache = await sw.caches.open(apiCache);
      sw.fetch.mockImplementation(async (request) => Response.json({ from: new URL(request.url).pathname }));
      for (const path of paths) expect((await sw.request(path, { ahead: true })).ok).toBe(true);
      return { sw, kept: async (path: string) => !!(await cache.match(path)), cache };
    }

    it("are kept once the page is opened, not before", async () => {
      const { sw, kept } = await pointedAt(detail, database, "/api/pages/p2");
      // A link that shows its title.
      await sw.request("/api/pages/p3");
      for (const path of [detail, database, "/api/pages/p2"]) expect(await kept(path)).toBe(false);
      sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
      expect((await sw.request(detail)).type).toBe("error");

      await sw.request("/api/pages/p1/visit", { method: "POST" });
      for (const path of [detail, database]) expect(await kept(path)).toBe(true);
      expect(await kept("/api/pages/p2")).toBe(false);
      // What was still on its way then.
      await sw.request(comments, { ahead: true });
      expect(await kept(comments)).toBe(true);
    });

    it("replace the one of a page opened before, and go when it is refused", async () => {
      const { sw, kept, cache } = await pointedAt();
      await cache.put(detail, new Response("old"));
      await sw.request(detail, { ahead: true });
      expect(await (await cache.match(detail))!.json()).toEqual({ from: detail });
      sw.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await sw.request(detail, { ahead: true });
      expect(await kept(detail)).toBe(false);
    });

    it("are gone with the session", async () => {
      const { sw, kept } = await pointedAt(detail);
      await sw.endSession();
      await sw.caches.open(apiCache);
      await sw.request("/api/pages/p1/visit", { method: "POST" });
      expect(await kept(detail)).toBe(false);
    });
  });

  it("holds cached data on a live session 401, including attachments", async () => {
    const sw = worker();
    sw.fetch.mockResolvedValueOnce(Response.json({ user: { id: "alice" } })).mockResolvedValueOnce(new Response("Private file"));
    await sw.request(me);
    await sw.request(attachment);
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect(await (await sw.request(attachment)).text()).toBe("Private file");

    sw.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await sw.request(me)).status).toBe(401);
    expect(await sw.caches.has(apiCache)).toBe(true);
    sw.start();
    sw.fetch.mockRejectedValueOnce(new TypeError("Offline"));
    expect((await sw.request(attachment)).type).toBe("error");
  });

  it("blocks offline attachment navigation and unguarded subresource requests", async () => {
    const sw = worker();
    const cache = await sw.caches.open(apiCache);
    await cache.put(attachment, new Response("Private file"));
    sw.fetch.mockRejectedValue(new TypeError("Offline"));
    expect((await sw.request(attachment, { mode: "navigate" })).type).toBe("error");
    expect((await sw.request(attachment, { guarded: false, destination: "image" })).type).toBe("error");
    expect(await cache.match(attachment)).toBeDefined();
  });

  it("uses a matching tab's current permission for cached PDF bytes after a worker restart or upgrade", async () => {
    const sw = worker();
    const cache = await sw.caches.open(apiCache);
    await cache.put(me, Response.json({ user: { id: "alice" } }));
    await cache.put(attachment, new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } }));
    await sw.activate();
    sw.start();
    sw.fetch.mockRejectedValue(new TypeError("Offline"));
    let permitted = true;
    const revoked = "/api/files/revoked";
    await cache.put(revoked, new Response("Revoked bytes"));
    sw.assetAccess.set("alice-tab", (accountId, path) => permitted && accountId === "alice" && path === "/files/attachment");
    const request = { guarded: false, clientId: "alice-tab" };
    const cached = await sw.request(attachment, request);
    expect(await cached.text()).toBe("%PDF-1.7");
    expect(cached.headers.get("x-nibloft-offline")).toBe("1");
    expect((await sw.request(revoked, request)).type).toBe("error");
    expect(await (await sw.request(attachment, { ...request, mode: "navigate" })).text()).toBe("%PDF-1.7");
    expect((await sw.request(attachment, { mode: "navigate" })).type).toBe("error");

    permitted = false;
    expect((await sw.request(attachment, request)).type).toBe("error");
    permitted = true;
    await cache.put(me, Response.json({ user: { id: "bob" } }));
    expect((await sw.request(attachment, request)).type).toBe("error");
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

  describe("two session reads under way at once, as right after signing in", () => {
    const named = (id: string) => Response.json({ user: { id } });
    /** Sends two reads before either is answered. */
    function twoReads(sw: ReturnType<typeof worker>) {
      const answer: ((response: Response) => void)[] = [];
      sw.fetch.mockImplementation(() => new Promise((resolve) => answer.push(resolve)));
      return { reads: [sw.request(me), sw.request(me)] as const, answer };
    }

    it.each([
      ["on a first visit", undefined],
      ["after another account", "alice"],
    ])("answers both with the account that signed in, %s", async (_, previous) => {
      const sw = worker();
      if (previous) await (await sw.caches.open(apiCache)).put(me, named(previous));
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      expect(await (await reads[0]).json()).toEqual({ user: { id: "bob" } });
      answer[1]!(named("bob"));
      expect(await (await reads[1]).json()).toEqual({ user: { id: "bob" } });
      expect(await (await sw.caches.match(me, { cacheName: apiCache }))!.json()).toEqual({ user: { id: "bob" } });
    });

    it("refuses a late answer that names the account before, and keeps the new one", async () => {
      const sw = worker();
      await (await sw.caches.open(apiCache)).put(me, named("alice"));
      const { reads, answer } = twoReads(sw);
      answer[1]!(named("bob"));
      expect((await reads[1]).status).toBe(200);
      answer[0]!(named("alice"));
      expect((await reads[0]).type).toBe("error");
      expect(await (await sw.caches.match(me, { cacheName: apiCache }))!.json()).toEqual({ user: { id: "bob" } });
    });

    it("refuses a late answer that says nobody is signed in, without holding the new session", async () => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[1]!(named("bob"));
      await reads[1];
      answer[0]!(new Response(null, { status: 401 }));
      expect((await reads[0]).type).toBe("error");
      sw.fetch.mockRejectedValue(new TypeError("Offline"));
      expect(await (await sw.request(me)).json()).toEqual({ user: { id: "bob" } });
    });

    it("refuses the second answer when the session ended after the first", async () => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      await reads[0];
      await sw.endSession();
      answer[1]!(named("bob"));
      expect((await reads[1]).type).toBe("error");
      expect(await sw.caches.has(apiCache)).toBe(false);
    });

    it("refuses the second answer when the session expired after the first, and keeps its data held", async () => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      await reads[0];
      const expired = sw.request(me);
      answer[2]!(new Response(null, { status: 401 }));
      expect((await expired).status).toBe(401);
      answer[1]!(named("bob"));
      expect((await reads[1]).type).toBe("error");
      sw.fetch.mockRejectedValue(new TypeError("Offline"));
      expect((await sw.request(me)).type).toBe("error");
    });

    it("refuses the second answer when the session ends while its body is being read", async () => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      await reads[0];
      let body!: ReadableStreamDefaultController<Uint8Array>;
      answer[1]!(new Response(new ReadableStream({ start: (controller) => void (body = controller) })));
      // The worker has the answer's headers and waits for the rest.
      await new Promise((resolve) => setTimeout(resolve));
      await sw.endSession();
      body.enqueue(new TextEncoder().encode(JSON.stringify({ user: { id: "bob" } })));
      body.close();
      expect((await reads[1]).type).toBe("error");
      expect(await sw.caches.has(apiCache)).toBe(false);
    });

    it("refuses an answer from before the session ended at once, without waiting for its body", async () => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      await reads[0];
      await sw.endSession();
      answer[1]!(new Response(new ReadableStream()));
      const waited = new Promise((resolve) => setTimeout(() => resolve({ type: "still waiting" }), 1000));
      expect(await Promise.race([reads[1], waited])).toMatchObject({ type: "error" });
    });

    it.each([
      ["names nobody", () => Response.json({ user: null })],
      ["is a page", () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } })],
    ])("refuses a late answer that %s, and keeps the new account", async (_, late) => {
      const sw = worker();
      const { reads, answer } = twoReads(sw);
      answer[0]!(named("bob"));
      await reads[0];
      answer[1]!(late());
      expect((await reads[1]).type).toBe("error");
      expect(await (await sw.caches.match(me, { cacheName: apiCache }))!.json()).toEqual({ user: { id: "bob" } });
    });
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

  describe("after an update", () => {
    /** A version of the app: its page, a script it starts with, one loaded later that uses a shared one, and a style with a font. */
    const version = (n: number) => ({
      page: `<script src="/assets/index-v${n}.js"></script><link href="/assets/index-v${n}.css">`,
      files: {
        [`/assets/index-v${n}.js`]: js(`import("./Graph-v${n}.js");const pdf="/assets/pdfjs-${n}/"`),
        [`/assets/Graph-v${n}.js`]: js(`import"./shared-same.js"`),
        "/assets/shared-same.js": js("export{}"),
        [`/assets/pdfjs-${n}/cmaps/a.bcmap`]: new Response("map"),
        [`/assets/index-v${n}.css`]: new Response(`@font-face{src:url(/assets/font-v${n}.woff2)}`, { headers: { "content-type": "text/css" } }),
        [`/assets/font-v${n}.woff2`]: new Response("font"),
      } as Record<string, Response>,
    });
    const navigate = async (sw: ReturnType<typeof worker>, n: number) => {
      sw.fetch.mockResolvedValueOnce(new Response(version(n).page, { headers: { "content-type": "text/html" } }));
      await sw.request("/", { mode: "navigate" });
    };
    const visit = async (sw: ReturnType<typeof worker>, n: number) => {
      await navigate(sw, n);
      for (const [path, res] of Object.entries(version(n).files)) {
        sw.fetch.mockResolvedValueOnce(res);
        await sw.request(path);
        sw.fetch.mockReset();
      }
    };
    const kept = async (sw: ReturnType<typeof worker>) =>
      (await (await sw.caches.open("nibloft-shell-v1")).keys())
        .map((req) => new URL(req.url).pathname)
        .filter((path) => path.startsWith("/assets/"))
        .sort();
    const filesOf = (...versions: number[]) => [...new Set(versions.flatMap((n) => Object.keys(version(n).files)))].sort();

    it("removes the old version's files at the next start, and the new one still opens offline", async () => {
      const sw = worker();
      await (await sw.caches.open(apiCache)).put(me, Response.json({ user: { id: "alice" } }));
      await visit(sw, 1);
      await visit(sw, 2);
      expect(await kept(sw)).toEqual(filesOf(1, 2));
      await navigate(sw, 2);
      expect(await kept(sw)).toEqual(filesOf(2));
      expect(await sw.caches.match(me, { cacheName: apiCache })).toBeDefined();

      sw.fetch.mockReset().mockRejectedValue(new TypeError("Offline"));
      expect(await (await sw.request("/", { mode: "navigate" })).text()).toBe(version(2).page);
      for (const path of filesOf(2)) expect((await sw.request(path)).status, path).toBe(200);
    });

    it("keeps the files of the version another open tab may still run", async () => {
      const sw = worker();
      sw.windows.push({ id: "another" });
      await visit(sw, 1);
      await visit(sw, 2);
      await navigate(sw, 2);
      expect(await kept(sw)).toEqual(filesOf(1, 2));
      await visit(sw, 3);
      expect(await kept(sw)).toEqual(filesOf(2, 3));
      sw.windows.pop();
      await navigate(sw, 3);
      expect(await kept(sw)).toEqual(filesOf(3));
    });

    it("removes what versions before this worker left, once", async () => {
      const sw = worker();
      await visit(sw, 1);
      const cache = await sw.caches.open("nibloft-shell-v1");
      await cache.put("/assets/index-v0.js", js());
      await navigate(sw, 1);
      expect(await cache.match("/assets/index-v0.js")).toBeDefined();
      await sw.activate();
      await navigate(sw, 1);
      expect(await kept(sw)).toEqual(filesOf(1));
    });

    it("removes nothing while a file the version starts with isn't kept", async () => {
      const sw = worker();
      await visit(sw, 1);
      await visit(sw, 2);
      await (await sw.caches.open("nibloft-shell-v1")).delete("/assets/index-v2.js");
      await navigate(sw, 2);
      expect(await kept(sw)).toHaveLength(filesOf(1, 2).length - 1);
      sw.fetch.mockResolvedValueOnce(version(2).files["/assets/index-v2.js"]!);
      await sw.request("/assets/index-v2.js");
      await navigate(sw, 2);
      expect(await kept(sw)).toEqual(filesOf(2));
    });
  });
});
