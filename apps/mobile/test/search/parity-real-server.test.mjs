import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { writeContent } from "../../../server/src/collab.ts";
import { catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError } from "../../src/connection/errors";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { fixture, hash } from "../downloads/fixtures";
import { parityCases, parityExceptions, parityPages, paritySeparateCases } from "./parity";

// The parity fixture against the real server: the web's /api/search and the iPad's offline search of the same account
// must return the pages the fixture expects, in its order. NIBLOFT_PARITY_RECORD=1 prints what the server returns instead of comparing.
const prefix = "/api/mobile/v1";
const record = process.env.NIBLOFT_PARITY_RECORD === "1";
const document = ({ key, text, links = [] }, ids) => ({
  type: "doc",
  content: [...text.map((paragraph) => [{ type: "text", text: paragraph }]), ...links.map((to) => [{ type: "pageLink", attrs: { pageId: ids.get(to) } }])].map(
    (content, i) => ({ type: "paragraph", attrs: { blockId: `${key}-${i}` }, content }),
  ),
});

async function instance(root, pages) {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const space = await catalogSpace(owner, "Parity");
  const ids = new Map();
  let database;
  for (const page of pages) {
    // Distinct creation times: a page without a text was changed last when it was created.
    await sleep(3);
    if (page.cells !== undefined) {
      database ??= ok(await owner.post("/api/databases", { workspaceId: space, parentId: null, title: "Invoices" })).database;
      const property = database.textProperty ?? ok(await owner.post(`/api/databases/${database.id}/properties`, { name: "Customer", type: "text", config: {} })).property;
      database.textProperty = property;
      const { row } = ok(
        await owner.post(`/api/databases/${database.id}/rows`, { values: { [database.properties[0].id]: page.title, [property.id]: page.cells } }),
      );
      ids.set(page.key, row.id);
      continue;
    }
    ids.set(page.key, await owner.createPage(space, page.title, page.parent ? ids.get(page.parent) : null));
  }
  for (const page of pages) {
    if (!page.text) continue;
    // Distinct times again: of equal matches, the one changed last comes first.
    await sleep(3);
    await writeContent(app.collab, app.db, ids.get(page.key), document(page, ids));
  }
  for (const page of pages) {
    // A File page comes from an upload, which needs a real PDF; only its type matters here. The type is fixed once a
    // page exists, so this test instance lifts that guard to set it.
    if (page.pageType) {
      app.db.$client.exec("DROP TRIGGER IF EXISTS page_type_immutable");
      app.db.$client.prepare("UPDATE pages SET page_type = ? WHERE id = ?").run(page.pageType, ids.get(page.key));
    }
    // As the upload stores a file and the text read from it (attachments_fts indexes both).
    if (page.attachment)
      app.db.$client
        .prepare(
          "INSERT INTO attachments (id, page_id, filename, mime_type, size, text, text_status, created_by) VALUES (?, ?, ?, 'application/pdf', 1, ?, 'done', ?)",
        )
        .run(randomUUID(), ids.get(page.key), page.attachment.filename, page.attachment.text, await owner.id());
  }
  const device = await deviceFor(app, owner, root);
  const pin = pages.filter((page) => page.downloaded !== false && page.cells === undefined).map((page) => ids.get(page.key));
  for (const id of pin) await device.queue.pin({ kind: "page", id }, true);
  await device.queue.settled();
  return { app, owner, space, ids, device };
}

