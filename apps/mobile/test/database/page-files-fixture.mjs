import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { afterEach } from "vitest";
import { PageFileChanges } from "../../src/database/files/page/changes";
import { pageFilesWire } from "../../src/database/files/page/wire";
import { uploadTransport } from "../../src/database/files/transport";
import { FileCellUploads, pageFilesPlace } from "../../src/database/files/uploads";
import { uuid7 } from "../../src/import/jobs";
import { replicaMigrations } from "../../src/storage/migrations";
import { cells, follow, ok } from "../sync/cell-edit-fixture.mjs";

/** An item with the section "Files", open on an iPad that talks to the real server. */

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const section = (kind) => ({ id: kind, kind, title: "", folded: false });
const arrangement = {
  format: 1,
  layouts: [{ id: "l", name: "L", tabs: [{ id: "t", name: "", main: ["text", "files"].map(section), side: [] }] }],
  properties: {},
};

/** The app's runtime (`files/native.ts`) without its native parts. */
export function runtime({ replica, model, engine, credentials }, network) {
  const { client, identity } = credentials;
  const shared = {
    context: engine.onlineWriteContext,
    online: () => network.online,
    available: () => !replica.closeSignal.aborted,
    requestId: () => uuid7(randomUUID(), Date.now()),
    now: () => Date.now() + network.later,
  };
  const page = new PageFileChanges(replica, { ...shared, wire: pageFilesWire(client, identity) });
  const uploads = new FileCellUploads(replica, {
    ...shared,
    transport: uploadTransport(client, identity),
    model,
    send: () => {},
    me: () => ({ id: identity.userId, name: "Reporter", avatarUrl: null }),
    added: (rowId) => page.noteAdded(rowId),
  });
  return {
    page,
    uploads,
    async send() {
      await uploads.run();
      await page.run();
    },
  };
}

export async function open() {
  const account = await cells(cleanup, { member: true, migrations: replicaMigrations });
  const { f, db, row } = account;
  ok(await f.browser.put(db + "/presentation", { baseVersion: ok(await f.browser.get(db)).presentation.version, document: arrangement }));
  const network = { online: true, later: 0 };
  const files = runtime(account, network);
  const target = { selection: account.selection, rowId: row.id, rowTitle: row.title };
  await follow(account.model, account.selection);
  const web = async (by = f.browser) => ok(await by.get(`/api/pages/${row.id}/attachments`));
  const shown = async () => {
    const list = await files.page.read(target);
    const waiting = await files.uploads.forCell(account.selection.databaseId, row.id, pageFilesPlace);
    return [
      ...waiting.map((file) => [list?.names.get(file.id) ?? file.filename, "waiting"]).reverse(),
      ...(list?.files ?? []).map(({ filename, waiting }) => [filename, waiting ? "changed" : "server"]),
    ];
  };
  /** What the section does when the copy of the item says that its files are others now. */
  const hear = async () => {
    await account.model.refresh(account.selection);
    const { stale } = await files.page.read(target);
    if (stale) await files.page.refresh(target);
    return stale;
  };
  const add = async (filename, bytes = Buffer.from("photo " + filename)) => {
    const stage = await account.replica.createAuthoredFile();
    await writeFile(stage.path, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const [id] = await files.uploads.keep({ ...target, propertyId: pageFilesPlace, propertyName: "" }, [
      { stageId: stage.id, size: bytes.length, hash, filename, contentType: "image/jpeg" },
    ]);
    return id;
  };
  const change = async (name, what) => {
    const file = (await files.page.read(target)).files.find(({ filename }) => filename === name);
    await files.page.change(target, file, what);
    await files.page.drain();
  };
  /** Somebody puts the file into the text of the item. */
  const text = async (id) => {
    const content = { type: "doc", content: [{ type: "image", attrs: { src: `/api/attachments/${id}` } }] };
    ok(await f.browser.put(`/api/pages/${row.id}/content`, { content }));
  };
  return { ...account, account, files, network, target, web, shown, hear, add, change, text };
}
