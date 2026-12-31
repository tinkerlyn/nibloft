import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { pageFilesPlace } from "../../src/database/files/uploads";
import { inviteUser } from "../../../server/test/helpers";
import { ok, upload } from "../sync/cell-edit-fixture.mjs";
import { open, runtime } from "./page-files-fixture.mjs";

/**
 * No file of the section "Files" is lost, sent twice or deleted by mistake when answers are lost, the app is killed or others change
 * the same files meanwhile. What the section does otherwise: page-files.real-server.test.mjs.
 */

vi.setConfig({ testTimeout: 60_000 });

const names = async ({ web }) => (await web()).files.map(({ filename }) => filename).sort();
const waiting = ({ replica }) => replica.read("SELECT filename, failure FROM database_file_uploads");
const at = ({ row }, id) => `/api/pages/${row.id}/attachments/${id}`;
/** The app was killed and opened again a minute later: a new runtime on the same storage. */
function restarted(item) {
  item.network.later = 60_000;
  return runtime(item.account, item.network);
}
/** The server takes the file, but its last answer doesn't arrive. */
async function loseTheLastAnswer({ f, files }) {
  let lost = false;
  f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.path.endsWith("/finalize") && !lost) {
      lost = true;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return response;
  });
  await files.send();
  f.uploads(undefined);
}

it("sends a photo once when the answer is lost and the app killed, and keeps the name that somebody gave it meanwhile", async () => {
  const item = await open();
  await item.hear();
  await item.add("beach.jpg");
  await loseTheLastAnswer(item);
  expect(await names(item)).toEqual(["beach.jpg"]);
  expect(await waiting(item)).toHaveLength(1);
  const [{ id }] = (await item.web()).files;
  ok(await item.f.browser.patch(at(item, id), { filename: "renamed.jpg" }));
  await item.hear();

  const files = restarted(item);
  await files.send();
  expect(await names(item)).toEqual(["renamed.jpg"]);
  expect(await waiting(item)).toEqual([]);
  expect((await files.page.read(item.target)).files.map(({ filename }) => filename)).toEqual(["renamed.jpg"]);
});

it("doesn't bring back a photo that somebody deleted while the answer was missing", async () => {
  const item = await open();
  await item.hear();
  await item.add("beach.jpg");
  await loseTheLastAnswer(item);
  const [{ id }] = (await item.web()).files;
  ok(await item.f.browser.delete(at(item, id)));
  await item.hear();

  const files = restarted(item);
  await files.send();
  expect(await names(item)).toEqual([]);
  expect((await files.page.read(item.target)).files).toEqual([]);
  // It is still on the iPad: the person decides.
  expect(await waiting(item)).toEqual([{ filename: "beach.jpg", failure: expect.any(String) }]);
});

it("goes on with a large file where it was, and sends the same photo as often as it was added", async () => {
  const item = await open();
  await item.hear();
  const bytes = Buffer.alloc(2_600_000, 7);
  item.network.online = false;
  const [first, , third] = [await item.add("a.jpg", bytes), await item.add("a.jpg", bytes), await item.add("a.jpg", bytes)];
  await item.files.uploads.remove(third);
  // The others still have the bytes that they share with it.
  expect(await item.files.uploads.localFile(item.selection.databaseId, item.row.id, first)).toBeTruthy();

  item.network.online = true;
  const offsets = [];
  item.f.uploads(async (request, forward) => {
    if (request.method === "PATCH") {
      offsets.push(Number(request.query.get("offset")));
      if (offsets.length === 2) {
        item.files.uploads.cancel();
        throw new ConnectionError("offline");
      }
    }
    return forward();
  });
  await item.files.uploads.run();
  await restarted(item).send();
  item.f.uploads(undefined);
  expect(offsets[1]).toBeGreaterThan(0);
  // Only the second file starts at the beginning again.
  expect(offsets.filter((offset) => offset === 0)).toHaveLength(2);
  expect((await item.web()).files.map(({ filename, size }) => [filename, size])).toEqual([
    ["a.jpg", bytes.length],
    ["a.jpg", bytes.length],
  ]);
  expect(await waiting(item)).toEqual([]);
});

