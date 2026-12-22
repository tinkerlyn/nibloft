import { createHash, randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { ConnectionError } from "../../src/connection/errors";
import { fileCellUploadMigration } from "../../src/database/files/migration";
import { mergeFileDraft } from "../../src/database/cells/advanced/draft";
import { CellChanged } from "../../src/database/model";
import { canRetryFile } from "../../src/database/files/refusals";
import { commitDatabaseCell } from "../../src/database/writes";
import { uploadTransport } from "../../src/database/files/transport";
import { FileCellUploads, pendingFileCellWork } from "../../src/database/files/uploads";
import { uuid7 } from "../../src/import/jobs";
import { purgeDatabasePage, revokeDatabaseGrants } from "../../src/database/model/purge";
import { replicaMigrations } from "../../src/storage/migrations";
import { finishFilePurges } from "../../src/sync/catalog";
import { pendingSyncWork } from "../../src/sync/outbox";
import { cells, follow, ok, upload } from "../sync/cell-edit-fixture.mjs";

const migrations = replicaMigrations;
// The previous app version had nothing from 503 on.
const beforeFileCells = replicaMigrations.slice(0, replicaMigrations.indexOf(fileCellUploadMigration));
const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lost = () => new ConnectionError("timeout", { delivery: "unknown" });

/** A database with a file property, the account's replica open with the file cell table, and an uploader. */
async function setup(options = {}) {
  const s = await cells(cleanup, { migrations, ...options });
  const { f, db, selection, row } = s;
  const evidence = ok(await f.browser.post(db + "/properties", { type: "file", name: "Evidence" })).property;
  const notes = ok(await f.browser.post(db + "/properties", { type: "text", name: "Notes" })).property;
  expect(await s.model.refresh(selection)).toBe("current");
  const state = { online: true, clock: 0 };
  const target = { selection, rowId: row.id, propertyId: evidence.id, rowTitle: "Morning log", propertyName: "Evidence" };
  const account = { ...s, evidence, notes, state, target };
  account.uploads = uploader(account);
  return account;
}

function uploader({ replica, engine, model, credentials, state }) {
  const uploads = new FileCellUploads(replica, {
    transport: uploadTransport(credentials.client, credentials.identity),
    model,
    context: engine.onlineWriteContext,
    online: () => state.online,
    available: () => engine.personalDataAvailable() && !replica.closeSignal.aborted,
    send: () => {},
    requestId: () => uuid7(randomUUID(), Date.now()),
    now: () => Date.now() + state.clock,
  });
  return uploads;
}

/**
 * Kills the app: the replica closes without warning and opens again with a new uploader. With new credentials, the
 * account comes back under a new device session.
 */
async function relaunch(account, credentials = account.credentials) {
  account.uploads.cancel();
  await account.uploads.drain();
  await account.replica.close();
  const reopened = await account.f.open(credentials);
  const newSession = credentials !== account.credentials;
  Object.assign(account, reopened, { credentials });
  // A reopened replica needs fresh authorization. Use a pull for the same session so replay still happens in the test.
  if (newSession) await account.engine.sync();
  else await account.engine.refreshSpaceCatalog(true);
  await follow(account.model, account.selection);
  account.uploads = uploader(account);
  return account;
}

/** A file chosen in a picker: its bytes are in a provisional stage of the replica's file store. */
async function picked(replica, filename, bytes = Buffer.from("contents of " + filename)) {
  const stage = await replica.createAuthoredFile();
  await writeFile(stage.path, bytes);
  return { stageId: stage.id, filename, contentType: "text/plain", size: bytes.length, hash: sha256(bytes) };
}

async function keep(account, ...files) {
  const chosen = [];
  for (const file of files) chosen.push(typeof file === "string" ? await picked(account.replica, file) : file);
  const kept = await account.uploads.keep(account.target, chosen);
  expect(kept).toHaveLength(chosen.length);
  return { kept, chosen };
}

const serverCell = async ({ f, route, evidence }) => ok(await f.browser.get(route)).row.values[evidence.id] ?? null;
const serverAttachments = ({ f, row }) =>
  f.instance.app.db.$client.prepare("SELECT id, filename, size, sha256 FROM attachments WHERE page_id = ? ORDER BY created_at").all(row.id);
const keptRows = ({ replica }) => replica.read("SELECT * FROM database_file_uploads ORDER BY rowid");
const localCell = async ({ model, selection, row, evidence }) =>
  (await model.readLiveRow(selection, row.id).catch(() => ({ row: undefined }))).row?.values[evidence.id] ?? null;
const cellCommands = (f) => f.calls.flatMap(({ request }) => request.commands.filter((command) => command.type === "row.setCells"));

function countUploads(f) {
  const seen = [];
  f.uploads((request, forward) => {
    seen.push(request.method + " " + request.path.replace(/.*\/assets\/uploads/, ""));
    return forward();
  });
  return seen;
}

/** Sends every queued edit and confirms the iPad's projection caught up, so settled kept files are released. */
async function settle(account) {
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  expect(await account.model.refresh(account.selection)).toBe("current");
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
}

it("attaches a file online: the cell shows it at once, the server gets it once, and the kept copy is released", async () => {
  const account = await setup();
  const { f, uploads, replica, row, evidence } = account;
  const seen = countUploads(f);
  const bytes = Buffer.from("field notes, page one");
  const { kept, chosen } = await keep(account, await picked(replica, "notes.txt", bytes));
  expect(await uploads.forCell(account.selection.databaseId, row.id, evidence.id)).toMatchObject([
    { id: kept[0], filename: "notes.txt", state: "waiting", queued: false },
  ]);
  expect(await replica.originalPath(chosen[0].hash)).toBeTruthy();

  await uploads.run();
  expect(seen).toEqual(["POST ", "PATCH ", "POST /finalize"]);
  expect(serverAttachments(account)).toEqual([]);
  const [{ attachment_id: attachmentId }] = await keptRows(account);
  expect(await localCell(account)).toEqual([{ id: attachmentId, name: "notes.txt" }]);
  expect(await uploads.forCell(account.selection.databaseId, row.id, evidence.id)).toMatchObject([
    { attachmentId, state: "saving", queued: true },
  ]);
  // Changes not sent lists only edits the server refused.
  expect(await uploads.held()).toEqual([]);

  await settle(account);
  expect(serverAttachments(account)).toEqual([{ id: attachmentId, filename: "notes.txt", size: bytes.length, sha256: sha256(bytes) }]);
  expect(await serverCell(account)).toEqual([{ id: attachmentId, name: "notes.txt" }]);
  expect(cellCommands(f)).toHaveLength(1);
  expect(await keptRows(account)).toEqual([]);
  expect(await replica.originalPath(chosen[0].hash)).toBeNull();
  expect(await account.engine.readNotSent()).toEqual([]);
}, 60_000);

it("keeps a file chosen offline and sends the upload and the cell edit once after reconnecting", async () => {
  const account = await setup();
  const { f, uploads, row, evidence } = account;
  account.state.online = false;
  f.instance.setOffline(true);
  const { kept } = await keep(account, "offline.txt");
  await uploads.run();
  expect(await uploads.forCell(account.selection.databaseId, row.id, evidence.id)).toMatchObject([{ id: kept[0], state: "waiting", queued: false }]);
  expect(await localCell(account)).toBeNull();
  // The account is reachable but the server is not: the file waits and is tried again later.
  account.state.online = true;
  await uploads.run();
  expect((await keptRows(account))[0]).toMatchObject({ attempts: 1, stage_id: null, attachment_id: null, failure: null });

  f.instance.setOffline(false);
  account.state.clock = 60_000;
  await uploads.run();
  await settle(account);
  const attachments = serverAttachments(account);
  expect(attachments).toHaveLength(1);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "offline.txt" }]);
  expect(await keptRows(account)).toEqual([]);
}, 60_000);

