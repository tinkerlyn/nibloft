import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import * as Y from "yjs";
import { isBareUrl, linkCards, linkHref, normalizeHref, safeHref, tIn } from "@nibloft/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { extractLinkMeta, fallbackPreview, fetchLinkPreview } from "../src/link-preview.js";
import { toMarkdown } from "../src/markdown.js";
import { parseHtml } from "../src/html-in.js";
import { checkContent, ContentError, parseInline } from "../src/markdown-in.js";
import { prosemirrorToText, setProsemirrorJSON, yDocToProsemirrorJSON, type ProseMirrorNode } from "../src/collab.js";
import type { OutboundResponse } from "../src/net.js";

const links = { file: () => null, page: () => null };
const page = (content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
const chip = (href: string, title: string, icon: string | null = null): ProseMirrorNode => ({ type: "linkChip", attrs: { href, title, icon } });
const cards = (list: unknown[]): ProseMirrorNode => ({ type: "linkCards", attrs: { cards: list } });

describe("link addresses", () => {
  it("keep what was typed, made usable", () => {
    expect(normalizeHref("example.com/a")).toBe("https://example.com/a");
    expect(normalizeHref(" https://example.com ")).toBe("https://example.com");
    expect(normalizeHref("someone@example.com")).toBe("mailto:someone@example.com");
    expect(normalizeHref("/page/123")).toBe("/page/123");
    expect(normalizeHref("localhost:3000/x")).toBe("https://localhost:3000/x");
    expect(normalizeHref("//example.com/a")).toBe("https://example.com/a");
    for (const bad of ["", "javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,x", "two words"]) expect(normalizeHref(bad), bad).toBeNull();
  });

  it("are only drawn when they can't run code", () => {
    expect(safeHref("https://example.com")).toBe("https://example.com");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    for (const bad of ["javascript:alert(1)", " JavaScript:x", "data:x", "//evil.example", 42, null]) expect(safeHref(bad), String(bad)).toBeUndefined();
  });

  it("rejects ambiguous paths and interrupted schemes", () => {
    expect(safeHref("//evil.com")).toBeUndefined();
    expect(linkHref("//evil.com")).toBeNull();
    for (const bad of ["/\\evil.com", "/%5Cevil.com", "/%2fevil.com", "\\\\evil.com", "/\t/evil.com", "/\n\\evil.com", "java\tscript:", "java\nscript:"]) {
      expect(safeHref(bad), bad).toBeUndefined();
      expect(normalizeHref(bad), bad).toBeNull();
      expect(linkHref(bad), bad).toBeNull();
    }
    for (const path of ["/", "/page/abc?view=1#heading", "/docs/team%20notes", "#heading"]) {
      expect(safeHref(path)).toBe(path);
      expect(normalizeHref(path)).toBe(path);
      expect(linkHref(path)).toBe(path);
    }
  });

  it("keeps safe text link destinations through JSON import and Markdown export", () => {
    const textWithHref = (text: string, href: string): ProseMirrorNode => ({ type: "text", text, marks: [{ type: "link", attrs: { href } }] });
    const doc = page([
      { type: "paragraph", content: [textWithHref("Unsafe", "/\\evil.com"), { type: "text", text: " " }, textWithHref("Notes", "/page/notes")] },
    ]);
    expect(toMarkdown(doc, links)).toBe("Unsafe [Notes](/page/notes)");
    expect(toMarkdown(checkContent(doc, "reader"), links)).toBe("Unsafe [Notes](/page/notes)");
  });

  it("uses the same destinations when importing Markdown and HTML links", () => {
    const markdown = parseInline("[Unsafe](/%5Cevil.com) [Notes](/page/notes)");
    expect(toMarkdown(page([{ type: "paragraph", content: markdown }]), links)).toBe("Unsafe [Notes](/page/notes)");
    const { doc } = parseHtml('<p><a href="/&#92;evil.com">Unsafe</a> <a href="/page/notes">Notes</a></p>');
    expect(toMarkdown(doc, links)).toBe("Unsafe [Notes](/page/notes)");
  });

  it("are recognised when pasted alone", () => {
    expect(isBareUrl("https://example.com/a?b=c")).toBe(true);
    expect(isBareUrl("see https://example.com")).toBe(false);
    expect(isBareUrl("example.com")).toBe(false);
  });

  it("cards keep only what they can have", () => {
    expect(linkCards([{ href: "https://a.example", title: "A", image: 3, extra: "x" }, null, "x"])).toEqual([
      { href: "https://a.example", title: "A", description: "", image: null, icon: null },
    ]);
    expect(linkCards("nope")).toEqual([]);
  });
});

describe("link previews", () => {
  const base = new URL("https://www.example.com/articles/1");

  it("read the page's title, description, image and icon", () => {
    const html = `<html><head>
      <title>Plain title</title>
      <meta property="og:title" content="Open &amp; Graph">
      <meta name="description" content="What it is about">
      <meta property="og:image" content="/img/cover.png">
      <meta property="og:site_name" content="Example">
      <link rel="apple-touch-icon" href="/touch.png">
      <link rel="shortcut icon" href="/favicon.png">
    </head></html>`;
    expect(extractLinkMeta(html, base)).toEqual({
      url: base.href,
      title: "Open & Graph",
      description: "What it is about",
      image: "https://www.example.com/img/cover.png",
      icon: "https://www.example.com/favicon.png",
      site: "Example",
    });
  });

  it("fall back on the address itself", () => {
    expect(extractLinkMeta("<p>nothing</p>", base)).toEqual({ ...fallbackPreview(base), url: base.href });
    expect(fallbackPreview(base)).toMatchObject({ title: "example.com", icon: "https://www.example.com/favicon.ico", image: null });
    // An image that would run code is left out.
    expect(extractLinkMeta(`<meta property="og:image" content="javascript:alert(1)">`, base).image).toBeNull();
  });

  it("are read through the guarded request, and survive a failure", async () => {
    const html = Buffer.from(`<title>Caf\xe9</title>`, "latin1");
    const answer = (body: Buffer, type: string): OutboundResponse => ({
      status: 200,
      ok: true,
      url: new URL("https://latin.example/"),
      headers: { "content-type": type },
      body,
    });
    expect((await fetchLinkPreview(new URL("https://latin.example/"), { request: async () => answer(html, "text/html; charset=iso-8859-1") })).title).toBe(
      "Café",
    );
    const failing = await fetchLinkPreview(new URL("https://down.example/x"), {
      request: async () => {
        throw new Error("refused");
      },
    });
    expect(failing).toMatchObject({ title: "down.example", url: "https://down.example/x" });
  });

  it("read on the local network are kept apart from everyone else's, both ways", async () => {
    const url = new URL("http://nas.example/");
    const asked: unknown[] = [];
    const read = (title: string, opts: { allowPrivate?: boolean }) =>
      fetchLinkPreview(url, {
        ...opts,
        request: async (_target, options) => {
          asked.push(options?.allowPrivate);
          return { status: 200, ok: true, url, headers: { "content-type": "text/html" }, body: Buffer.from(`<title>${title}</title>`) };
        },
      }).then((preview) => preview.title);
    expect(await read("Local", { allowPrivate: true })).toBe("Local");
    expect(await read("Internet", {})).toBe("Internet");
    // Both from what was kept.
    expect(await read("Again", { allowPrivate: true })).toBe("Local");
    expect(await read("Again", { allowPrivate: false })).toBe("Internet");
    expect(asked).toEqual([true, false]);
  });

  it("never follow a page on the internet to the local network, unless allowed", async () => {
    const reached: string[] = [];
    const server = http.createServer((req, res) => {
      reached.push(req.url!);
      if (req.url === "/go") return res.writeHead(302, { location: `http://127.0.0.1:${port}/local` }).end();
      res.writeHead(200, { "content-type": "text/html" }).end("<title>Local page</title>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    // The test's server stands in for the site on the internet; everything else is the real request.
    const request = http.request;
    const spy = vi
      .spyOn(http, "request")
      .mockImplementation(((url: URL, ...rest: [http.RequestOptions, () => void]) =>
        request(url.hostname === "public.example" ? new URL(`http://127.0.0.1:${port}/go`) : url, ...rest)) as typeof http.request);
    try {
      const url = new URL("http://public.example/");
      expect((await fetchLinkPreview(url)).title).toBe("public.example");
      expect(reached).toEqual(["/go"]);
      expect((await fetchLinkPreview(url, { allowPrivate: true })).title).toBe("Local page");
      expect(reached).toEqual(["/go", "/go", "/local"]);
    } finally {
      spy.mockRestore();
      server.close();
    }
  });

  it("leave a broken character code as it is written", () => {
    expect(extractLinkMeta("<title>Odd &#x110000; &#65;</title>", base).title).toBe("Odd &#x110000; A");
  });
});

describe("link chips and cards", () => {
  const doc = page([
    { type: "paragraph", content: [{ type: "text", text: "See " }, chip("https://example.com", "Example [site]")] },
    cards([
      { href: "https://a.example", title: "Alpha", description: "First one", image: null, icon: null },
      { href: "javascript:alert(1)", title: "Bad", description: "", image: null, icon: null },
    ]),
  ]);

  it("are exported to Markdown as links", () => {
    expect(toMarkdown(doc, links)).toBe("See [Example \\[site\\]](https://example.com)\n\n- [Alpha](https://a.example) — First one\n- Bad");
  });

  it("pass the content check as the editor stores them", () => {
    const stored = page([
      { type: "paragraph", content: [chip("https://example.com", "Example", "📘"), chip("/page/notes", "Notes"), chip("", "No address yet")] },
      cards([
        { href: "https://a.example", title: "Alpha", description: "First one", image: "/api/attachments/a.png", icon: "https://a.example/favicon.ico" },
        { href: "mailto:a@example.com", title: "Beta", description: "", image: null, icon: null },
      ]),
    ]);
    expect(checkContent(stored, "someone")).toEqual(stored);
  });

  it("are refused with an address ordinary links can't have, and keep only what they can have", () => {
    for (const href of ["javascript:alert(1)", " JavaScript:x", "java\tscript:x", "data:text/html,x", "//evil.example", "/\\evil.example", 42]) {
      expect(
        () => checkContent(page([{ type: "paragraph", content: [{ type: "linkChip", attrs: { href, title: "Bad" } }] }]), "someone"),
        String(href),
      ).toThrow(ContentError);
      if (typeof href === "string")
        expect(() => checkContent(page([cards([{ href: "https://a.example" }, { href, title: "Bad" }])]), "someone"), href).toThrow(ContentError);
    }
    const odd = page([
      { type: "paragraph", content: [{ type: "linkChip", attrs: { href: "https://a.example", title: { a: 1 }, icon: 3 } }] },
      cards([{ href: "https://a.example", title: 3, image: "javascript:alert(1)", extra: "x" }, null]),
      { type: "linkCards", attrs: { cards: "nope" } },
    ]);
    expect(checkContent(odd, "someone")).toEqual(
      page([
        { type: "paragraph", content: [chip("https://a.example", "")] },
        cards([{ href: "https://a.example", title: "", description: "", image: null, icon: null }]),
        cards([]),
      ]),
    );
  });

  it("are found by search", () => {
    expect(prosemirrorToText(doc)).toBe("See Example [site]\nAlpha First one\nBad");
  });

  it("keep their cards through the shared document", () => {
    const y = new Y.Doc();
    setProsemirrorJSON(y, doc);
    expect(linkCards(yDocToProsemirrorJSON(y).content?.[1]?.attrs?.cards)).toHaveLength(2);
  });
});

describe("GET /api/link-preview", () => {
  let app: FastifyInstance;
  let boris: Client;
  beforeEach(async () => {
    app = await makeApp();
    boris = await setupAdmin(app);
  });
  afterEach(async () => {
    await app.close();
  });

  it("needs a session and a web address, and never reads the local network", async () => {
    expect((await app.inject({ method: "GET", url: "/api/link-preview?url=https://example.com" })).statusCode).toBe(401);
    expect((await boris.get("/api/link-preview?url=javascript:alert(1)")).statusCode).toBe(400);
    expect((await boris.get("/api/link-preview?url=nope")).statusCode).toBe(400);
    const local = await boris.get(`/api/link-preview?url=${encodeURIComponent("http://127.0.0.1:1/secret")}`);
    expect(local.statusCode).toBe(200);
    expect(local.json().preview).toMatchObject({ title: "127.0.0.1", description: "", image: null });
  });

  it("allows each person sixty a minute, whoever else is at their address", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    // Refused without a request, as it is on this machine.
    const preview = (client: Client) => client.get(`/api/link-preview?url=${encodeURIComponent("http://127.0.0.1/")}`);
    for (let i = 0; i < 60; i++) expect((await preview(alice)).statusCode).toBe(200);
    const refused = await preview(alice);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "too_many_requests", message: tIn("fr", "error.tooManyRequests") });
    expect((await preview(boris)).statusCode).toBe(200);
  });
});
