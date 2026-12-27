import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { COMPRESSED_ROUTES, compressAnswers } from "../src/compression.js";

const BROWSER = "gzip, deflate, br, zstd";
const SCRIPT = `export const text = "${"nibloft ".repeat(500)}";`;
const PAGE = `<!doctype html><html><head><title>Nibloft</title></head><body>${"<p>text</p>".repeat(200)}</body></html>`;

let app: FastifyInstance;
let boris: Client;
let webDir: string;

beforeEach(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-web-"));
  fs.mkdirSync(path.join(webDir, "assets"));
  const write = (name: string, data: string | Buffer) => fs.writeFileSync(path.join(webDir, name), data);
  write("index.html", PAGE);
  // A copy the build never makes: the page is made for each request, so it must not be sent.
  write("index.html.br", brotliCompressSync("stale"));
  write("assets/index-abc.js", SCRIPT);
  write("assets/index-abc.js.br", brotliCompressSync(SCRIPT));
  write("assets/index-abc.js.gz", gzipSync(SCRIPT));
  write("assets/plain-abc.js", SCRIPT);
  write("sw.js", SCRIPT);
  write("sw.js.br", brotliCompressSync(SCRIPT));
  app = await makeApp(undefined, { WEB_DIR: webDir });
  boris = await setupAdmin(app);
});
afterEach(async () => {
  await app.close();
  fs.rmSync(webDir, { recursive: true, force: true });
});

const get = (url: string, encoding?: string, headers: Record<string, string> = {}) =>
  boris.request("GET", url, undefined, { ...(encoding !== undefined && { "accept-encoding": encoding }), ...headers });

describe("built files", () => {
  it("are sent as the compressed copy the browser takes, with the same headers", async () => {
    for (const [accepts, encoding, open] of [
      [BROWSER, "br", brotliDecompressSync],
      ["gzip, deflate", "gzip", gunzipSync],
      [undefined, undefined, (data: Buffer) => data],
      ["identity", undefined, (data: Buffer) => data],
      ["identity;q=1, *;q=0", undefined, (data: Buffer) => data],
    ] as const) {
      const res = await get("/assets/index-abc.js", accepts);
      expect(res.statusCode, accepts).toBe(200);
      expect(res.headers["content-encoding"], accepts).toBe(encoding);
      expect(open(res.rawPayload).toString(), accepts).toBe(SCRIPT);
      expect(res.headers["content-type"], accepts).toMatch(/^(text|application)\/javascript/);
      expect(res.headers["cache-control"], accepts).toBe("public, max-age=31536000, immutable");
      expect(String(res.headers.vary).toLowerCase(), accepts).toBe("accept-encoding");
    }
    expect((await get("/sw.js", BROWSER)).headers).toMatchObject({ "content-encoding": "br", "cache-control": "no-cache" });
  });

  it("are sent as they are without a compressed copy, which has no address of its own", async () => {
    const plain = await get("/assets/plain-abc.js", BROWSER);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body).toBe(SCRIPT);
    expect((await get("/assets/index-abc.js.br", BROWSER)).statusCode).toBe(404);
  });

  it("still answer ranges and not modified", async () => {
    const part = await get("/assets/index-abc.js", undefined, { range: "bytes=0-5" });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe(SCRIPT.slice(0, 6));
    const etag = String((await get("/assets/index-abc.js", BROWSER)).headers.etag);
    expect((await get("/assets/index-abc.js", BROWSER, { "if-none-match": etag })).statusCode).toBe(304);
    // Each copy has its own tag.
    expect((await get("/assets/index-abc.js", undefined, { "if-none-match": etag })).statusCode).toBe(200);
  });

  it("don't include the page, which is made for each request", async () => {
    await boris.put("/api/admin/settings", { appName: "Acme" });
    for (const url of ["/", "/index.html", "/login"]) {
      const res = await get(url, BROWSER);
      expect(res.headers).toMatchObject({ "content-encoding": "br", "cache-control": "no-cache", vary: "accept-encoding" });
      expect(brotliDecompressSync(res.rawPayload).toString(), url).toContain("<title>Acme</title>");
    }
    await boris.put("/api/admin/settings", { appName: "" });
  });
});