it("loses and duplicates nothing when the app is killed before the upload starts", async () => {
  const account = await setup();
  account.state.online = false;
  await keep(account, "before.txt");
  await relaunch(account);
  account.state.online = true;
  await account.uploads.run();
  await settle(account);
  const attachments = serverAttachments(account);
  expect(attachments).toHaveLength(1);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "before.txt" }]);
  expect(await keptRows(account)).toEqual([]);
}, 60_000);

it("resumes at the server's offset when the app is killed in the middle of an upload", async () => {
  const account = await setup();
  const bytes = Buffer.alloc(2.5 * 1024 * 1024, 7);
  bytes.write("a large photo", 0);
  await keep(account, await picked(account.replica, "large.bin", bytes));
  const seen = [];
  account.f.uploads(async (request, forward) => {
    seen.push(request.method + " " + (request.query.get("offset") ?? request.path.replace(/.*\/assets\/uploads/, "")));
    const response = await forward();
    // The app dies right after the server stored the first slice.
    if (request.method === "PATCH" && request.query.get("offset") === "0") throw lost();
    return response;
  });
  await account.uploads.run();
  expect((await keptRows(account))[0]).toMatchObject({ attachment_id: null });
  expect((await keptRows(account))[0].stage_id).toBeTruthy();
  await relaunch(account);
  account.state.clock = 60_000;
  await account.uploads.run();
  await settle(account);
  // The first slice is not sent again: the status names the offset the server already has.
  expect(seen).toEqual(["POST ", "PATCH 0", "GET ", "PATCH 1048576", "PATCH 2097152", "POST /finalize"]);
  const attachments = serverAttachments(account);
  expect(attachments).toEqual([expect.objectContaining({ size: bytes.length, sha256: sha256(bytes) })]);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "large.bin" }]);
}, 60_000);

it.each(["finalize", "start"])(
  "uses the saved result when the finalize reply is lost and the app is killed (recovered by %s)",
  async (route) => {
    const account = await setup();
    const { kept } = await keep(account, "finalized.txt");
    account.f.uploads(async (request, forward) => {
      const response = await forward();
      if (request.path.endsWith("/finalize")) throw lost();
      return response;
    });
    await account.uploads.run();
    expect(serverAttachments(account)).toEqual([]);
    expect((await keptRows(account))[0]).toMatchObject({ attachment_id: null });
    await relaunch(account);
    // The start request can recover the private preparation without its stage ID.
    if (route === "start")
      await account.replica.write(function* (tx) {
        yield* tx.run({ table: "database_file_uploads", key: kept[0] }, "UPDATE database_file_uploads SET stage_id = NULL");
      });
    const seen = countUploads(account.f);
    account.state.clock = 60_000;
    await account.uploads.run();
    await settle(account);
    // The finalized stage is gone; the repeated start request returns the saved preparation.
    expect(seen).toEqual(route === "start" ? ["POST "] : ["GET ", "POST "]);
    const attachments = serverAttachments(account);
    expect(attachments).toHaveLength(1);
    expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "finalized.txt" }]);
  },
  60_000,
);

it("puts the file in the cell once when a lost finalize reply is followed by a new device session", async () => {
  const account = await setup();
  const { f } = account;
  await keep(account, "session.txt");
  f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.path.endsWith("/finalize")) throw lost();
    return response;
  });
  await account.uploads.run();
  f.uploads(undefined);
  expect((await keptRows(account))[0]).toMatchObject({ attachment_id: null, stage_id: expect.any(String) });
  // The stage belonged to the old session. The private preparation belongs to the account.
  await relaunch(account, await f.connect());
  for (const clock of [60_000, 20 * 60_000]) {
    account.state.clock = clock;
    await account.uploads.run();
  }
  await settle(account);
  expect(serverAttachments(account)).toHaveLength(1);
  const cell = await serverCell(account);
  expect(cell).toHaveLength(1);
  expect(serverAttachments(account).map(({ id }) => id)).toContain(cell[0].id);
  expect(cellCommands(f)).toHaveLength(1);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.uploads.refused()).toEqual([]);
}, 90_000);

it("queues the cell edit once when the app is killed after the attachment is recorded", async () => {
  const account = await setup();
  await keep(account, "recorded.txt");
  // The cell edit cannot be queued yet: the row's projection is not readable for a moment.
  const readLiveRow = account.model.readLiveRow;
  account.model.readLiveRow = async () => {
    throw new Error("killed");
  };
  await account.uploads.run();
  account.model.readLiveRow = readLiveRow;
  const [row] = await keptRows(account);
  expect(row).toMatchObject({ command_id: null });
  expect(row.attachment_id).toBeTruthy();
  await relaunch(account);
  const seen = countUploads(account.f);
  account.state.clock = 60_000;
  await account.uploads.run();
  await account.uploads.run();
  await settle(account);
  expect(seen).toEqual(["GET ", "POST "]);
  expect(cellCommands(account.f)).toHaveLength(1);
  expect(await serverCell(account)).toEqual([{ id: row.attachment_id, name: "recorded.txt" }]);
}, 60_000);

