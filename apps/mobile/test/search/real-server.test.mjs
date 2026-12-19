import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeContent } from "../../../server/src/collab.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { findHash } from "../../../web/src/editor/blockAttrs.ts";
import { apiError } from "../../src/connection/errors";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { fixture, hash } from "../downloads/fixtures";

const prefix = "/api/mobile/v1";
const document = (text) => ({
  type: "doc",
  content: [{ type: "paragraph", attrs: { blockId: "search-parity-block" }, content: [{ type: "text", text }] }],
});

it("agrees with browser search for a member, viewer and guest, then purges a grant revoked on the real server", async () => {
  const app = await makeApp();
  const root = await mkdtemp(join(tmpdir(), "nibloft-r05-server-"));
  const devices = [];
  try {
    const owner = await setupAdmin(app);
    const space = await catalogSpace(owner, "Search parity");
    const parent = await owner.createPage(space, "Training material");
    const member = await catalogMember(app, owner, "Member");
    const viewer = await catalogMember(app, owner, "Viewer");
    const guest = await catalogGuest(app, owner, parent);
    for (const [account, role] of [
      [member, "editor"],
      [viewer, "viewer"],
    ]) {
      ok(await owner.put(`/api/workspaces/${space}/members`, { userId: await account.id(), role }));
    }
    const ids = await Promise.all([
      owner.createPage(space, "Éclat", parent),
      owner.createPage(space, "City walk", parent),
      owner.createPage(space, "East Asia", parent),
    ]);
    await writeContent(app.collab, app.db, ids[1], document("Straße klingt gut. Éclat means brilliance."));
    await writeContent(app.collab, app.db, ids[2], document("京都国立博物館"));
    const words = [
      ["art", "Art"],
      ["eclat", "Éclat"],
      ["strasse", "Strasse"],
      ["ecole", "École"],
      ["manana", "Mañana"],
      ["citta", "Città"],
      ["שלום", "שלום"],
    ];
    const rich = await owner.createPage(space, words.map(([, word]) => word).join(" · "), parent);
    const child = await owner.createPage(space, "Tamarind atlas", parent);
    await writeContent(app.collab, app.db, rich, {
      type: "doc",
      content: [
        ...words.map(([query, word]) => ({
          type: "paragraph",
          attrs: { blockId: "match-" + query },
          content: [{ type: "text", text: word + " starts here." }],
        })),
        { type: "paragraph", attrs: { blockId: "mention" }, content: [{ type: "userMention", attrs: { name: "Zelda" } }] },
        { type: "codeBlock", attrs: { blockId: "code" }, content: [{ type: "text", text: "quokka" }] },
        { type: "callout", attrs: { blockId: "callout" }, content: [{ type: "paragraph", content: [{ type: "text", text: "wombat" }] }] },
      ],
    });
    const anon = new Client(app);
    async function device(browser) {
      const accountId = await browser.id();
      const session = await signInDevice(anon, browser);
      const headers = bearer(session.access_token);
      async function request(method, path, body) {
        const response = await anon.request(method, path, body, headers);
        if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
        return response.json();
      }
      const wire = downloadWire(
        {
          async pinAccount() {
            return { request: async (path, { method = "GET", body } = {}) => ({ data: await request(method, path, body) }) };
          },
        },
        { issuer: "https://localhost:3000", userId: accountId, instanceId: "0".repeat(32) },
        [],
        undefined,
        async (bytes) => hash(bytes),
      );
      const f = await fixture(root, { accountId, wire, at: Date.now() });
      devices.push(f);
      const engine = SyncEngine.open(f.replica, {
        transport: {
          session: async () => (await request("GET", prefix + "/sessions/current")).session.id,
          snapshot: (cursor) => request("GET", prefix + "/catalog/snapshot" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")),
          changes: (body) => request("POST", prefix + "/catalog/changes", body),
          commands: (body) => request("POST", prefix + "/commands", body),
        },
        digest: async (text) => createHash("sha256").update(text).digest(),
        randomBytes,
      });
      expect(await engine.sync()).toEqual({ phase: "idle" });
      for (const id of [...ids, parent, rich, child]) await f.queue.pin({ kind: "page", id }, true);
      await f.queue.settled();
      expect(await f.queue.readDocument(ids[1])).toBeTruthy();
      f.engine = engine;
      return f;
    }
    for (const browser of [member, viewer, guest]) {
      const f = await device(browser);
      for (const query of ["ÉCLAT", "ec", "Straße", "str", "京都", "京都国立博物館"]) {
        const browserResults = ok(await browser.get("/api/search?" + new URLSearchParams({ q: query, workspaceId: space }))).results.filter(({ id }) =>
          ids.includes(id),
        );
        expect(browserResults, query).toHaveLength(query === "ÉCLAT" || query === "ec" ? 2 : 1);
        const offline = (await f.engine.search(query)).filter(({ id }) => ids.includes(id));
        expect(offline.map(({ id, path, kind, pageType }) => ({ id, path, kind, pageType }))).toEqual(
          browserResults.map(({ id, path, kind, pageType }) => ({ id, path, kind, pageType })),
        );
        // The web links a prefix hit using the whole indexed word. An iPad result also carries the block ID.
        for (const [position, hit] of offline.entries()) {
          const webHash = findHash(browserResults[position]);
          const webFind = webHash ? decodeURIComponent(webHash.slice(6)) : undefined;
          if (webFind) {
            expect(hit.locator.find).toBe(webFind);
            expect(hit.locator.block).toBe("search-parity-block");
          } else expect(hit.locator).toEqual({ pageId: hit.id });
        }
      }
      for (const [q, id, block] of [
        ...words.map(([query]) => [query, rich, "match-" + query]),
        ["zelda", rich, "mention"],
        ["quokka", rich, "code"],
        ["wombat", rich, "callout"],
        ["tamarind", parent, undefined],
      ]) {
        const web = ok(await browser.get("/api/search?" + new URLSearchParams({ q, workspaceId: space }))).results.find((hit) => hit.id === id);
        const offline = (await f.engine.search(q)).find((hit) => hit.id === id);
        expect(web, q).toMatchObject({ match: "content" });
        expect(offline, q).toMatchObject({ id, match: "content", locator: { pageId: id, find: decodeURIComponent(findHash(web).slice(6)) } });
        if (block) expect(offline.locator.block).toBe(block);
        expect(await f.engine.searchPassage(offline.locator), q).toContain(offline.locator.find);
      }
    }
    ok(await owner.delete(`/api/pages/${parent}/shares/${await guest.id()}`));
    const guestDevice = devices[2];
    // Access loss removes the server-derived body and FTS postings, including offline copies.
    const guestEngine = guestDevice.engine;
    expect(await guestEngine.signedIn()).toEqual({ phase: "idle" });
    expect(await guestEngine.search("Straße")).toEqual([]);
    expect(await guestDevice.replica.read("SELECT id FROM replica_search_entries WHERE page_id = ?", [ids[1]])).toEqual([]);
    expect(await guestDevice.replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'straße OR brilliance'")).toEqual([]);
  } finally {
    for (const device of devices) await device.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(root);
  }
}, 90_000);
