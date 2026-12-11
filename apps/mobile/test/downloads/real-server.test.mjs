import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeContent } from "../../../server/src/collab.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { fixture, hash } from "./fixtures";

it("real S07 and S08 routes seed browser recents, read a snapshot and delta, and verify an embedded ranged file", async () => {
  const local = await startConnectionServers();
  const root = await mkdtemp(join(tmpdir(), "nibloft-r04-server-"));
  let f;
  try {
    const instance = local.instances[0];
    const browser = new Client(instance.app);
    browser.cookie = instance.cookie;
    const workspace = await browser.personalWorkspace();
    const pageId = await browser.createPage(workspace, "Offline research");
    const file = Buffer.alloc(1024 ** 2 + 19, 57);
    const boundary = "r04-asset";
    const upload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.txt"\r\nContent-Type: text/plain\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const result = await browser.post(`/api/pages/${pageId}/attachments`, upload, { "content-type": `multipart/form-data; boundary=${boundary}` });
    expect(result.statusCode, result.body).toBe(200);
    const { attachment } = result.json();
    const document = (text) => ({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href: attachment.url } }] }] }],
    });
    await writeContent(instance.app.collab, instance.app.db, pageId, document("First version"));
    expect((await browser.get(`/api/pages/${pageId}`)).statusCode).toBe(200);

    let catalog = { profiles: [], accounts: [] };
    const credentials = new Map();
    const ranges = [];
    const snapshots = [];
    const ca = await readFile(local.caPath);
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => {
          catalog = structuredClone(value);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(credentials.get(key) ?? null),
        write: async (key, value) => {
          credentials.set(key, structuredClone(value));
        },
        remove: async (key) => {
          credentials.delete(key);
        },
      },
      transport: (input) => {
        if (input.url.includes("/documents/snapshot?")) snapshots.push(new URL(input.url).searchParams.has("stateVector"));
        return local.transport(input);
      },
      assetTransport: ({ url, method, headers, signal }) =>
        new Promise((resolve, reject) => {
          ranges.push(headers.range);
          const req = request(url, { method, headers, ca, signal, agent: false }, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () => {
              const bytes = Buffer.concat(chunks);
              const ok = res.statusCode >= 200 && res.statusCode < 300;
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: ok ? "" : bytes.toString("utf8"),
                asset: ok
                  ? {
                      base64: bytes.toString("base64"),
                      contentType: res.headers["content-type"],
                      contentRange: res.headers["content-range"],
                    }
                  : undefined,
              });
            });
          });
          req.on("error", reject);
          req.end();
        }),
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => Buffer.from(hash(Buffer.from(value)), "hex").toString("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "r04-real" }),
    });
    const profile = await client.connectServer(instance.issuer);
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
    const wire = downloadWire(client, identity, [], undefined, async (bytes) => hash(bytes));
    f = await fixture(root, { wire, at: Date.now() });
    const engine = SyncEngine.open(f.replica, {
      transport: connectionTransport(client, identity),
      digest: async (text) => Buffer.from(hash(Buffer.from(text)), "hex"),
      randomBytes,
    });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.queue.wake();
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get(pageId)?.readiness).toEqual({ status: "ready" });
    expect(await readFile(await f.queue.readAsset(pageId, attachment.id))).toEqual(file);
    expect(ranges).toEqual(["bytes=0-1048575", "bytes=1048576-1048594"]);
    const first = await f.queue.readDocument(pageId);
    await writeContent(instance.app.collab, instance.app.db, pageId, document("Second version"));
    const stale = [];
    const stop = f.queue.subscribe(() => stale.push(f.queue.getSnapshot().pages.get(pageId)?.readiness.status));
    f.tick(300_000);
    await f.queue.settled();
    stop();
    expect(stale).toContain("stale");
    expect(f.queue.getSnapshot().pages.get(pageId)?.readiness).toEqual({ status: "ready" });
    expect((await f.queue.readDocument(pageId)).version).not.toBe(first.version);
    expect(snapshots).toEqual([false, true]);

    const quoteId = await browser.createPage(workspace, "Linked passage");
    await writeContent(instance.app.collab, instance.app.db, quoteId, {
      type: "doc",
      content: [{ type: "fileQuote", attrs: { attachmentId: attachment.id, quote: "A quoted passage", page: 0 } }],
    });
    const data = await f.replica.read("SELECT watermark FROM sync_catalog");
    const quoteRequest = { pageId: quoteId, generation: JSON.parse(data[0].watermark).incarnation, signal: new AbortController().signal };
    const quoteWithoutSource = await wire.bodies.get("document").fetch(quoteRequest);
    expect(quoteWithoutSource.dependencies).toEqual(["#attachment:" + attachment.id]);
    expect(quoteWithoutSource.requiredAssets).toEqual([attachment.id]);
    const withSource = downloadWire(
      client,
      identity,
      [],
      async (id) => (id === attachment.id ? pageId : null),
      async (bytes) => hash(bytes),
    );
    const quote = await withSource.bodies.get("document").fetch(quoteRequest);
    expect(quote.dependencies).toEqual([pageId]);
  } finally {
    await f?.close();
    await local.close();
    await removeTestTempDir(root);
  }
}, 70_000);