it("sends the cell edit once when its reply is lost and the app is killed", async () => {
  const account = await setup();
  await keep(account, "edited.txt");
  await account.uploads.run();
  account.f.dropReply();
  expect(await account.engine.sync()).toMatchObject({ phase: "retry" });
  await relaunch(account);
  await account.uploads.run();
  await settle(account);
  const commands = cellCommands(account.f);
  expect(commands).toHaveLength(2);
  expect(commands[1].id).toBe(commands[0].id);
  const attachments = serverAttachments(account);
  expect(attachments).toHaveLength(1);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "edited.txt" }]);
  expect(await keptRows(account)).toEqual([]);
}, 60_000);

it("starts a new upload when the server's stage expired while the app was closed", async () => {
  const account = await setup();
  const bytes = Buffer.alloc(1.5 * 1024 * 1024, 3);
  const { kept } = await keep(account, await picked(account.replica, "expired.bin", bytes));
  account.f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.method === "PATCH") throw lost();
    return response;
  });
  await account.uploads.run();
  const [before] = await keptRows(account);
  await relaunch(account);
  account.f.instance.app.db.$client.prepare("UPDATE mobile_asset_stages SET expires_at = 0").run();
  const seen = countUploads(account.f);
  account.state.clock = 60_000;
  await account.uploads.run();
  const [restarted] = await keptRows(account);
  expect(restarted).toMatchObject({ id: kept[0], stage_id: null, attachment_id: null, failure: null });
  expect(restarted.start_request).not.toBe(before.start_request);
  account.state.clock = 10 * 60_000;
  await account.uploads.run();
  await settle(account);
  expect(seen).toEqual(["GET ", "POST ", "POST ", "PATCH ", "PATCH ", "POST /finalize"]);
  const attachments = serverAttachments(account);
  expect(attachments).toEqual([expect.objectContaining({ size: bytes.length })]);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "expired.bin" }]);
}, 60_000);

it.each(["queued edit first", "upload first"])(
  "keeps a queued edit of another property of the same row (%s)",
  async (order) => {
    const account = await setup();
    const { f, model, selection, row, notes } = account;
    account.state.online = false;
    f.instance.setOffline(true);
    await model.setCells(selection, row.id, { [notes.id]: "written offline" });
    await keep(account, "both.txt");
    f.instance.setOffline(false);
    account.state.online = true;
    if (order === "queued edit first") {
      expect(await account.engine.sync()).toEqual({ phase: "idle" });
      await account.uploads.run();
    } else {
      await account.uploads.run();
      expect(await localCell(account)).toHaveLength(1);
    }
    await settle(account);
    const values = ok(await f.browser.get(account.route)).row.values;
    const attachments = serverAttachments(account);
    expect(values[notes.id]).toBe("written offline");
    expect(values[account.evidence.id]).toEqual([{ id: attachments[0].id, name: "both.txt" }]);
    expect(await account.engine.readNotSent()).toEqual([]);
    expect(await keptRows(account)).toEqual([]);
  },
  60_000,
);

it("gives the cell edit its own tries after an upload that needed several: one hiccup does not refuse the file", async () => {
  const account = await setup();
  await keep(account, "patient.txt");
  // Four lost starts: the kept file has used four of its tries by the time the upload succeeds.
  let lostStarts = 4;
  account.f.uploads((request, forward) => {
    if (request.method === "POST" && !request.path.endsWith("/finalize") && lostStarts > 0) {
      lostStarts--;
      throw lost();
    }
    return forward();
  });
  for (let pass = 0; pass < 4; pass++) {
    await account.uploads.run();
    account.state.clock += 3_600_000;
  }
  expect((await keptRows(account))[0]).toMatchObject({ attempts: 4, attachment_id: null, failure: null });
  account.f.uploads(undefined);
  // The upload succeeds, then queuing the cell edit fails once in a way trying again can help.
  const setCells = account.model.setCells.bind(account.model);
  let hiccups = 1;
  account.model.setCells = async (...args) => {
    if (hiccups-- > 0) throw new Error("The disk is busy.");
    return setCells(...args);
  };
  await account.uploads.run();
  const [row] = await keptRows(account);
  expect(row).toMatchObject({ failure: null, command_id: null, attempts: 1 });
  expect(row.attachment_id).toBeTruthy();
  account.state.clock += 3_600_000;
  await account.uploads.run();
  await settle(account);
  expect(await serverCell(account)).toHaveLength(1);
  expect(await account.uploads.refused()).toEqual([]);
}, 60_000);

it("adds two files to the same cell in the order they were chosen", async () => {
  const account = await setup();
  account.state.online = false;
  await keep(account, "first.txt", "second.txt");
  expect((await account.uploads.forCell(account.selection.databaseId, account.row.id, account.evidence.id)).map(({ filename }) => filename)).toEqual([
    "first.txt",
    "second.txt",
  ]);
  account.state.online = true;
  await account.uploads.run();
  await settle(account);
  const attachments = serverAttachments(account);
  expect(await serverCell(account)).toEqual(attachments.map(({ id, filename }) => ({ id, name: filename })));
  expect(attachments.map(({ filename }) => filename)).toEqual(["first.txt", "second.txt"]);
  expect(await keptRows(account)).toEqual([]);
}, 60_000);

it("removes a waiting file before it is sent, with its kept bytes", async () => {
  const account = await setup();
  account.state.online = false;
  const { kept, chosen } = await keep(account, "mistake.txt", "keeper.txt");
  expect(await account.uploads.remove(kept[0])).toBe("removed");
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  expect(await account.uploads.remove(kept[0])).toBe("missing");
  const seen = countUploads(account.f);
  account.state.online = true;
  await account.uploads.run();
  // Once queued, the file is part of the cell and is removed by editing the cell.
  expect(await account.uploads.remove(kept[1])).toBe("queued");
  await settle(account);
  expect(seen).toEqual(["POST ", "PATCH ", "POST /finalize"]);
  const attachments = serverAttachments(account);
  expect(attachments.map(({ filename }) => filename)).toEqual(["keeper.txt"]);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "keeper.txt" }]);
}, 60_000);

