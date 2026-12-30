import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { describeFileChange } from "../../src/database/files/refusals";
import { pageFilesWire } from "../../src/database/files/page/wire";
import { pageFilesPlace } from "../../src/database/files/uploads";
import { tIn } from "../../src/reuse/i18n";
import { inviteUser } from "../../../server/test/helpers";
import { ok, upload } from "../sync/cell-edit-fixture.mjs";
import { open, runtime } from "./page-files-fixture.mjs";

/** The section "Files" of an item on the iPad, against the real server: the list, adding, renaming and deleting, online and offline. */

it("has a photo added offline in the list at once, and on the server after the connection is back", async () => {
  const { f, files, network, target, web, shown, hear, add, row, account } = await open();
  await upload(f.browser, row.id, "plan.txt");
  expect(await hear()).toBe(true);
  expect(await shown()).toEqual([["plan.txt", "server"]]);

  network.online = false;
  const id = await add("beach.jpg");
  await files.send();
  // Offline, also after the app was closed and opened again.
  expect(await shown()).toEqual([
    ["beach.jpg", "waiting"],
    ["plan.txt", "server"],
  ]);
  expect(await files.uploads.localFile(account.selection.databaseId, row.id, id)).toBeTruthy();
  expect((await web()).files.map(({ filename }) => filename)).toEqual(["plan.txt"]);
  // Named anew while it still waits.
  await files.page.change(target, { id, filename: "beach.jpg" }, { newName: "dunes.jpg" });
  expect((await shown())[0]).toEqual(["dunes.jpg", "waiting"]);

  network.online = true;
  await files.send();
  const { files: listed } = await web();
  expect(listed.map(({ filename, createdBy }) => [filename, createdBy.name])).toEqual([
    ["dunes.jpg", "Reporter"],
    ["plan.txt", expect.any(String)],
  ]);
  expect(await shown()).toEqual([
    ["dunes.jpg", "server"],
    ["plan.txt", "server"],
  ]);
  expect(await account.replica.read("SELECT 1 FROM database_file_uploads UNION ALL SELECT 1 FROM database_file_changes")).toEqual([]);
  // The same list as the person's browser has, once it was read again.
  await hear();
  const { files: here, canEdit } = await files.page.read(target);
  expect({ files: here.map(({ waiting: _, ...file }) => file), canEdit }).toEqual(await web());
});

it("renames and deletes offline, and asks when the text shows a file", async () => {
  const { f, files, network, web, shown, hear, change, text, row } = await open();
  for (const name of ["a.txt", "b.txt", "c.txt"]) await upload(f.browser, row.id, name);
  await hear();
  network.online = false;
  await change("a.txt", { newName: "agenda.txt" });
  await change("b.txt", { used: false });
  await change("c.txt", { used: false });
  expect(await shown()).toEqual([["agenda.txt", "changed"]]);
  // Meanwhile somebody shows one of them in the text.
  const inText = (await web()).files.find(({ filename }) => filename === "c.txt");
  await text(inText.id);
  expect((await web()).files.find(({ id }) => id === inText.id).inText).toBe(true);

  network.online = true;
  await files.send();
  expect((await web()).files.map(({ filename }) => filename).sort()).toEqual(["agenda.txt", "c.txt"]);
  const refused = await files.page.refused();
  expect(refused).toEqual([expect.objectContaining({ fileId: inText.id, filename: "c.txt", reason: "in_text", rowTitle: "Morning log" })]);
  expect(describeFileChange(refused[0], (key, values) => tIn("en", key, values))).toEqual({
    title: "Morning log",
    label: "Delete “c.txt”",
    message: "“c.txt” was not deleted: the text of the page shows it. It would be missing there.",
    asks: true,
    retryLabel: "Delete anyway",
  });
  // Until somebody decides, it is listed like any other.
  expect((await shown()).map(([name]) => name).sort()).toEqual(["agenda.txt", "c.txt"]);
  await files.page.retry(refused[0].id, true);
  expect((await web()).files.map(({ filename }) => filename)).toEqual(["agenda.txt"]);
  expect(await files.page.refused()).toEqual([]);
  expect(await shown()).toEqual([["agenda.txt", "server"]]);
});

it("applies a change once although the answer is lost, and a refusal can be put away", async () => {
  const { f, files, network, target, shown, hear, change, web, row } = await open();
  await upload(f.browser, row.id, "a.txt");
  await hear();
  // The rename arrives, its answer does not.
  let lose = true;
  const { rename } = files.page.deps.wire;
  files.page.deps.wire.rename = async (...args) => {
    await rename(...args);
    if (lose) throw ((lose = false), new ConnectionError("timeout", { delivery: "unknown" }));
  };
  await change("a.txt", { newName: "b.txt" });
  expect(await shown()).toEqual([["b.txt", "changed"]]);
  // Somebody gives it a third name before the iPad asks again: the replay changes nothing any more.
  const [{ id }] = (await web()).files;
  ok(await f.browser.patch(`/api/pages/${row.id}/attachments/${id}`, { filename: "c.txt" }));
  network.later = 60_000;
  await files.send();
  expect((await web()).files[0].filename).toBe("c.txt");
  await hear();
  // A locked page takes no change.
  ok(await f.browser.patch(`/api/pages/${row.id}`, { locked: true }));
  await change((await shown())[0][0], { newName: "d.txt" });
  const [refused] = await files.page.refused();
  expect(refused).toMatchObject({ newName: "d.txt", reason: "locked" });
  await files.page.discard(refused.id);
  expect(await files.page.refused()).toEqual([]);
  // The iPad hears of the lock itself too, with the row.
  await hear();
  expect((await files.page.read(target)).canEdit).toBe(false);
});