async function deviceFor(app, browser, root) {
  const anon = new Client(app);
  const accountId = await browser.id();
  const session = await signInDevice(anon, browser);
  const headers = bearer(session.access_token);
  async function request(method, path, body) {
    const response = await anon.request(method, path, body, headers);
    if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
    return response.json();
  }
  const wire = downloadWire(
    { async pinAccount() { return { request: async (path, { method = "GET", body } = {}) => ({ data: await request(method, path, body) }) }; } },
    { issuer: "https://localhost:3000", userId: accountId, instanceId: "0".repeat(32) },
    [],
    undefined,
    async (bytes) => hash(bytes),
  );
  const f = await fixture(root, { accountId, wire, at: Date.now() });
  f.engine = SyncEngine.open(f.replica, {
    transport: {
      session: async () => (await request("GET", prefix + "/sessions/current")).session.id,
      // As the app asks (src/sync/wire.ts): with the dates pages were changed.
      libraryMetadata: () => true,
      snapshot: (cursor) => request("GET", prefix + "/catalog/snapshot?" + new URLSearchParams({ ...(cursor && { cursor }), libraryMetadata: "1" })),
      changes: (body) => request("POST", prefix + "/catalog/changes", body),
      commands: (body) => request("POST", prefix + "/commands", body),
    },
    digest: async (text) => createHash("sha256").update(text).digest(),
    randomBytes,
  });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  return f;
}

async function close(server) {
  await server?.device.close();
  await server?.app.close();
  server?.app.db.$client.close();
}

it("returns the fixture's pages in the fixture's order on the web and offline on the iPad", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-search-parity-"));
  let server;
  try {
    server = await instance(root, parityPages);
    const { owner, ids, device } = server;
    const key = new Map([...ids].map(([k, id]) => [id, k]));
    // Recency and favorites rank nothing: the least relevant "tomato" page is a favorite and was opened last.
    ok(await owner.put(`/api/favorites/${ids.get("tomato1")}`));
    expect(await device.engine.sync()).toEqual({ phase: "idle" });
    await device.replica.write(function* (tx) {
      yield* tx.run({ table: "download_visits" }, "INSERT INTO download_visits(page_id, opened_at) VALUES (?, ?) ON CONFLICT(page_id) DO UPDATE SET opened_at = excluded.opened_at", [
        ids.get("tomato1"),
        Date.now() + 60_000,
      ]);
    });
    // Every body is on the device and in its index.
    expect(await device.replica.read("SELECT count(*) AS n FROM search_pages WHERE body <> ''")).toEqual([{ n: parityPages.filter((p) => p.text).length }]);
    const recorded = {};
    for (const { name, query, expected } of parityCases) {
      const web = query ? ok(await owner.get("/api/search?" + new URLSearchParams({ q: query }))).results : [];
      const webKeys = web.map(({ id }) => key.get(id));
      const offline = await device.engine.search(query);
      const ipadKeys = offline.map(({ id }) => key.get(id));
      recorded[name] = webKeys;
      if (record) continue;
      expect(webKeys, `web: ${name}`).toEqual(expected);
      expect(ipadKeys, `iPad: ${name}`).toEqual(expected);
      // Same extract and the same place found in it.
      expect(
        offline.map(({ snippet, match }) => ({ snippet, match })),
        `extracts: ${name}`,
      ).toEqual(web.map(({ snippet, match }) => ({ snippet, ...(match && { match }) })));
    }
    if (record) console.info("PARITY RECORD", JSON.stringify(recorded, null, 1));
  } finally {
    await close(server);
    await removeTestTempDir(root);
  }
}, 120_000);

it.each([...parityExceptions, ...paritySeparateCases].map((exception) => [exception.name, exception]))("own corpus: %s", async (_name, exception) => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-search-parity-x-"));
  let server;
  try {
    server = await instance(root, exception.pages);
    const { owner, ids, device } = server;
    const key = new Map([...ids].map(([k, id]) => [id, k]));
    const filters = exception.kind ? { kind: exception.kind } : undefined;
    const web = ok(await owner.get("/api/search?" + new URLSearchParams({ q: exception.query, ...filters }))).results.map(({ id }) => key.get(id));
    const response = await device.engine.querySearch(exception.query, undefined, filters);
    const ipad = response.hits.map(({ id }) => key.get(id));
    expect(response.filesNotOnDevice ?? false).toBe(exception.kind === "file");
    if (record) return console.info("PARITY EXCEPTION", exception.name, JSON.stringify({ web, ipad }));
    expect({ web, ipad }).toEqual({ web: exception.web, ipad: exception.ipad });
  } finally {
    await close(server);
    await removeTestTempDir(root);
  }
}, 120_000);