it("removes a file while it is being uploaded", async () => {
  const account = await setup();
  const bytes = Buffer.alloc(2.5 * 1024 * 1024, 1);
  const { kept, chosen } = await keep(account, await picked(account.replica, "cancelled.bin", bytes));
  let removal;
  account.f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.method === "PATCH" && !removal) removal = account.uploads.remove(kept[0]);
    return response;
  });
  await account.uploads.run();
  expect(await removal).toBe("removed");
  await settle(account);
  expect(serverAttachments(account)).toEqual([]);
  expect(await serverCell(account)).toBeNull();
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
}, 60_000);

it("keeps a file a browser added to the same cell while the iPad was uploading", async () => {
  const account = await setup();
  const { f, route, row, evidence } = account;
  await keep(account, "ipad.txt");
  let browserFile;
  f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.path.endsWith("/finalize") && !browserFile) {
      browserFile = await upload(f.browser, row.id, "browser.txt");
      ok(await f.browser.patch(route, { values: { [evidence.id]: [browserFile] } }));
    }
    return response;
  });
  await account.uploads.run();
  await settle(account);
  const ipad = serverAttachments(account).find(({ filename }) => filename === "ipad.txt");
  expect(await serverCell(account)).toEqual([browserFile, { id: ipad.id, name: "ipad.txt" }]);
  expect(await account.engine.readNotSent()).toEqual([]);
}, 60_000);

/**
 * The iPad queues its cell edit, then a browser edits the same cell later: the server refuses the iPad's edit as a
 * conflict and keeps the browser's value. Changes not sent lists the file with Add again and Discard.
 */
async function heldByBrowser(account, browserValue) {
  const { chosen } = await keep(account, "ipad.txt");
  await account.uploads.run();
  account.f.skew(30_000);
  ok(await account.f.browser.patch(account.route, { values: { [account.evidence.id]: browserValue } }));
  await settle(account);
  // The server stores an emptied cell as no value.
  expect(await serverCell(account)).toEqual(browserValue.length ? browserValue : null);
  const held = await account.uploads.held();
  expect(held).toEqual([
    expect.objectContaining({ filename: "ipad.txt", rowTitle: "Morning log", propertyName: "Evidence", state: "held", heldReason: "conflicted" }),
  ]);
  const [entry] = await account.engine.readNotSent();
  expect(entry).toMatchObject({ reason: "conflicted", command: { id: held[0].commandId, type: "row.setCells" } });
  // The kept copy stays with the refused edit until the person adds it again or discards it.
  expect(await account.replica.originalPath(chosen[0].hash)).toBeTruthy();
  return { held: held[0], chosen };
}

/** Add again: the file goes into the cell as it is now, uploaded once, and the kept copy is released. */
async function addAgain(account, held, chosen) {
  expect(await account.uploads.addAgain(held.id)).toBe(true);
  await account.uploads.drain();
  await settle(account);
  const ipad = serverAttachments(account).filter(({ filename }) => filename === "ipad.txt");
  expect(ipad).toHaveLength(1);
  expect(await account.uploads.held()).toEqual([]);
  expect(await account.engine.readNotSent()).toEqual([]);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  return { id: ipad[0].id, name: "ipad.txt" };
}

it("adds a file again after a browser added another to the cell: both files are in the cell once", async () => {
  const account = await setup();
  const browserFile = await upload(account.f.browser, account.row.id, "browser.txt");
  const { held, chosen } = await heldByBrowser(account, [browserFile]);
  const seen = countUploads(account.f);
  const ipad = await addAgain(account, held, chosen);
  expect(seen).toEqual(["GET ", "POST "]);
  expect(await serverCell(account)).toEqual([browserFile, ipad]);
  expect(await localCell(account)).toEqual([browserFile, ipad]);
}, 60_000);

it("adds a file again after a browser removed a different file: that file stays removed", async () => {
  const account = await setup();
  const first = await upload(account.f.browser, account.row.id, "first.txt");
  const second = await upload(account.f.browser, account.row.id, "second.txt");
  ok(await account.f.browser.patch(account.route, { values: { [account.evidence.id]: [first, second] } }));
  expect(await account.model.refresh(account.selection)).toBe("current");
  const { held, chosen } = await heldByBrowser(account, [second]);
  const ipad = await addAgain(account, held, chosen);
  expect(await serverCell(account)).toEqual([second, ipad]);
}, 60_000);

it("adds a file again after a browser emptied the cell: the file goes into the empty cell", async () => {
  const account = await setup();
  const first = await upload(account.f.browser, account.row.id, "first.txt");
  ok(await account.f.browser.patch(account.route, { values: { [account.evidence.id]: [first] } }));
  expect(await account.model.refresh(account.selection)).toBe("current");
  const { held, chosen } = await heldByBrowser(account, []);
  const ipad = await addAgain(account, held, chosen);
  expect(await serverCell(account)).toEqual([ipad]);
}, 60_000);

it("discards a file whose cell edit was refused, with its kept bytes, and keeps the browser's value", async () => {
  const account = await setup();
  const browserFile = await upload(account.f.browser, account.row.id, "browser.txt");
  const { held, chosen } = await heldByBrowser(account, [browserFile]);
  expect(await account.uploads.discardHeld(held.id)).toBe(true);
  expect(await account.uploads.held()).toEqual([]);
  expect(await account.engine.readNotSent()).toEqual([]);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  expect(await account.uploads.addAgain(held.id)).toBe(false);
  await settle(account);
  expect(await serverCell(account)).toEqual([browserFile]);
}, 60_000);

it("offers neither Add again nor Discard while the account is leaving the iPad", async () => {
  const account = await setup();
  const browserFile = await upload(account.f.browser, account.row.id, "browser.txt");
  const { held, chosen } = await heldByBrowser(account, [browserFile]);
  const { recovery } = recoveryOf(account);
  await recovery.begin("sign_out", account.replica);
  expect(await account.uploads.addAgain(held.id)).toBe(false);
  expect(await account.uploads.discardHeld(held.id)).toBe(false);
  expect(await account.uploads.held()).toEqual([]);
  expect(await recovery.finish()).toBe(false);
  const share = async () => { throw new Error("Held file must never reach the share callback"); };
  expect(await recovery.export(share, String)).toBe(false);
  await recovery.confirmation(true);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  expect(await keptRows(account)).toMatchObject([{ id: held.id }]);
  await expect(access(await account.replica.originalPath(chosen[0].hash))).resolves.toBeUndefined();
}, 60_000);