it("deletes nothing that became a cover or a value, or that another text shows, also not with the word of a viewer", async () => {
  const item = await open();
  const { f, files, network, workspaceId, account } = item;
  const ids = {};
  for (const name of ["gone", "cover", "cell", "other text"]) ids[name] = (await upload(f.browser, item.row.id, name)).id;
  const column = ok(await f.browser.post(`${item.db}/properties`, { type: "file", name: "Contract" })).property.id;
  await item.hear();
  network.online = false;
  await item.change("gone", { newName: "mine" });
  for (const name of ["cover", "cell", "other text"]) await item.change(name, { used: false });

  ok(await f.browser.delete(at(item, ids.gone)));
  ok(await f.browser.patch(`/api/pages/${item.row.id}`, { cover: `/api/attachments/${ids.cover}` }));
  ok(await f.browser.patch(item.route, { values: { [column]: [{ id: ids.cell, name: "cell" }] } }));
  const { page } = ok(await f.browser.post("/api/pages", { workspaceId, title: "Shared text" }));
  const content = { type: "doc", content: [{ type: "image", attrs: { src: `/api/attachments/${ids["other text"]}` } }] };
  ok(await f.browser.put(`/api/pages/${page.id}/content`, { content }));
  network.online = true;
  await files.send();

  const there = async (name) => (await f.browser.get(`/api/attachments/${ids[name]}`)).statusCode;
  expect([await there("cover"), await there("cell"), await there("other text")]).toEqual([200, 200, 200]);
  const refused = await files.page.refused();
  expect(refused.find(({ filename }) => filename === "gone")).toMatchObject({ newName: "mine" });
  const shown = refused.find(({ reason }) => reason === "in_other_text");
  expect(shown).toMatchObject({ filename: "other text" });

  // "Delete anyway" from somebody who may no longer edit.
  ok(await f.browser.put(`/api/workspaces/${workspaceId}/members`, { userId: account.credentials.identity.userId, role: "viewer" }));
  await files.page.retry(shown.id, true);
  await files.page.drain();
  expect(await there("other text")).toBe(200);
});

it("refuses a file under its name where the page was locked meanwhile, and sends it once after unlocking", async () => {
  const item = await open();
  await item.hear();
  item.network.online = false;
  await item.add("beach.jpg");
  ok(await item.f.browser.patch(`/api/pages/${item.row.id}`, { locked: true }));
  item.network.online = true;
  await item.files.send();
  const [refused] = await item.files.uploads.refused();
  expect(refused).toMatchObject({ filename: "beach.jpg", failure: { reason: "locked" } });
  ok(await item.f.browser.patch(`/api/pages/${item.row.id}`, { locked: false }));
  await item.files.uploads.retry(refused.id);
  await item.files.uploads.drain();
  await item.files.send();
  expect(await names(item)).toEqual(["beach.jpg"]);
});

it("refuses none of many files deleted offline: those over the server's limit wait", async () => {
  const item = await open();
  for (let at = 0; at < 25; at++) await upload(item.f.browser, item.row.id, `file ${at}`);
  await item.hear();
  item.network.online = false;
  for (let at = 0; at < 25; at++) await item.change(`file ${at}`, { used: false });
  item.network.online = true;
  await item.files.send();
  const left = await item.replica.read("SELECT failure FROM database_file_changes");
  expect(left.every(({ failure }) => failure === null)).toBe(true);
  expect(await names(item)).toHaveLength(left.length);
  expect(left.length).toBeLessThan(25);
});

it("keeps no names, and sends nothing, once an item is no longer shared", async () => {
  const item = await open();
  const { f, row, selection } = item;
  await upload(f.browser, row.id, "Payroll.txt");
  const guest = await inviteUser(f.instance.app, f.browser, { name: "Gast", email: "gast@example.test", password: "gast-passphrase" });
  f.instance.app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
  ok(await f.browser.put(`/api/pages/${row.id}/shares`, { userId: await guest.id(), role: "editor" }));
  const credentials = await f.connect(guest.cookie);
  const theirs = { ...(await f.open(credentials)), credentials };
  await theirs.engine.sync();
  const single = { databaseId: selection.databaseId, rowId: row.id };
  await theirs.model.follow(single);
  expect(await theirs.model.refresh(single)).toBe("current");
  const network = { online: true, later: 0 };
  const files = runtime(theirs, network);
  const target = { selection: single, rowId: row.id, rowTitle: row.title };
  await files.page.refresh(target);
  expect((await files.page.read(target)).files).toHaveLength(1);
  // The other account on the same iPad has a storage of its own.
  expect(await item.replica.read("SELECT * FROM database_page_files")).toEqual([]);

  network.online = false;
  const bytes = Buffer.from("waiting");
  const stage = await theirs.replica.createAuthoredFile();
  await writeFile(stage.path, bytes);
  await files.uploads.keep({ ...target, propertyId: pageFilesPlace, propertyName: "" }, [
    { stageId: stage.id, size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"), filename: "w.txt", contentType: "text/plain" },
  ]);
  ok(await f.browser.delete(`/api/pages/${row.id}/shares/${await guest.id()}`));
  network.online = true;
  await theirs.engine.sync();
  await files.send();
  expect(await theirs.replica.read("SELECT * FROM database_page_files")).toEqual([]);
  expect(await files.page.read(target)).toBeUndefined();
  expect(await names(item)).toEqual(["Payroll.txt"]);
  expect(await waiting(theirs)).toHaveLength(1);
});
