import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { authorizeUrl, BrowserSignIn, readCapped, safeNext, serverOrigin, type BrowserSignInDeps } from "../src/signin/browserSignIn.js";
import { deviceName, focusGate, MAX_SIGN_IN_INTERVAL_MS, parseSignInOptions, signInStarter, signInTestHooks, UserInput } from "../src/signin/ipc.js";
import { LISTENER_HEADERS, signInPage } from "../src/signin/page.js";
import { MAIN_STRINGS } from "../src/i18n/main.js";

const ORIGIN = "https://notes.example.org";

interface Harness {
  signIn: BrowserSignIn;
  deps: BrowserSignInDeps;
  opened: string[];
  fetches: { url: string; init: RequestInit }[];
  signedIn: string[];
  /** What happened, in order: "fetch", "flush", "discard", "signedIn". */
  events: string[];
  current: { origin: string | null };
  /** Resolves with the address the browser was sent to, once opened. */
  nextOpen(): Promise<URL>;
}

function harness(
  overrides: Partial<BrowserSignInDeps> = {},
  respond: (init: RequestInit) => Response | Promise<Response> = () => Response.json({ ok: true }),
): Harness {
  const opened: string[] = [];
  const fetches: { url: string; init: RequestInit }[] = [];
  const signedIn: string[] = [];
  const events: string[] = [];
  const current = { origin: ORIGIN as string | null };
  let waiting: ((url: URL) => void) | null = null;
  const deps: BrowserSignInDeps = {
    openExternal: async (url) => {
      opened.push(url);
      waiting?.(new URL(url));
      waiting = null;
    },
    fetch: async (url, init) => {
      fetches.push({ url, init });
      events.push("fetch");
      return respond(init);
    },
    flushCookies: async () => void events.push("flush"),
    discardSession: async (origin) => void events.push(`discard ${origin}`),
    currentOrigin: () => current.origin,
    signedIn: (url) => {
      events.push("signedIn");
      signedIn.push(url);
    },
    page: (kind) => `<p>${kind}</p>`,
    randomBytes: (size) => randomBytes(size),
    device: { name: "Work laptop", platform: "darwin", appVersion: "0.3.0" },
    ...overrides,
  };
  return {
    signIn: new BrowserSignIn(deps),
    deps,
    opened,
    fetches,
    signedIn,
    events,
    current,
    nextOpen: () => new Promise((resolve) => (waiting = resolve)),
  };
}

/** A request to the listener, as a browser (or anything else on this computer) would send it. */
function get(redirectUri: string, query: string, options: { host?: string; method?: string; path?: string } = {}) {
  const url = new URL(redirectUri);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: url.port,
        method: options.method ?? "GET",
        path: options.path ?? `/callback${query ? "?" + query : ""}`,
        headers: { host: options.host ?? url.host },
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function back(opened: URL, extra: Record<string, string> = {}, drop: string[] = []) {
  const params = new URLSearchParams({ state: opened.searchParams.get("state")!, iss: ORIGIN, code: "ndc_code", ...extra });
  for (const name of drop) params.delete(name);
  return params.toString();
}

const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((r) => setTimeout(r, 30));
  return done;
};

afterEach(() => vi.useRealTimers());