it("refuses a file added again to a cell the browser filled meanwhile, offering Discard only", async () => {
  const account = await setup();
  const full = [];
  for (let index = 0; index < 50; index++) full.push(await upload(account.f.browser, account.row.id, "file-" + index + ".txt"));
  ok(await account.f.browser.patch(account.route, { values: { [account.evidence.id]: full.slice(0, 49) } }));
  expect(await account.model.refresh(account.selection)).toBe("current");
  const { held, chosen } = await heldByBrowser(account, full);
  expect(await account.uploads.addAgain(held.id)).toBe(true);
  await account.uploads.drain();
  const [refused] = await account.uploads.refused();
  expect(refused).toMatchObject({ rowTitle: "Morning log", propertyName: "Evidence", state: "failed", failure: { reason: "too_many_files" } });
  expect(await localCell(account)).toEqual(full);
  expect(canRetryFile(refused.failure.reason)).toBe(false);
  expect(await account.uploads.held()).toEqual([]);
  expect(await account.engine.readNotSent()).toEqual([]);
  await account.uploads.discard(refused.id);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  expect(await serverCell(account)).toEqual(full);
}, 120_000);

it("removes one waiting file while another is uploading: the other finishes and is attached once", async () => {
  const account = await setup();
  const bytes = Buffer.alloc(2.5 * 1024 * 1024, 3);
  const { kept, chosen } = await keep(account, await picked(account.replica, "big.bin", bytes), "removed.txt");
  let removal;
  account.f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.method === "PATCH" && !removal) removal = account.uploads.remove(kept[1]);
    return response;
  });
  await account.uploads.run();
  expect(await removal).toBe("removed");
  await account.uploads.drain();
  await settle(account);
  const attachments = serverAttachments(account);
  expect(attachments.map(({ filename }) => filename)).toEqual(["big.bin"]);
  expect(await serverCell(account)).toEqual([{ id: attachments[0].id, name: "big.bin" }]);
  expect(cellCommands(account.f)).toHaveLength(1);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  expect(await account.replica.originalPath(chosen[1].hash)).toBeNull();
}, 60_000);

/** The cell shows no entry for a refused file; Changes not sent lists it with the row and property names. */
async function expectRefused(account, reason, extra = {}) {
  const { uploads, selection, row, evidence } = account;
  expect(await uploads.forCell(selection.databaseId, row.id, evidence.id)).toEqual([]);
  expect(await localCell(account)).toBeNull();
  const refused = await uploads.refused();
  expect(refused).toEqual([expect.objectContaining({ rowTitle: "Morning log", propertyName: "Evidence", state: "failed", failure: { reason, ...extra } })]);
  return refused[0];
}

it("refuses a file larger than the server's limit and removes the kept bytes when the refusal is discarded", async () => {
  const account = await setup();
  const bytes = Buffer.alloc(50 * 1024 * 1024 + 1, 9);
  const { chosen } = await keep(account, await picked(account.replica, "huge.mov", bytes));
  const seen = countUploads(account.f);
  await account.uploads.run();
  expect(seen).toEqual(["POST "]);
  const refused = await expectRefused(account, "too_large", { maxBytes: 50 * 1024 * 1024 });
  // Nothing is tried again on its own.
  account.state.clock = 60 * 60_000;
  await account.uploads.run();
  expect(seen).toEqual(["POST "]);
  await account.uploads.discard(refused.id);
  expect(await account.uploads.refused()).toEqual([]);
  expect(await keptRows(account)).toEqual([]);
  expect(await account.replica.originalPath(chosen[0].hash)).toBeNull();
  expect(serverAttachments(account)).toEqual([]);
}, 60_000);

it("waits, without refusing, while the server has too many uploads in progress", async () => {
  const account = await setup();
  await keep(account, "busy.txt");
  let busy = true;
  account.f.uploads(async (request, forward) => {
    if (busy && request.method === "POST")
      return { status: 429, headers: { "retry-after": "30", "content-type": "application/json" }, body: '{"error":"too_many_requests","retryAfter":30}' };
    return forward();
  });
  await account.uploads.run();
  const [row] = await keptRows(account);
  expect(row).toMatchObject({ failure: null, attempts: 1 });
  expect(row.retry_at - Date.now()).toBeGreaterThanOrEqual(25_000);
  busy = false;
  // Not before the time the server asked for.
  const seen = countUploads(account.f);
  await account.uploads.run();
  expect(seen).toEqual([]);
  account.f.uploads(undefined);
  account.state.clock = 60_000;
  await account.uploads.run();
  await settle(account);
  expect(await serverCell(account)).toHaveLength(1);
  expect(await account.uploads.refused()).toEqual([]);
}, 60_000);

it.each(["before", "during"])(
  "holds a file when edit access is lost %s the upload, and sends it after access returns and they retry",
  async (when) => {
    const account = await setup({ member: true });
    const { f, credentials, workspaceId } = account;
    const userId = credentials.identity.userId;
    const bytes = Buffer.alloc(1.5 * 1024 * 1024, 4);
    const { kept, chosen } = await keep(account, await picked(account.replica, "access.txt", bytes));
    const revoke = async () => ok(await f.browser.put("/api/workspaces/" + workspaceId + "/members", { userId, role: "viewer" }));
    if (when === "before") await revoke();
    else
      f.uploads(async (request, forward) => {
        // The server answers 404 for a row the person may no longer edit, as for a deleted one.
        if (request.method === "PATCH" && request.query.get("offset") !== "0") await revoke();
        return forward();
      });
    await account.uploads.run();
    f.uploads(undefined);
    expect(await account.uploads.refused()).toEqual([]);
    expect(await account.uploads.forCell(account.selection.databaseId, account.row.id, account.evidence.id)).toEqual([]);
    await account.uploads.retry(kept[0]);
    await account.uploads.discard(kept[0]);
    expect(await keptRows(account)).toMatchObject([{ id: kept[0], failure: JSON.stringify({ reason: "no_permission" }) }]);
    expect(await account.replica.originalPath(chosen[0].hash)).not.toBeNull();
    expect(serverAttachments(account)).toEqual([]);
    ok(await f.browser.put("/api/workspaces/" + workspaceId + "/members", { userId, role: "editor" }));
    await account.engine.refreshSpaceCatalog(true);
    await account.uploads.retry(kept[0]);
    await account.uploads.drain();
    await settle(account);
    expect(serverAttachments(account)).toHaveLength(1);
    expect(await serverCell(account)).toEqual([{ id: serverAttachments(account)[0].id, name: "access.txt" }]);
    expect(await account.uploads.refused()).toEqual([]);
    expect(await keptRows(account)).toEqual([]);
  },
  60_000,
);