it("deletes a file that was removed here while its last request was on its way", async () => {
  const { f, files, web, shown, hear, add } = await open();
  await hear();
  const id = await add("beach.jpg");
  f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.path.endsWith("/finalize")) expect(await files.uploads.remove(id)).toBe("removed");
    return response;
  });
  await files.send();
  f.uploads(undefined);
  await files.send();
  expect((await web()).files).toEqual([]);
  expect(await shown()).toEqual([]);
});

it("keeps changes of somebody who lost the right to make them, and the list only as long as the item can be read", async () => {
  const { f, files, network, web, shown, hear, change, add, account, workspaceId, row, target } = await open();
  const { identity } = account.credentials;
  const member = `/api/workspaces/${workspaceId}/members`;
  await upload(f.browser, row.id, "a.txt");
  await hear();
  network.online = false;
  await change("a.txt", { newName: "b.txt" });
  await add("beach.jpg");
  ok(await f.browser.put(member, { userId: identity.userId, role: "viewer" }));
  network.online = true;
  await account.engine.sync();
  await files.send();
  expect((await web()).files.map(({ filename }) => filename)).toEqual(["a.txt"]);
  // Held out of sight, as every other edit of theirs: they cannot send it, and nothing says it was sent.
  expect(await account.replica.read("SELECT new_name FROM database_file_changes")).toEqual([{ new_name: "b.txt" }]);
  await account.model.refresh(target.selection);
  await files.page.refresh(target);
  expect(await files.page.read(target)).toMatchObject({ canEdit: false, files: [{ filename: "a.txt" }] });
  expect(await shown()).toEqual([["a.txt", "server"]]);

  // Gone from the space: the names go with the item.
  ok(await f.browser.delete(`${member}/${identity.userId}`));
  await account.engine.sync();
  await account.model.refresh(target.selection).catch(() => undefined);
  expect(await account.replica.read("SELECT page_id FROM database_page_files")).toEqual([]);
  expect(await files.page.read(target)).toBeUndefined();
  await expect(pageFilesWire(account.credentials.client, identity).list(row.id, {})).rejects.toMatchObject({ details: { status: 404 } });
});

it("forgets the list of an item that was deleted", async () => {
  const { f, hear, account, row } = await open();
  await upload(f.browser, row.id, "a.txt");
  await hear();
  expect(await account.replica.read("SELECT page_id FROM database_page_files")).toEqual([{ page_id: row.id }]);
  ok(await f.browser.delete(`/api/pages/${row.id}`));
  await account.engine.sync();
  await account.model.refresh(account.selection);
  expect(await account.replica.read("SELECT page_id FROM database_page_files")).toEqual([]);
});

it("lists and takes files for guests of this one item as their role allows", async () => {
  const { f, web, row, selection } = await open();
  await upload(f.browser, row.id, "a.txt");
  const device = async (name, role) => {
    const person = await inviteUser(f.instance.app, f.browser, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase` });
    f.instance.app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await person.id());
    if (role) ok(await f.browser.put(`/api/pages/${row.id}/shares`, { userId: await person.id(), role }));
    const credentials = await f.connect(person.cookie);
    const opened = { ...(await f.open(credentials, mkdtempSync(join(tmpdir(), "nibloft-page-files-")))), credentials };
    await opened.engine.sync();
    const single = { databaseId: selection.databaseId, rowId: row.id };
    await opened.model.follow(single);
    if (role) expect(await opened.model.refresh(single)).toBe("current");
    return {
      person,
      replica: opened.replica,
      files: runtime(opened, { online: true, later: 0 }),
      target: { selection: single, rowId: row.id, rowTitle: row.title },
    };
  };
  const editor = await device("Edda", "editor");
  await editor.files.page.refresh(editor.target);
  const stage = await editor.replica.createAuthoredFile();
  const bytes = Buffer.from("from a guest");
  await writeFile(stage.path, bytes);
  await editor.files.uploads.keep({ ...editor.target, propertyId: pageFilesPlace, propertyName: "" }, [
    { stageId: stage.id, size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"), filename: "guest.txt", contentType: "text/plain" },
  ]);
  const [first] = (await editor.files.page.read(editor.target)).files;
  await editor.files.page.change(editor.target, first, { newName: "b.txt" });
  await editor.files.send();
  await editor.files.page.refresh(editor.target);
  expect((await web()).files.map(({ filename }) => filename)).toEqual(["guest.txt", "b.txt"]);
  expect((await editor.files.page.read(editor.target)).files.map(({ waiting: _, ...file }) => file)).toEqual((await web(editor.person)).files);

  for (const role of ["commenter", "viewer"]) {
    const reader = await device(role === "viewer" ? "Vera" : "Cora", role);
    await reader.files.page.refresh(reader.target);
    const { files, canEdit } = await reader.files.page.read(reader.target);
    expect({ names: files.map(({ filename }) => filename), canEdit }).toEqual({ names: ["guest.txt", "b.txt"], canEdit: false });
    await reader.files.page.change(reader.target, files[0], { used: false });
    await reader.files.page.drain();
    expect((await web()).files).toHaveLength(2);
  }
  const stranger = await device("Eve");
  await stranger.files.page.refresh(stranger.target);
  expect(await stranger.files.page.read(stranger.target)).toBeUndefined();
  expect(await stranger.replica.read("SELECT * FROM database_page_files")).toEqual([]);
});