describe("the address opened in the browser", () => {
  it("is the connected server's approval page, built only from the saved origin and values made here", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/page/1?x=1");
    const url = await h.nextOpen();
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/oauth/authorize");
    expect([...url.searchParams.keys()].sort()).toEqual(
      ["app_version", "client_id", "code_challenge", "code_challenge_method", "device_name", "platform", "redirect_uri", "response_type", "state"].sort(),
    );
    expect(url.searchParams.get("client_id")).toBe("nibloft-desktop");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d{4,5}\/callback$/);
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("device_name")).toBe("Work laptop");
    // `next` never leaves the app.
    expect(url.href).not.toContain("page");
    h.signIn.cancel();
    expect(await result).toEqual({ ok: false, code: "cancelled" });
  });

  it("listens before the browser opens", async () => {
    let reachable = false;
    const h = harness({
      openExternal: async (url) => {
        const res = await get(new URL(url).searchParams.get("redirect_uri")!, "");
        reachable = res.status === 400;
      },
    });
    const result = h.signIn.start(ORIGIN, "/");
    await vi.waitFor(() => expect(reachable).toBe(true));
    h.signIn.cancel();
    await result;
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "nibloft-desktop://launcher",
    "mailto:a@example.org",
    "https://notes.example.org/path",
    "https://user:pw@notes.example.org",
    "not a url",
  ])("is never anything but an http(s) server origin: %s", async (origin) => {
    const h = harness();
    expect(await h.signIn.start(origin, "/")).toEqual({ ok: false, code: "failed" });
    expect(h.opened).toEqual([]);
  });

  it("is built by authorizeUrl alone", () => {
    const url = authorizeUrl("http://127.0.0.1:3000", {
      redirectUri: "http://127.0.0.1:5000/callback",
      challenge: "c",
      state: "s",
      device: { name: "n", platform: "linux", appVersion: "1" },
    });
    expect(url.startsWith("http://127.0.0.1:3000/oauth/authorize?client_id=nibloft-desktop&")).toBe(true);
  });
});

