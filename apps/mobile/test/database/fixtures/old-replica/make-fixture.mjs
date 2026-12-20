// Writes the old-replica fixture: an iPad replica and its server, saved by the app from before files could be added
// to a database file cell. Not a test of its own: make.sh copies it into a checkout of that older commit as a test
// file and runs it there. See README.md.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc, XmlElement, XmlText } from "yjs";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { DocumentDrafts } from "../../src/document/drafts";
import { documentUpdateWire } from "../../src/document/edit/send";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { readCatalogState } from "../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { injectConnection } from "./fixtures/old-replica/inject-connection.mjs";

const out = process.env.OLD_REPLICA_OUT;
// The time the fixture was made at; the test that opens it runs a minute later, so its sign-in is still valid.
const madeAt = Date.UTC(2026, 11, 20, 8, 0, 0);

const disposers = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of disposers.splice(0).reverse()) await close();
});

function json(response, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

it.skipIf(!out)("writes the old-replica fixture", async () => {
  vi.useFakeTimers({ now: madeAt, toFake: ["Date"], shouldAdvanceTime: true });
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  json(await owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const workspaceId = await owner.personalWorkspace();
  const { database } = json(await owner.post("/api/databases", { workspaceId, parentId: null, title: "Field reports" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = json(await owner.post(db + "/properties", { type: "number", name: "Amount" }));
  json(await owner.post(db + "/properties", { type: "file", name: "Evidence" }));
  const { row } = json(await owner.post(db + "/rows", { title: "Morning log" }));
  const pageId = await owner.createPage(workspaceId, "Journal");
  json(
    await owner.put(`/api/pages/${pageId}/content`, {
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Written on the web" }] }] },
    }),
  );

  const token = await signInDevice(new Client(app), owner);
  const discovery = json(await app.inject({ method: "GET", url: "/api/mobile/discovery" }));
  // The issuer only names the account here: the stand-in connection sends every request to the in-process server.
  const identity = { issuer: "https://old-replica.test", userId: await owner.id(), instanceId: discovery.instanceId };
  expect(identity.instanceId).toMatch(/\S/);
  const connection = injectConnection(app, token.access_token, identity);
  await connection.checkServerProfile(identity);

  const path = await mkdtemp(join(tmpdir(), "nibloft-old-replica-"));
  disposers.push(() => removeTestTempDir(path));
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  const manager = new ReplicaManager(nodeSql, nodeFiles(path));
  manager.registerUnsentWork(pendingSyncWork);
  const replica = await manager.open(replicaIdentity);
  const engine = SyncEngine.open(replica, {
    transport: connectionTransport(connection, identity),
    randomBytes,
    now: () => Date.now(),
    digest: async (value) => createHash("sha256").update(value).digest(),
    jitter: () => 0.5,
  });
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(connection, identity), plugins: () => [] });
  const drafts = new DocumentDrafts(
    replica,
    () => true,
    () => uuid7(randomBytes(16), Date.now()),
  );
  const selection = { databaseId: database.id };
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");

  // The Document as the editor holds it, read while online.
  const { session, watermark } = await replica.readSnapshot(readCatalogState);
  const generation = watermark.incarnation;
  const doc = new Doc();
  applyUpdate(doc, (await documentUpdateWire(connection, identity).snapshot(pageId, generation)).update, "server");
  const updates = [];
  doc.on("update", (update, origin) => {
    if (origin !== "server") updates.push(update);
  });

  // Offline: a cell edit, a Document edit and a File page.
  connection.state.offline = true;
  const cellEdit = await model.setCells(selection, row.id, { [amount.id]: 7 });
  const paragraph = new XmlElement("paragraph");
  paragraph.insert(0, [new XmlText("Written offline on the iPad")]);
  doc.getXmlFragment("default").push([paragraph]);
  expect(updates).toHaveLength(1);
  await drafts.journal.queue({ pageId, session, generation, update: updates[0], typed: "Written offline on the iPad" });
  const pdf = await readFile(new URL("../../../server/test/fixtures/rent.pdf", import.meta.url));
  const file = { filename: "Rent.pdf", contentType: "application/pdf", size: pdf.length, hash: createHash("sha256").update(pdf).digest("hex") };
  const filePage = await engine.filePages.pick({ workspaceId, parentId: null }, async (staged) => {
    await writeFile(staged, pdf);
    return file;
  });
  expect(filePage).toBeTruthy();
  const queued = {
    outbox: await replica.read("SELECT sequence, id, command, state FROM sync_outbox ORDER BY sequence"),
    documentUpdates: await replica.read("SELECT operation_id, page_id, hex(bytes) AS bytes FROM document_updates WHERE origin = 'local' AND acknowledged = 0"),
    filePages: await replica.read("SELECT * FROM file_page_outbox ORDER BY sequence"),
  };
  expect(queued.outbox.map(({ id, state }) => ({ id, state }))).toEqual([{ id: cellEdit, state: "queued" }]);
  expect(queued.documentUpdates).toHaveLength(1);
  expect(queued.filePages).toHaveLength(1);
  doc.destroy();
  await replica.close();

  // Saved gzipped: the test unpacks each *.gz next to where it was.
  await mkdir(out, { recursive: true });
  const gzip = async (name) => {
    await writeFile(name + ".gz", gzipSync(await readFile(name), { level: 9 }));
    await rm(name);
  };
  app.db.$client.exec(`VACUUM INTO '${join(out, "server.sqlite").replaceAll("'", "''")}'`);
  await gzip(join(out, "server.sqlite"));
  await cp(path, join(out, "replica"), { recursive: true });
  const entries = await readdir(join(out, "replica"), { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith(".sqlite"))) await gzip(join(entry.parentPath, entry.name));
  const files = (await readdir(join(out, "replica"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(join(out, "replica").length + 1));
  await writeFile(
    join(out, "fixture.json"),
    JSON.stringify(
      {
        madeAt,
        token: token.access_token,
        identity,
        workspaceId,
        databaseId: database.id,
        rowId: row.id,
        amountId: amount.id,
        pageId,
        filePage,
        file,
        cellEdit,
        queued,
        files: files.sort(),
      },
      null,
      2,
    ) + "\n",
  );
});