it("attaches a file to a row of a locked database: the lock covers the database's structure, not its cells", async () => {
  const account = await setup();
  await keep(account, "structure.txt");
  ok(await account.f.browser.patch("/api/pages/" + account.selection.databaseId, { locked: true }));
  await account.uploads.run();
  await settle(account);
  expect(await serverCell(account)).toEqual([{ id: serverAttachments(account)[0].id, name: "structure.txt" }]);
}, 60_000);

it("keeps the file without publishing or queuing its edit when the row is locked", async () => {
  const account = await setup();
  const { chosen } = await keep(account, "locked.txt");
  const path = await account.replica.originalPath(chosen[0].hash);
  ok(await account.f.browser.patch("/api/pages/" + account.row.id, { locked: true }));
  await account.uploads.run();
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const [entry] = await account.uploads.refused();
  expect(entry).toMatchObject({ failure: { reason: "locked" } });
  expect(serverAttachments(account)).toEqual([]);
  expect(await serverCell(account)).toBeNull();
  expect(await localCell(account)).toBeNull();
  expect(await account.uploads.forCell(account.selection.databaseId, account.row.id, account.evidence.id)).toEqual([]);
  await account.uploads.discard(entry.id);
  await released(account, path);
}, 60_000);

it.each(["before the upload", "during the upload"])(
  "keeps a file hidden when its row was deleted %s",
  async (when) => {
    const account = await setup();
    const bytes = Buffer.alloc(1.5 * 1024 * 1024, 2);
    const { kept, chosen } = await keep(account, await picked(account.replica, "orphan.bin", bytes));
    const trash = async () => ok(await account.f.browser.delete("/api/pages/" + account.row.id));
    if (when === "before the upload") await trash();
    else
      account.f.uploads(async (request, forward) => {
        if (request.method === "PATCH" && request.query.get("offset") !== "0") await trash();
        return forward();
      });
    await account.uploads.run();
    expect(await account.uploads.refused()).toEqual([]);
    await account.uploads.discard(kept[0]);
    expect(await keptRows(account)).toMatchObject([{ id: kept[0] }]);
    expect(await account.replica.originalPath(chosen[0].hash)).not.toBeNull();
    expect(serverAttachments(account)).toEqual([]);
  },
  60_000,
);

it("refuses a file whose property was deleted on the server", async () => {
  const account = await setup();
  await keep(account, "property.txt");
  ok(await account.f.browser.delete(account.db + "/properties/" + account.evidence.id));
  expect(await account.model.refresh(account.selection)).toBe("current");
  await account.uploads.run();
  const refused = await account.uploads.refused();
  expect(refused).toEqual([expect.objectContaining({ failure: { reason: "property_unavailable" }, propertyName: "Evidence" })]);
  expect(serverAttachments(account)).toEqual([]);
}, 60_000);

it("refuses a file for a cell that already holds the browser's limit of 50 attachments", async () => {
  const account = await setup();
  const full = [];
  for (let index = 0; index < 50; index++) full.push(await upload(account.f.browser, account.row.id, "file-" + index + ".txt"));
  ok(await account.f.browser.patch(account.route, { values: { [account.evidence.id]: full } }));
  await keep(account, "fifty-one.txt");
  await account.uploads.run();
  const [refused] = await account.uploads.refused();
  expect(refused).toMatchObject({ failure: { reason: "too_many_files" } });
  expect(await serverCell(account)).toEqual(full);
  expect(serverAttachments(account)).toHaveLength(50);
}, 60_000);

it("refuses a kept file whose bytes no longer match", async () => {
  const account = await setup();
  const { chosen } = await keep(account, "damaged.txt");
  const path = await account.replica.originalPath(chosen[0].hash);
  await writeFile(path, "changed on disk");
  await account.uploads.run();
  const [refused] = await account.uploads.refused();
  expect(refused).toMatchObject({ failure: { reason: "damaged_copy" } });
  expect(await serverCell(account)).toBeNull();
}, 60_000);

it("sends a cell edit queued by the previous app version once after the file cell table is added", async () => {
  const s = await cells(cleanup, { migrations: beforeFileCells });
  const { f, model, selection, row, kinds, replica, credentials, route } = s;
  const amount = kinds.number[0].id;
  f.instance.setOffline(true);
  const id = await model.setCells(selection, row.id, { [amount]: 4 });
  await replica.close();
  f.instance.setOffline(false);
  const upgraded = await f.open(credentials, undefined, migrations);
  expect(await upgraded.replica.read("SELECT count(*) AS count FROM database_file_uploads")).toEqual([{ count: 0 }]);
  expect(await upgraded.engine.sync()).toEqual({ phase: "idle" });
  expect(cellCommands(f).map((command) => command.id)).toEqual([id]);
  expect(ok(await f.browser.get(route)).row.values[amount]).toBe(4);
  expect(await upgraded.engine.readNotSent()).toEqual([]);
}, 60_000);

/** The account's recovery flow, as the app runs it when the account leaves the iPad, with its journal in memory. */
function recoveryOf(account) {
  const { identity } = account.credentials;
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  let intent = null;
  const journal = {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  };
  return { recovery: new AccountRecovery(account.manager, replicaIdentity, journal), replicaIdentity };
}

/** A kept file in one of two unsent states: still waiting to upload, or uploaded with its cell edit not queued yet. */
async function unsentFile(account, state) {
  if (state === "waiting") account.state.online = false;
  const { chosen } = await keep(account, "unsent.txt");
  if (state === "uploaded") {
    // The server has privately staged the bytes. The replica still holds the file as pending.
    const readLiveRow = account.model.readLiveRow;
    account.model.readLiveRow = async () => {
      throw new Error("not readable yet");
    };
    await account.uploads.run();
    account.model.readLiveRow = readLiveRow;
    expect(await keptRows(account)).toEqual([expect.objectContaining({ command_id: null, attachment_id: expect.any(String) })]);
  }
  return account.replica.originalPath(chosen[0].hash);
}