describe("the listener", () => {
  it("signs in: exchanges the code with the verifier through the window's session, then shows next", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/page/1?view=2#top");
    const opened = await h.nextOpen();
    const redirectUri = opened.searchParams.get("redirect_uri")!;
    const res = await get(redirectUri, back(opened));
    expect(res.status).toBe(200);
    expect(res.body).toBe("<p>done</p>");
    for (const [name, value] of Object.entries(LISTENER_HEADERS)) expect(res.headers[name.toLowerCase()]).toBe(value);
    expect(await result).toEqual({ ok: true });
    expect(h.signedIn).toEqual([`${ORIGIN}/page/1?view=2#top`]);
    expect(h.fetches).toHaveLength(1);
    const { url, init } = h.fetches[0]!;
    expect(url).toBe(`${ORIGIN}/api/auth/desktop/token`);
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "include" });
    const body = JSON.parse(init.body as string);
    expect(body.code).toBe("ndc_code");
    expect(body.redirectUri).toBe(redirectUri);
    expect(createHash("sha256").update(body.codeVerifier).digest("base64url")).toBe(opened.searchParams.get("code_challenge"));
    // Gone with every connection: nothing more reaches it.
    await expect(get(redirectUri, back(opened))).rejects.toThrow();
  });

  it("writes the cookies to disk after the exchange succeeded, before showing the window", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    await get(opened.searchParams.get("redirect_uri")!, back(opened));
    expect(await result).toEqual({ ok: true });
    expect(h.events).toEqual(["fetch", "flush", "signedIn"]);
  });

  it("still signs in when writing the cookies fails", async () => {
    const h = harness({
      flushCookies: async () => {
        throw new Error("disk full");
      },
    });
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    await get(opened.searchParams.get("redirect_uri")!, back(opened));
    expect(await result).toEqual({ ok: true });
    expect(h.signedIn).toHaveLength(1);
  });

  it("doesn't write the cookies when the exchange failed", async () => {
    for (const respond of [() => new Response("no", { status: 400 }), () => Response.json({ ok: false }), () => Promise.reject(new Error("offline"))]) {
      const h = harness({}, respond);
      const result = h.signIn.start(ORIGIN, "/");
      const opened = await h.nextOpen();
      await get(opened.searchParams.get("redirect_uri")!, back(opened));
      expect(await result).toEqual({ ok: false, code: "failed" });
      expect(h.events).toEqual(["fetch"]);
    }
  });

  it("refuses another Host name and keeps waiting (DNS rebinding)", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const redirectUri = opened.searchParams.get("redirect_uri")!;
    const port = new URL(redirectUri).port;
    for (const host of [`localhost:${port}`, `evil.example:${port}`, "127.0.0.1", `127.0.0.1:${Number(port) + 1}`, `[::1]:${port}`]) {
      expect((await get(redirectUri, back(opened), { host })).status, host).toBe(400);
    }
    expect(await settled(result)).toBe(false);
    expect(h.fetches).toEqual([]);
    expect((await get(redirectUri, back(opened))).status).toBe(200);
    expect(await result).toEqual({ ok: true });
  });

  it("answers a wrong or missing state with 400 and keeps waiting", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const redirectUri = opened.searchParams.get("redirect_uri")!;
    for (const query of [
      back(opened, { state: "wrong" }),
      back(opened, {}, ["state"]),
      back(opened, { state: opened.searchParams.get("state")! + "x" }),
      back(opened, { state: "wrong", error: "access_denied" }, ["code"]),
    ]) {
      const res = await get(redirectUri, query);
      expect(res.status, query).toBe(400);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(await settled(result)).toBe(false);
    expect(h.fetches).toEqual([]);
    h.signIn.cancel();
    expect(await result).toEqual({ ok: false, code: "cancelled" });
  });

  it("refuses repeated or missing parameters, other paths and methods, and keeps waiting", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const redirectUri = opened.searchParams.get("redirect_uri")!;
    const state = opened.searchParams.get("state")!;
    const cases = [
      back(opened) + "&state=" + state,
      back(opened) + "&code=other",
      back(opened) + "&iss=" + encodeURIComponent(ORIGIN),
      back(opened, { error: "access_denied" }),
      back(opened, {}, ["code"]),
      back(opened, {}, ["iss"]),
    ];
    for (const query of cases) expect((await get(redirectUri, query)).status, query).toBe(400);
    expect((await get(redirectUri, "", { path: `/other?${back(opened)}` })).status).toBe(404);
    expect((await get(redirectUri, "", { path: `/callback/x?${back(opened)}` })).status).toBe(404);
    expect((await get(redirectUri, back(opened), { method: "POST" })).status).toBe(404);
    expect(await settled(result)).toBe(false);
    expect(h.fetches).toEqual([]);
    h.signIn.cancel();
    await result;
  });

  it("fails when the answer names another server", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const res = await get(opened.searchParams.get("redirect_uri")!, back(opened, { iss: "https://evil.example" }));
    expect(res.body).toBe("<p>failed</p>");
    expect(await result).toEqual({ ok: false, code: "failed" });
    expect(h.fetches).toEqual([]);
  });

  it("reports a refusal in the browser", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const res = await get(opened.searchParams.get("redirect_uri")!, back(opened, { error: "access_denied" }, ["code"]));
    expect(res.body).toBe("<p>cancelled</p>");
    expect(await result).toEqual({ ok: false, code: "denied" });
    expect(h.fetches).toEqual([]);
    expect(h.signedIn).toEqual([]);
  });

  it("fails when the server refuses the code, or answers too much", async () => {
    for (const response of [
      () => Response.json({ error: "invalid_code" }, { status: 400 }),
      () => Response.json({ ok: false }),
      () => new Response("x".repeat(100_000)),
      () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(8192)) })),
      () => Promise.reject(new Error("net::ERR_CONNECTION_REFUSED")),
    ]) {
      const h = harness({}, response);
      const result = h.signIn.start(ORIGIN, "/");
      const opened = await h.nextOpen();
      const res = await get(opened.searchParams.get("redirect_uri")!, back(opened));
      expect(res.body).toBe("<p>failed</p>");
      expect(await result).toEqual({ ok: false, code: "failed" });
      expect(h.signedIn).toEqual([]);
    }
  });

  it("ends after the timeout, and its listener with it", async () => {
    const h = harness({ timeoutMs: 50 });
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    expect(await result).toEqual({ ok: false, code: "timeout" });
    await expect(get(opened.searchParams.get("redirect_uri")!, back(opened))).rejects.toThrow();
    expect(h.signIn.active).toBe(false);
  });

  it("is cancelled, and closed, by cancel", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    h.signIn.cancel();
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    await expect(get(opened.searchParams.get("redirect_uri")!, back(opened))).rejects.toThrow();
  });

  it("runs one sign-in at a time: a new one ends the previous one", async () => {
    const h = harness();
    const first = h.signIn.start(ORIGIN, "/");
    const firstOpened = await h.nextOpen();
    const secondOpen = h.nextOpen();
    const second = h.signIn.start(ORIGIN, "/");
    expect(await first).toEqual({ ok: false, code: "cancelled" });
    const secondOpened = await secondOpen;
    expect(secondOpened.searchParams.get("state")).not.toBe(firstOpened.searchParams.get("state"));
    // The first sign-in's answer reaches nothing any more.
    await expect(get(firstOpened.searchParams.get("redirect_uri")!, back(firstOpened))).rejects.toThrow();
    expect((await get(secondOpened.searchParams.get("redirect_uri")!, back(secondOpened))).status).toBe(200);
    expect(await second).toEqual({ ok: true });
  });

  it("doesn't sign in or exchange when the window changed server meanwhile", async () => {
    const h = harness();
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    h.current.origin = "https://other.example.org";
    await get(opened.searchParams.get("redirect_uri")!, back(opened));
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    expect(h.fetches).toEqual([]);
    expect(h.signedIn).toEqual([]);
  });

  it("doesn't show next when the window changed server during the exchange", async () => {
    const holder: { h?: Harness } = {};
    const h = harness({}, () => {
      holder.h!.current.origin = null;
      return Response.json({ ok: true });
    });
    holder.h = h;
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const tab = await get(opened.searchParams.get("redirect_uri")!, back(opened));
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    expect(h.signedIn).toEqual([]);
    // Whatever the answer set in the window's cookie jar goes.
    expect(h.events).toEqual(["fetch", "flush", `discard ${ORIGIN}`]);
    expect(tab.body).toBe("<p>cancelled</p>");
  });

  it("stops the exchange when cancelled during it, and removes what it may have set", async () => {
    let signal: AbortSignal | undefined;
    const h = harness({}, (init) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    });
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const tab = get(opened.searchParams.get("redirect_uri")!, back(opened));
    await vi.waitFor(() => expect(h.fetches).toHaveLength(1));
    expect(signal!.aborted).toBe(false);
    h.signIn.cancel();
    expect(signal!.aborted).toBe(true);
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    expect((await tab).body).toBe("<p>cancelled</p>");
    expect(h.events).toEqual(["fetch", `discard ${ORIGIN}`]);
    expect(h.signedIn).toEqual([]);
  });

  it("never shows the window signed in when an exchange finishes after the sign-in ended", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A fetch that ignores the abort, as one already past the point of stopping would.
    const h = harness({}, async () => {
      await gate;
      return Response.json({ ok: true });
    });
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const tab = get(opened.searchParams.get("redirect_uri")!, back(opened));
    await vi.waitFor(() => expect(h.fetches).toHaveLength(1));
    h.signIn.cancel();
    expect(await result).toEqual({ ok: false, code: "cancelled" });
    release();
    expect((await tab).body).toBe("<p>cancelled</p>");
    expect(h.signedIn).toEqual([]);
    expect(h.events.at(-1)).toBe(`discard ${ORIGIN}`);
  });

  it("handles one answer only", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({}, async () => {
      await gate;
      return Response.json({ ok: true });
    });
    const result = h.signIn.start(ORIGIN, "/");
    const opened = await h.nextOpen();
    const redirectUri = opened.searchParams.get("redirect_uri")!;
    const first = get(redirectUri, back(opened));
    await vi.waitFor(() => expect(h.fetches).toHaveLength(1));
    expect((await get(redirectUri, back(opened))).status).toBe(400);
    release();
    expect((await first).status).toBe(200);
    expect(await result).toEqual({ ok: true });
    expect(h.fetches).toHaveLength(1);
  });

  it("fails when the browser can't be opened", async () => {
    const h = harness({ openExternal: async () => Promise.reject(new Error("no browser")) });
    expect(await h.signIn.start(ORIGIN, "/")).toEqual({ ok: false, code: "failed" });
  });
});