describe("answers of the API", () => {
  it("are compressed from 1 kB when the client takes it", async () => {
    const space = await boris.personalWorkspace();
    for (let i = 0; i < 12; i++) await boris.createPage(space, `Page ${i}`);
    const url = `/api/workspaces/${space}/pages`;
    const plain = await get(url);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("accept-encoding");
    const br = await get(url, BROWSER);
    expect(br.headers).toMatchObject({ "content-encoding": "br", vary: "accept-encoding", "content-length": String(br.rawPayload.length) });
    expect(br.rawPayload.length).toBeLessThan(plain.rawPayload.length / 2);
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);
    const gz = await get(url, "br;q=0, gzip;q=0.5");
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.rawPayload).toString()).toBe(plain.body);
    expect((await get(url, "br;q=0, gzip;q=0.0")).headers["content-encoding"]).toBeUndefined();
    const head = await boris.request("HEAD", url, undefined, { "accept-encoding": BROWSER });
    expect(head.headers["content-length"]).toBe(br.headers["content-length"]);

    const small = await get("/api/health", BROWSER);
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.headers.vary).toBeUndefined();
  });

  it("keep the version tag of a database, and an empty not modified", async () => {
    const id = (await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId: null, title: "Tasks" })).json().database.id;
    for (let i = 0; i < 10; i++) await boris.post(`/api/databases/${id}/rows`, { values: {}, title: `Row ${i}` });
    const url = `/api/databases/${id}`;
    const plain = await get(url);
    const compressed = await get(url, BROWSER);
    expect(compressed.headers["content-encoding"]).toBe("br");
    expect(compressed.headers.etag).toBe(plain.headers.etag);
    expect(compressed.headers.etag).toMatch(/^W\//);
    const again = await get(url, BROWSER, { "if-none-match": compressed.headers.etag! });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    expect(again.headers["content-encoding"]).toBeUndefined();
    expect(again.headers.vary).toBe("accept-encoding");
  });

  it("are compressed on the listed routes only", async () => {
    // Every listed route exists, and none of them is of a kind that answers with a secret.
    for (const url of COMPRESSED_ROUTES) {
      expect(app.hasRoute({ method: "GET", url }) || app.hasRoute({ method: "GET", url: `${url}/` }), url).toBe(true);
      expect(url).not.toMatch(/\/(?:admin|ai|auth|automations|calendar-feeds|forms|guests|invitations|machine|mobile|oauth|public-link|setup|tokens)\b/);
    }

    // Real answers, made long enough.
    const workspaceIds = [await boris.personalWorkspace()];
    for (let i = 0; i < 12; i++) {
      expect((await boris.post("/api/tokens", { name: `Token ${i}`, workspaceIds, readOnly: true, expiresInDays: null })).statusCode).toBe(200);
    }
    const tokens = await get("/api/tokens", BROWSER);
    expect(tokens.rawPayload.length).toBeGreaterThan(1024);
    expect(tokens.headers["content-encoding"]).toBeUndefined();

    // A route nobody listed, a write, and a refusal, at length.
    const long = Fastify();
    compressAnswers(long);
    const answer = { text: "text ".repeat(1000) };
    long.get("/api/new", async () => answer);
    long.get("/api/pages/:id", async () => answer);
    long.post("/api/workspaces", async () => answer);
    long.get("/api/workspaces", async (_req, reply) => reply.code(403).send(answer));
    const ask = async (method: "GET" | "POST", url: string) =>
      (await long.inject({ method, url, headers: { "accept-encoding": BROWSER } })).headers["content-encoding"];
    expect(await ask("GET", "/api/pages/1")).toBe("br");
    expect(await ask("GET", "/api/new")).toBeUndefined();
    expect(await ask("POST", "/api/workspaces")).toBeUndefined();
    expect(await ask("GET", "/api/workspaces")).toBeUndefined();
    await long.close();
  });

  it("are not compressed when they hold a webhook address or a public link", async () => {
    const space = await boris.personalWorkspace();
    const button = { label: "Go", steps: [{ type: "webhook", url: "https://hooks.example.com/secret" }] };
    const text = Array.from({ length: 60 }, () => ({ type: "paragraph", content: [{ type: "text", text: "Some ordinary text" }] }));
    const pageWith = async (block: object) => {
      const page = await boris.createPage(space, "Page");
      expect((await boris.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [block, ...text] } })).statusCode).toBe(200);
      return page;
    };
    const encodingOf = async (url: string, holds: string) => {
      const plain = await get(url);
      expect(plain.statusCode, url).toBe(200);
      expect(plain.rawPayload.length, url).toBeGreaterThan(1024);
      expect(plain.body.includes(holds), url).toBe(true);
      return (await get(url, BROWSER)).headers["content-encoding"];
    };

    const id = (await boris.post("/api/databases", { workspaceId: space, parentId: null, title: "Tasks" })).json().database.id;
    for (let i = 0; i < 10; i++) await boris.post(`/api/databases/${id}/rows`, { values: {}, title: `Row ${i}` });
    expect(await encodingOf(`/api/databases/${id}`, "Row 1")).toBe("br");
    expect((await boris.post(`/api/databases/${id}/properties`, { name: "Go", type: "button", config: { button } })).statusCode).toBe(200);
    expect(await encodingOf(`/api/databases/${id}`, "hooks.example.com/secret")).toBeUndefined();

    const hooked = await pageWith({ type: "buttonBlock", attrs: { id: "b1", config: button } });
    expect(await encodingOf(`/api/pages/${hooked}/content`, "hooks.example.com/secret")).toBeUndefined();

    const boundary = "----nibloft";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\ntext\r\n--${boundary}--\r\n`;
    const shared = await pageWith(text[0]!);
    const token = (await boris.put(`/api/pages/${shared}/public-link`, {})).json().link.token;
    expect(await encodingOf(`/api/public/${token}/pages/${shared}`, "ordinary")).toBe("br");
    const upload = await boris.request("POST", `/api/pages/${shared}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    const file = { type: "fileAttachment", attrs: { url: upload.json().attachment.url, name: "a.txt" } };
    expect((await boris.put(`/api/pages/${shared}/content`, { content: { type: "doc", content: [file, ...text] } })).statusCode).toBe(200);
    expect(await encodingOf(`/api/public/${token}/pages/${shared}`, `/api/public/${token}/`)).toBeUndefined();
  });

  it("include the browser code of plugins", async () => {
    const url = "/api/plugins/timer/client.js";
    const plain = await get(url);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    const br = await get(url, BROWSER);
    expect(br.headers).toMatchObject({ "content-encoding": "br", vary: "accept-encoding", "content-type": plain.headers["content-type"] });
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);
  });

  it("leave files, and answers whose tag names their exact bytes, alone", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Files");
    const boundary = "----nibloft";
    const text = "text ".repeat(1000);
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--\r\n`;
    const upload = await boris.request("POST", `/api/pages/${page}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    const file = await get(upload.json().attachment.url, BROWSER);
    expect(file.headers["content-encoding"]).toBeUndefined();
    expect(file.headers["content-length"]).toBe(String(text.length));
    expect(file.body).toBe(text);

    const tagged = Fastify();
    compressAnswers(tagged);
    tagged.get("/api/pages/:id", async (_req, reply) => reply.header("etag", '"team-1"').send({ text }));
    const res = await tagged.inject({ url: "/api/pages/1", headers: { "accept-encoding": BROWSER } });
    expect(res.headers["content-encoding"]).toBeUndefined();
    await tagged.close();
  });

  it("leave the stream of live events alone: each event arrives at once", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const leave = new AbortController();
    const res = await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/events`, {
      headers: { cookie: boris.cookie, "accept-encoding": BROWSER },
      signal: leave.signal,
    });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("content-encoding")).toBeNull();
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toMatch(/^retry: 5000\n\n/);
    await boris.createPage(await boris.personalWorkspace(), "New");
    app.liveEvents.flush();
    // An event still waiting from the account's creation may come first.
    let events = "";
    while (!events.includes('"type":"pages"')) events += (await reader.read()).value;
    leave.abort();
  });
});