it.each([
  ["sign_out", "waiting"],
  ["sign_out", "uploaded"],
  ["account_deleted_recovered", "waiting"],
  ["account_deleted_recovered", "uploaded"],
])(
  "offers unsent work on legacy sign-in when the account leaves the iPad (%s) with a file %s",
  async (reason, state) => {
    const account = await setup({ devicePolicy: false });
    // What the app registers in sync/native.ts.
    account.manager.registerUnsentWork(pendingSyncWork);
    account.manager.registerUnsentWork(pendingFileCellWork);
    const path = await unsentFile(account, state);
    const { recovery, replicaIdentity } = recoveryOf(account);
    await recovery.begin(reason, account.replica);
    // The account is not deleted: the person is offered their unsent work first.
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    expect(await recovery.deletionCounts()).toMatchObject({ otherWork: true });
    await expect(access(path)).resolves.toBeUndefined();
    expect(await keptRows(account)).toHaveLength(1);
    await recovery.confirmation(true);
    expect(await recovery.discard()).toBe(true);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    // The replica is gone with its table: opening the account again starts empty.
    const reopened = await account.manager.open(replicaIdentity);
    expect(await reopened.read("SELECT count(*) AS count FROM database_file_uploads")).toEqual([{ count: 0 }]);
  },
  60_000,
);

it("exports waiting files with their row, property, name and bytes when the account leaves the iPad, and counts them", async () => {
  const account = await setup({ devicePolicy: false });
  account.manager.registerUnsentWork(pendingSyncWork);
  account.manager.registerUnsentWork(pendingFileCellWork);
  // One file uploaded with its cell edit queued, one still waiting offline.
  const { chosen: queued } = await keep(account, "queued.txt");
  await account.uploads.run();
  account.state.online = false;
  const { chosen: waiting } = await keep(account, "waiting.pdf");
  const rows = await keptRows(account);
  expect(rows.map(({ command_id }) => command_id !== null)).toEqual([true, false]);
  const paths = [await account.replica.originalPath(queued[0].hash), await account.replica.originalPath(waiting[0].hash)];
  const { recovery } = recoveryOf(account);
  await recovery.begin("sign_out", account.replica);
  expect(await recovery.finish()).toBe(false);
  let manifest, separate;
  const counts = [];
  const shared = await recovery.export(
    async (content, files) => {
      manifest = JSON.parse(content.slice(content.indexOf("{")));
      separate = files;
      return true;
    },
    (count) => {
      counts.push(count);
      return "Unsaved work";
    },
  );
  expect(shared).toBe(true);
  // The queued file is counted with its command, the waiting file on its own.
  expect(manifest.commands.map(({ command }) => command.id)).toEqual([rows[0].command_id]);
  expect(counts).toEqual([2]);
  const fileName = (hash, extension) => `FileCell-${hash}.${extension}`;
  expect(manifest.fileCells).toEqual([
    expect.objectContaining({
      keptId: rows[0].id,
      commandId: rows[0].command_id,
      rowId: account.row.id,
      propertyId: account.evidence.id,
      rowTitle: "Morning log",
      propertyName: "Evidence",
      filename: "queued.txt",
      size: queued[0].size,
      contentType: "text/plain",
      hash: queued[0].hash,
      separateFile: fileName(queued[0].hash, "txt"),
    }),
    expect.objectContaining({
      keptId: rows[1].id,
      commandId: null,
      rowTitle: "Morning log",
      propertyName: "Evidence",
      filename: "waiting.pdf",
      hash: waiting[0].hash,
      separateFile: fileName(waiting[0].hash, "pdf"),
    }),
  ]);
  expect(separate).toEqual([
    { name: fileName(queued[0].hash, "txt"), path: paths[0], hash: queued[0].hash },
    { name: fileName(waiting[0].hash, "pdf"), path: paths[1], hash: waiting[0].hash },
  ]);
  // A copy is not permission to discard: the waiting file and its bytes stay until the person discards them.
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  await expect(access(paths[1])).resolves.toBeUndefined();
  expect(await keptRows(account)).toHaveLength(2);
}, 60_000);

it("keeps a privately staged upload in recovery before a cell command is queued", async () => {
  const account = await setup({ devicePolicy: false });
  account.manager.registerUnsentWork(pendingSyncWork);
  const path = await unsentFile(account, "uploaded");
  const { recovery } = recoveryOf(account);
  await recovery.begin("sign_out", account.replica);
  expect(await recovery.finish()).toBe(false);
  await expect(access(path)).resolves.toBeUndefined();
}, 60_000);

/** A file whose cell edit the server applied before the iPad's projection caught up: the kept copy waits for that. */
async function appliedNotCaughtUp(account, filename = "applied.txt") {
  const { chosen } = await keep(account, filename);
  await account.uploads.run();
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const [row] = await keptRows(account);
  expect(await account.replica.read("SELECT state FROM sync_outbox WHERE id = ?", [row.command_id])).toEqual([{ state: "applied" }]);
  const path = await account.replica.originalPath(chosen[0].hash);
  await expect(access(path)).resolves.toBeUndefined();
  return path;
}