describe("where the window goes afterwards", () => {
  it.each([
    ["/page/1", "/page/1"],
    ["/page/1?x=1#y", "/page/1?x=1#y"],
    ["/", "/"],
    [undefined, "/"],
    ["", "/"],
    ["page/1", "/"],
    ["//evil.example/x", "/"],
    ["/\\evil.example", "/"],
    ["\\\\evil.example", "/"],
    ["https://evil.example/", "/"],
    ["javascript:alert(1)", "/"],
    ["/x\nSet-Cookie: a=b", "/"],
    ["/x\ty", "/"],
    [42, "/"],
    ["/" + "a".repeat(3000), "/"],
  ])("%j → %s", (next, expected) => {
    expect(safeNext(next, ORIGIN)).toBe(expected);
  });

  it("checks server origins", () => {
    expect(serverOrigin("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(serverOrigin("https://notes.example.org")).toBe(ORIGIN);
    expect(serverOrigin("https://notes.example.org/")).toBeNull();
    expect(serverOrigin("ftp://notes.example.org")).toBeNull();
  });
});

describe("reading the server's answer", () => {
  it("stops at the limit, declared or not", async () => {
    expect(await readCapped(new Response("hello"), 10)).toBe("hello");
    await expect(readCapped(new Response("x".repeat(11)), 10)).rejects.toThrow();
    await expect(readCapped(new Response("small", { headers: { "content-length": "999999" } }), 10)).rejects.toThrow();
  });
});

describe("what a page may ask", () => {
  const starter = (overrides: Partial<Parameters<typeof signInStarter>[0]> = {}) => {
    const start = vi.fn(async () => ({ ok: true }) as const);
    let now = 10_000;
    // By default the person clicked right before every call, as the preload requires.
    let input: number | null = null;
    const fn = signInStarter({ origin: () => ORIGIN, focused: () => true, now: () => now, start, lastInputAt: () => input ?? now, ...overrides });
    return {
      fn,
      start,
      advance: (ms: number) => (now += ms),
      /** From now on, the last input was at this time (no more clicks). */
      lastInput: (at: number) => (input = at),
    };
  };

  it("starts from a focused window, with the server's origin and the page's next", async () => {
    const { fn, start } = starter();
    expect(await fn({ next: "/page/1" })).toEqual({ ok: true });
    expect(start).toHaveBeenCalledWith(ORIGIN, "/page/1");
  });

  it("refuses an unfocused window, the picker, and starts too close together", async () => {
    expect(await starter({ focused: () => false }).fn({})).toEqual({ ok: false, code: "busy" });
    expect(await starter({ origin: () => null }).fn({})).toEqual({ ok: false, code: "busy" });
    const { fn, start, advance } = starter();
    await fn({});
    expect(await fn({})).toEqual({ ok: false, code: "busy" });
    advance(1999);
    expect(await fn({})).toEqual({ ok: false, code: "busy" });
    advance(1);
    expect(await fn({})).toEqual({ ok: true });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("waits twice as long each time when nobody clicked or typed in the window since the previous start", async () => {
    const { fn, start, advance, lastInput } = starter();
    lastInput(-Infinity);
    expect(await fn({})).toEqual({ ok: true });
    // 2 seconds after a click; without one, twice the previous wait.
    let wait = 4000;
    for (let i = 0; i < 12; i++) {
      advance(wait - 1);
      expect(await fn({}), `wait ${wait}`).toEqual({ ok: false, code: "busy" });
      advance(1);
      expect(await fn({}), `wait ${wait}`).toEqual({ ok: true });
      wait = Math.min(wait * 2, MAX_SIGN_IN_INTERVAL_MS);
    }
    expect(wait).toBe(MAX_SIGN_IN_INTERVAL_MS);
    const starts = start.mock.calls.length;
    // A click resets it.
    lastInput(advance(1));
    advance(2000);
    expect(await fn({})).toEqual({ ok: true });
    expect(start).toHaveBeenCalledTimes(starts + 1);
  });

  it("counts clicks, key presses and taps as input, not mouse moves or scrolling", () => {
    const input = new UserInput();
    for (const type of ["mouseMove", "mouseWheel", "mouseUp", "keyUp", "char"]) input.note(type, 5);
    expect(input.lastAt).toBe(-Infinity);
    for (const [type, at] of [
      ["mouseDown", 1],
      ["rawKeyDown", 2],
      ["keyDown", 3],
      ["touchStart", 4],
      ["gestureTap", 6],
    ] as const) {
      input.note(type, at);
      expect(input.lastAt).toBe(at);
    }
  });

  it("takes the focus from other apps once per input in the window", () => {
    const input = new UserInput();
    const may = focusGate(input);
    expect(may(100)).toBe(true);
    expect(may(200)).toBe(false);
    expect(may(300)).toBe(false);
    input.note("mouseDown", 350);
    expect(may(400)).toBe(true);
    expect(may(500)).toBe(false);
  });

  it("takes only { next?: string }", () => {
    expect(parseSignInOptions(undefined)).toEqual({});
    expect(parseSignInOptions({ next: "/x", other: 1 })).toEqual({ next: "/x" });
    for (const bad of ["/x", 1, [], { next: 1 }, { next: "a".repeat(3000) }]) expect(() => parseSignInOptions(bad)).toThrow();
  });

  it("has test hooks in development runs only", () => {
    const env = { NIBLOFT_DESKTOP_SIGNIN_URL_FILE: "/tmp/url.txt", NIBLOFT_DESKTOP_SIGNIN_TIMEOUT_MS: "1000" };
    expect(signInTestHooks(true, env)).toEqual({ urlFile: null, timeoutMs: undefined });
    expect(signInTestHooks(false, env)).toEqual({ urlFile: "/tmp/url.txt", timeoutMs: 1000 });
    expect(signInTestHooks(false, { NIBLOFT_DESKTOP_SIGNIN_TIMEOUT_MS: "soon" })).toEqual({ urlFile: null, timeoutMs: undefined });
  });

  it("names this computer without controls", () => {
    expect(deviceName("Work-Laptop.local")).toBe("Work-Laptop");
    expect(deviceName("a\u202Eb\u0007c")).toBe("abc");
    expect(deviceName("", "Nibloft")).toBe("Nibloft");
    expect(deviceName("x".repeat(200))).toHaveLength(80);
  });
});

describe("the page in the browser tab", () => {
  it("is static, localised and escaped", () => {
    const html = signInPage("done", MAIN_STRINGS.fr, "<Nibloft>", "fr");
    expect(html).toContain("Connecté à &#60;Nibloft&#62;");
    expect(html).not.toContain("<script");
    expect(html).toContain('lang="fr"');
    expect(signInPage("cancelled", MAIN_STRINGS.en, "Nibloft", "en")).toContain(MAIN_STRINGS.en.signInCancelledTitle);
    expect(signInPage("failed", MAIN_STRINGS.en, "Nibloft", "en")).toContain(MAIN_STRINGS.en.signInFailedTitle);
  });

  it("allows its own style only", () => {
    const html = signInPage("done", MAIN_STRINGS.en, "Nibloft", "en");
    const style = /<style>(.*?)<\/style>/.exec(html)![1]!;
    const hash = createHash("sha256").update(style).digest("base64");
    expect(LISTENER_HEADERS["Content-Security-Policy"]).toContain(`style-src 'sha256-${hash}'`);
    expect(LISTENER_HEADERS["Content-Security-Policy"]).toMatch(/^default-src 'none'/);
  });
});