/** The outbox row went another way: its kept file's row went with it, and its bytes are gone. */
async function released(account, path) {
  expect(await keptRows(account)).toEqual([]);
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

it.each([
  ["access to the account's databases changed", (tx) => revokeDatabaseGrants(tx)],
  ["the database left the iPad", (tx, account) => purgeDatabasePage(tx, account.selection.databaseId)],
  ["the row left the iPad", (tx, account) => purgeDatabasePage(tx, account.row.id)],
])(
  "releases a kept file when its applied cell edit is cleared because %s",
  async (_when, clear) => {
    const account = await setup();
    const path = await appliedNotCaughtUp(account);
    await account.replica.write(function* (tx) {
      yield* clear(tx, account);
    });
    await finishFilePurges(account.replica);
    await released(account, path);
  },
  60_000,
);

it("releases a kept file when the server is reset after its cell edit was applied", async () => {
  const account = await setup();
  const path = await appliedNotCaughtUp(account);
  account.f.rotate();
  await account.engine.sync();
  await released(account, path);
}, 60_000);

it("releases a kept file when the database is deleted on the server after its cell edit was applied", async () => {
  const account = await setup();
  const path = await appliedNotCaughtUp(account);
  ok(await account.f.browser.delete("/api/pages/" + account.selection.databaseId));
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await account.model.refresh(account.selection).catch(() => undefined);
  await finishFilePurges(account.replica);
  await released(account, path);
}, 60_000);

it("removes a kept file whose cell edit was applied with the replica when the account's recovery is finished", async () => {
  const account = await setup({ devicePolicy: false });
  account.manager.registerUnsentWork(pendingSyncWork);
  account.manager.registerUnsentWork(pendingFileCellWork);
  const path = await appliedNotCaughtUp(account);
  // A second file still waiting keeps the account on the iPad until the person decides.
  account.state.online = false;
  const { chosen } = await keep(account, "waiting.txt");
  const waiting = await account.replica.originalPath(chosen[0].hash);
  const { recovery } = recoveryOf(account);
  await recovery.begin("sign_out", account.replica);
  expect(await recovery.finish()).toBe(false);
  // The scrub deletes the applied edit, and with it the kept file's row. Its bytes stay until the person decides:
  // the scrub clears the purge queue and keeps files the app authored (open question in the pull request).
  expect(await keptRows(account)).toEqual([expect.objectContaining({ filename: "waiting.txt" })]);
  await expect(access(path)).resolves.toBeUndefined();
  await recovery.confirmation(true);
  expect(await recovery.discard()).toBe(true);
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(waiting)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

it("waits for a row created offline to reach the server before uploading its file", async () => {
  const account = await setup();
  const { f, model, selection, uploads } = account;
  account.state.online = false;
  f.instance.setOffline(true);
  const id = randomUUID();
  await model.createRow(selection, { id, title: "Offline row" });
  account.target = { ...account.target, rowId: id, rowTitle: "Offline row" };
  await keep(account, "new-row.txt");
  f.instance.setOffline(false);
  account.state.online = true;
  const seen = countUploads(f);
  await uploads.run();
  expect(seen).toEqual([]);
  expect(await uploads.refused()).toEqual([]);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await uploads.run();
  await settle(account);
  const [attachment] = f.instance.app.db.$client.prepare("SELECT id FROM attachments WHERE page_id = ?").all(id);
  expect(ok(await f.browser.get(account.db + "/rows/" + id)).row.values[account.evidence.id]).toEqual([{ id: attachment.id, name: "new-row.txt" }]);
}, 60_000);

it("queues nothing when the file is removed while its cell edit is being queued", async () => {
  const account = await setup();
  const { kept } = await keep(account, "removed-late.txt");
  const setCells = account.model.setCells.bind(account.model);
  let removed;
  account.model.setCells = async (...args) => {
    removed ??= await account.uploads.remove(kept[0]);
    return setCells(...args);
  };
  await account.uploads.run();
  // It was not queued yet, so the person's removal wins over the uploader.
  expect(removed).toBe("removed");
  expect(await account.replica.read("SELECT id FROM sync_outbox WHERE json_extract(command, '$.type') = 'row.setCells'")).toEqual([]);
  await settle(account);
  expect(cellCommands(account.f)).toEqual([]);
  expect(await serverCell(account)).toBeNull();
  expect(await keptRows(account)).toEqual([]);
}, 60_000);

it("does not bring back an attachment the person removed while the cell edit was being prepared", async () => {
  const account = await setup();
  const { f, row, route, evidence, model, selection } = account;
  const older = await upload(f.browser, row.id, "older.txt");
  ok(await f.browser.patch(route, { values: { [evidence.id]: [older] } }));
  await keep(account, "newer.txt");
  const readLiveRow = model.readLiveRow.bind(model);
  let edited = false;
  model.readLiveRow = async (...args) => {
    const live = await readLiveRow(...args);
    // The person removes the older attachment just after the uploader read the cell to queue its edit.
    if (!edited && live.row?.values[evidence.id]?.length === 1 && (await keptRows(account))[0]?.attachment_id) {
      edited = true;
      await model.setCells(selection, row.id, { [evidence.id]: null });
    }
    return live;
  };
  await account.uploads.run();
  await settle(account);
  const newer = serverAttachments(account).find(({ filename }) => filename === "newer.txt");
  expect(await serverCell(account)).toEqual([{ id: newer.id, name: "newer.txt" }]);
  expect(await account.engine.readNotSent()).toEqual([]);
}, 60_000);

it("queues one cell edit when two uploaders reach the same recorded attachment at once", async () => {
  const account = await setup();
  await keep(account, "raced.txt");
  const readLiveRow = account.model.readLiveRow.bind(account.model);
  account.model.readLiveRow = async () => {
    throw new Error("not yet");
  };
  await account.uploads.run();
  expect((await keptRows(account))[0].attachment_id).toBeTruthy();
  // Both read the cell before either queues its edit.
  let arrived = 0;
  let release;
  const barrier = new Promise((resolve) => (release = resolve));
  account.model.readLiveRow = async (...args) => {
    const live = await readLiveRow(...args);
    if (++arrived === 2) release();
    if (arrived <= 2) await barrier;
    return live;
  };
  account.state.clock = 60_000;
  const second = uploader(account);
  await Promise.all([account.uploads.run(), second.run()]);
  expect(arrived).toBeGreaterThanOrEqual(2);
  await settle(account);
  expect(cellCommands(account.f)).toHaveLength(1);
  expect(await serverCell(account)).toEqual([{ id: serverAttachments(account)[0].id, name: "raced.txt" }]);
}, 60_000);

it("keeps the iPad's own file when Done is tapped as its cell edit is queued, before the editor saw it", async () => {
  const account = await setup();
  const { f, model, selection, row, evidence } = account;
  const a = await upload(f.browser, row.id, "a.txt");
  const b = await upload(f.browser, row.id, "b.txt");
  ok(await f.browser.patch(account.route, { values: { [evidence.id]: [a, b] } }));
  await settle(account);
  const view = model.openView(selection);
  cleanup.push(async () => view.close());
  const { info } = await view.readRowWindow(row.id);
  // The editor opened on [a, b] and the person removed a. Its value prop is one render behind the replica:
  const base = await localCell(account);
  const shown = base;
  const draft = [b];
  await keep(account, "ipad.txt");
  await account.uploads.run();
  const ipad = (await localCell(account)).find(({ name }) => name === "ipad.txt");
  expect(ipad).toBeTruthy();
  // Done: the save merged against the stale value is refused, nothing is written ...
  const save = (current) =>
    commitDatabaseCell(model, selection, info, true, row.id, evidence, mergeFileDraft(base, draft, current), undefined, undefined, undefined, current);
  await expect(save(shown)).rejects.toBeInstanceOf(CellChanged);
  expect(await localCell(account)).toEqual([a, b, ipad]);
  // ... and the editor merges again against the cell as it is now.
  await save(await localCell(account));
  await settle(account);
  expect(await serverCell(account)).toEqual([b, ipad]);
  expect(await account.engine.readNotSent()).toEqual([]);
  expect(await keptRows(account)).toEqual([]);
}, 60_000);
