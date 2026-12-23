import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DocumentDrafts } from "../../../src/document/drafts";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { clearSelection } from "../../../src/database/model/purge";
import { selectionKey } from "../../../src/database/model/selection";
import { appendDocumentUpdate } from "../../../src/storage";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { markReset, purgeConfirmedPermanentDelete } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { selection } from "../../database/fixture";
import { identity, page } from "../../downloads/fixtures";
import { author, device, RESTORED, type Device } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, draftRow, requestTrash, rowsDevice, SERVER } from "./row-fixture";
import { TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/**
 * Unsent editor typing the reader cannot show in its page (`outOfView`), beyond the held rows of
 * `row-hold-typing.test.ts`: a page of the catalog's own in the trash, and a database row that cannot be read for now
 * and is not held, or that the app hides while this iPad's own request to trash its database waits. It is listed once,
 * read as the characters typed, ends as a held row's does, and Discard is final.
 */

const OFFER = { text: TYPED, issue: "forbidden" };
const open = (d: Pick<Device, "replica">) =>
  SyncEngine.open(d.replica, {
    transport: { supportsSidebarCommands: () => true } as SyncTransport,
    digest: async () => new Uint8Array(32),
    randomBytes,
  });
/** What the sidebar lists after `change`, which must tell it. */
async function listedAfter(engine: SyncEngine, change: () => Promise<unknown>) {
  let told = 0;
  const stop = engine.subscribeSidebar(() => told++, true);
  await change();
  stop();
  expect(told).toBeGreaterThan(0);
  return (await engine.readSidebarSnapshot()).tree.documentRecovery ?? [];
}

/** Page `p`, holding the server's line, with Enter in the middle of that line and typing unsent, in the trash. */
async function trashedPage() {
  const d = await device([page("p")]);
  const web = author();
  d.server.web("p", web.append(`alpha ${SERVER} omega`));
  await d.download(d.server.snapshot("p").update);
  const ipad = author();
  ipad.receive(d.server.snapshot("p").update);
  await d.type(ipad.split(0, "alpha ".length), "\n");
  await d.type(ipad.append(TYPED), TYPED);
  await d.drafts.journal.settled();
  expect(await d.sidebarRecovery()).toEqual([]);
  expect(await d.drafts.read("p")).toBeUndefined();
  await d.publish([], { trash: ["p"] });
  return d;
}

describe("a page of the catalog's own in the trash, with unsent editor typing", () => {
  it("is listed once and read as the characters typed, with nothing of anyone else's, and nothing is sent", async () => {
    const d = await trashedPage();
    expect(await scanReplica(d.replica, [SERVER])).toEqual(["document_updates.bytes"]);
    expect(await d.sidebarRecovery()).toEqual(["p"]);
    expect(await d.drafts.authored("p")).toBe(true);
    expect(await d.drafts.read("p")).toEqual(OFFER);
    await d.drafts.retry("p");
    await d.flush();
    expect(d.requests).toEqual([]);
    expect(await d.drafts.read("p")).toEqual(OFFER);
  });

  it("leaves the list when it is restored, and its rows are sent once", async () => {
    const d = await trashedPage();
    await d.publish([page("p")]);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("p")).toBeUndefined();
    await d.download(d.server.snapshot("p").update);
    await d.flush();
    await d.flush();
    // The two rows were merged before their first request.
    const sent = d.requests.flatMap(({ ids }) => ids);
    expect(sent).toHaveLength(1);
    expect(d.server.accepted.map(({ id }) => id)).toEqual(sent);
    expect(d.server.text("p").split(TYPED)).toHaveLength(2);
  });

  it("offers the same text, once, when it is deleted for good", async () => {
    const d = await trashedPage();
    await d.publish([]);
    expect(await d.sidebarRecovery()).toEqual(["p"]);
    expect(await d.drafts.read("p")).toEqual({ text: TYPED, issue: "gone", recovered: true });
    expect(await scanReplica(d.replica, [SERVER])).toEqual([]);
  });

  it("is gone for good after Discard: the hold stays for the trash, the restored page has none of it and no block", async () => {
    const d = await trashedPage();
    expect(await listedAfter(open(d), () => d.drafts.discard("p"))).toEqual([]);
    expect(await d.drafts.read("p")).toBeUndefined();
    expect(await d.drafts.authored("p")).toBe(false);
    expect(await scanFiles(d.replica, d.root, [TYPED, SERVER])).toEqual([]);
    expect(await d.replica.read("SELECT page_id FROM document_trash")).toEqual([{ page_id: "p" }]);
    await d.publish([page("p")]);
    await d.download(d.server.snapshot("p").update);
    await d.flush();
    expect(d.requests).toEqual([]);
    expect(await d.head()).toBeNull();
  });

  it("leaves no hold when it is deleted for good after Discard: the catalog's purge takes it", async () => {
    const d = await trashedPage();
    await d.drafts.discard("p");
    await d.publish([]);
    expect(await d.replica.read("SELECT page_id FROM document_trash")).toEqual([]);
    expect(await d.sidebarRecovery()).toEqual([]);
  });
});

/** Row `r1` with unsent editor typing that cannot be read and is not held: the account's access is checked again. */
async function unreadableRow() {
  const d = await unsentRow("editor");
  const engine = open(d);
  expect(await listedAfter(engine, () => d.replica.write((tx) => markReset(tx, "grants_changed")))).toEqual(["r1"]);
  expect(await d.readable("r1")).toBe(false);
  expect(await d.held()).toBe(false);
  return { ...d, engine };
}

describe("a database row that cannot be read for now and is not held, with unsent editor typing", () => {
  it("is listed once and read as the characters typed, through the next catalog, and nothing is sent", async () => {
    const d = await unreadableRow();
    for (const next of [async () => {}, () => d.publish([database()])]) {
      await next();
      expect(await d.held()).toBe(false);
      expect(await d.sidebarRecovery()).toEqual(["r1"]);
      expect(await d.drafts.authored("r1")).toBe(true);
      expect(await d.drafts.read("r1")).toEqual(OFFER);
      await d.drafts.retry("r1");
      await d.flush();
      expect(d.sent()).toEqual([]);
    }
  });

  it("leaves the list, which is told, when its database's batch lists it again, and is sent once", async () => {
    const d = await unreadableRow();
    await d.publish([database()]);
    expect(await listedAfter(d.engine, () => d.upsert("r1"))).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await d.publish([database()]);
    await d.flush();
    await d.flush();
    expect(d.sent()).toEqual(d.before);
  });

  it.each([
    ["the batch leaves it out", (d: UnsentRow) => d.remove("r1"), { ...OFFER }],
    ["a catalog no longer lists its database", (d: UnsentRow) => d.publish([]), { ...OFFER }],
    ["this iPad deletes it for good", (d: UnsentRow) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now())), { text: TYPED, issue: "gone", recovered: true }],
  ])("stays listed once with the same text when %s", async (_name, end, offer) => {
    const d = await unreadableRow();
    await d.publish([database()]);
    await end(d);
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(offer);
  });

  it("is gone for good after Discard, which tells the sidebar", async () => {
    const d = await unreadableRow();
    expect(await listedAfter(d.engine, () => d.drafts.discard("r1"))).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await scanFiles(d.replica, d.root, [TYPED])).toEqual([]);
    await d.publish([database()]);
    await d.upsert("r1");
    await d.flush();
    expect(d.sent()).toEqual([]);
    expect(await d.unsent()).toEqual([]);
  });

  // Known limit (README, Not yet supported): no catalog changes with it, so the sidebar lists it at its next refresh.
  it("is offered at once, and listed from the sidebar's next refresh, when only its database's projection is dropped", async () => {
    const d = await unsentRow("editor");
    let told = 0;
    const stop = open(d).subscribeSidebar(() => told++, true);
    await d.replica.write((tx) => clearSelection(tx, selectionKey(selection)));
    stop();
    expect(told).toBe(0);
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(OFFER);
  });

  it("tells the sidebar nothing of a batch when no row it lists has unsent editor typing", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    let told = 0;
    const stop = open(d).subscribeSidebar(() => told++, true);
    await d.upsert("r1");
    stop();
    expect(told).toBe(0);
  });
});

describe("a database row with unsent editor typing while this iPad's own request to trash its database waits", () => {
  const under = (): PageFrame[] => [page("top"), { ...database(), parentId: "top", tree: { ...database().tree!, parentId: "top" } }];

  it.each([
    ["its database", DB, () => [database()]],
    ["the page above its database", "top", under],
    ["its database, the row a favourite the catalog lists itself", DB, () => [database(), { ...page("r1"), kind: "row", parentId: DB, tree: null } as PageFrame]],
  ])("trashing %s: is listed once and read as the characters typed, until the request is refused; then it is sent once", async (_name, target, frames) => {
    const d = await unsentRow("editor");
    await d.publish(frames());
    const engine = open(d);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    let refused = async () => {};
    expect(await listedAfter(engine, async () => void (refused = (await requestTrash(d, target)) as never))).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(OFFER);
    expect(await listedAfter(engine, () => refused())).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await d.flush();
    await d.flush();
    expect(d.server.text("r1").split(TYPED)).toHaveLength(2);
  });

  it("is still sent meanwhile, once, as the server still takes it, and leaves the list", async () => {
    const d = await unsentRow("editor");
    await requestTrash(d, DB);
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    await d.flush();
    await d.flush();
    expect(d.server.text("r1").split(TYPED)).toHaveLength(2);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
  });

  it("stays listed once when the database goes to the trash", async () => {
    const d = await unsentRow("editor");
    await requestTrash(d, DB);
    await d.publish([], { trash: [DB] });
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(OFFER);
  });

  it("is gone for good after Discard, which tells the sidebar", async () => {
    const d = await unsentRow("editor");
    const engine = open(d);
    await requestTrash(d, DB);
    expect(await listedAfter(engine, () => d.drafts.discard("r1"))).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await scanFiles(d.replica, d.root, [TYPED])).toEqual([]);
    await d.flush();
    expect(d.requests).toEqual([]);
  });

  it.each([
    ["another page", "top", () => [page("top"), database()]],
    ["the row alone, which its database still shows", "r1", () => [database()]],
  ])("a request to trash %s changes nothing: the typing stays the editor's", async (_name, target, frames) => {
    const d = await unsentRow("editor");
    await d.publish(frames());
    await requestTrash(d, target);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
  });
});

it.each<[string, PageFrame]>([
  ["as it was", page("p")],
  ["locked", { ...page("p"), locked: true }],
  ["to read only", { ...page("p"), role: "viewer" }],
])("a page the catalog lists %s keeps its unsent typing to the editor", async (_how, frame) => {
  const d = await device([page("p")]);
  await d.type(author().append(TYPED), TYPED);
  await d.drafts.journal.settled();
  await d.publish([frame]);
  await d.replica.write((tx) => markReset(tx, "grants_changed"));
  expect(await d.sidebarRecovery()).toEqual([]);
  expect(await d.drafts.read("p")).toBeUndefined();
  await d.drafts.discard("p");
  expect(await d.rows()).toHaveLength(1);
});

describe("held rows over time", () => {
  it("are listed after a relaunch; Discard is final across a relaunch and leaves the other rows alone", async () => {
    const d = await unsentRow("editor");
    await d.type(author().append("typed into r2"), "typed into r2", "r2");
    await d.drafts.journal.settled();
    await d.remove("r1", "r2");
    await d.replica.close();
    let replica = await d.manager.open(identity);
    const drafts = () => new DocumentDrafts(replica, () => true, d.newId);
    const listed = async () => (await readSidebarSnapshot(replica)).tree.documentRecovery;
    expect(await listed()).toEqual(["r1", "r2"]);
    expect(await drafts().read("r1")).toEqual(OFFER);
    await drafts().discard("r1");
    await replica.close();
    replica = await d.manager.open(identity);
    expect(await listed()).toEqual(["r2"]);
    expect(await drafts().read("r1")).toBeUndefined();
    expect(await drafts().read("r2")).toEqual({ text: "typed into r2", issue: "forbidden" });
    expect(await scanFiles(replica, d.root, [TYPED])).toEqual([]);
    await replica.close();
  });

  it("held, released and held again three times, are listed once each time and sent once at the end", async () => {
    const d = await unsentRow("editor");
    const row = { ...page("r1"), kind: "row", parentId: DB } as PageFrame;
    for (let round = 0; round < 3; round++) {
      await d.remove("r1");
      expect(await d.sidebarRecovery()).toEqual(["r1"]);
      expect(await d.drafts.read("r1")).toEqual(OFFER);
      await d.flush();
      expect(d.sent()).toEqual([]);
      await d.publish([database(), row]);
      expect(await d.sidebarRecovery()).toEqual([]);
      await d.publish([database()]);
      expect(await d.sidebarRecovery()).toEqual(["r1"]);
      await d.upsert("r1");
      expect(await d.sidebarRecovery()).toEqual([]);
    }
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    await d.flush();
    expect(d.sent()).toEqual(d.before);
  });

  it("show the text that deleting the row for good then offers", async () => {
    const d = await unsentRow("editor");
    await d.type(d.ipad.append("two"), "two", "r1");
    await d.type(d.ipad.append("three"), "\nthree", "r1");
    await d.drafts.journal.settled();
    await d.remove("r1");
    const shown = (await d.drafts.read("r1"))!.text;
    expect(shown).toBe(`${TYPED}two\nthree`);
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now()));
    expect(await d.recovered("r1")).toBe(shown);
  });
});

const LOST = "qzxlosttext";
/** This iPad journals text the server lost from the page, the only copy left, as server state; `erased`, only its deletion. */
async function giveBack(d: Pick<Device, "drafts" | "server" | "session" | "generation">, id = "r1", erased = false) {
  const lost = author();
  lost.receive(d.server.snapshot(id).update);
  const added = lost.append(LOST);
  const update = erased ? lost.erase(LOST) : added;
  await d.drafts.journal.queue({ pageId: id, session: d.session(), generation: d.generation(), update, typed: "", server: true });
  await d.drafts.journal.settled();
}

describe("a held row whose rows also give back text the server lost", () => {
  it("shows the person's typing alone, and says that Discard deletes the other text too", async () => {
    const d = await unsentRow("editor");
    await giveBack(d);
    await d.remove("r1");
    expect(await d.drafts.read("r1")).toEqual({ ...OFFER, server: true });
    await d.drafts.discard("r1");
    expect(await d.rows("r1")).toEqual([]);
    expect(await d.sidebarRecovery()).toEqual([]);
  });

  it("says it for a row with a draft too", async () => {
    const d = await unsentRow("draft");
    await giveBack(d);
    await d.remove("r1");
    expect(await d.drafts.read("r1")).toEqual({ ...OFFER, server: true });
  });
});

/** What the reader is told of text the server lost with nothing typed beside it: that it is there, and no word of it. */
const NAMED = { text: "", issue: "gone", server: true };

describe("a page out of view with nothing unsent but text the server lost", () => {
  /** Row `r1`, held, whose only unsent row is that text. */
  async function lostRow() {
    const d = await rowsDevice(["r1", "r2"]);
    await giveBack(d);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    const engine = open(d);
    expect(await listedAfter(engine, () => d.remove("r1"))).toEqual(["r1"]);
    return { ...d, engine };
  }
  /** The row is back, and the sender has had its turns. */
  async function restore(d: Awaited<ReturnType<typeof rowsDevice>>) {
    await d.publish([database()]);
    await d.upsert("r1");
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    await d.flush();
  }

  it("is listed once and named without the text, and gives the text back once the row is restored", async () => {
    const d = await lostRow();
    expect(await d.replica.read("SELECT page_id FROM document_trash")).toEqual([{ page_id: "r1" }]);
    expect(await d.drafts.authored("r1")).toBe(true);
    expect(await d.drafts.read("r1")).toEqual(NAMED);
    await d.drafts.retry("r1");
    await d.flush();
    expect(d.requests).toEqual([]);
    await restore(d);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(d.server.text("r1").split(LOST)).toHaveLength(2);
    expect(await d.rows("r1")).toEqual([]);
  });

  it("is gone for good after Discard, from every file; the list is told, and nothing is sent when the row is restored", async () => {
    const d = await lostRow();
    expect(await scanReplica(d.replica, [LOST])).toEqual(["document_updates.bytes"]);
    expect(await listedAfter(d.engine, () => d.drafts.discard("r1"))).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.drafts.authored("r1")).toBe(false);
    expect(await d.rows("r1")).toEqual([]);
    expect(await scanFiles(d.replica, d.root, [LOST])).toEqual([]);
    expect(await d.replica.read("SELECT page_id FROM document_trash")).toEqual([]);
    await restore(d);
    expect(d.requests).toEqual([]);
    expect(d.server.text("r1")).not.toContain(LOST);
    expect(await d.head("r1")).toBeFalsy();
  });

  it("keeps the account from being signed out without the question, until Discard", async () => {
    const d = await lostRow();
    expect(await d.manager.hasOtherUnsentWork(d.replica)).toBe(true);
    await expect(d.manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    expect(await d.drafts.read("r1")).toEqual(NAMED);
    await d.drafts.discard("r1");
    expect(await d.manager.hasOtherUnsentWork(d.replica)).toBe(false);
  });

  it("is still listed after signing in again, and is given back then", async () => {
    const d = await lostRow();
    await d.publish([database()], { session: "again" });
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(NAMED);
    await restore(d);
    expect(d.server.text("r1").split(LOST)).toHaveLength(2);
  });

  it("goes with the person's own changes that typed nothing, and is not listed for those alone", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    for (const id of ["r1", "r2"]) {
      const ipad = author();
      ipad.receive(d.server.snapshot(id).update);
      // Such a row can hold a copy of someone else's words, as this one does: that is not text the server lost.
      await d.type(ipad.split(0, "alpha ".length), "", id);
    }
    await giveBack(d);
    await d.remove("r1", "r2");
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(NAMED);
    expect(await d.drafts.read("r2")).toBeUndefined();
    await d.drafts.discard("r1");
    await d.drafts.discard("r2");
    expect(await d.rows("r1")).toEqual([]);
    expect(await d.rows("r2")).toHaveLength(1);
  });

  // The body the text came from is on the iPad until the page is held: Discard would leave it there, and the next editing
  // session would send it back. And such a page may only be out of view for now.
  it.each([
    ["access is checked again", (d: Device) => d.replica.write((tx) => markReset(tx, "grants_changed"))],
    ["this iPad's own request to trash its database waits", (d: Device) => requestTrash(d, DB)],
  ])("is not listed while its body is still on the iPad (%s), nor discarded, and is once the row is held", async (_name, leave) => {
    const d = await rowsDevice(["r1", "r2"]);
    const before = d.server.snapshot("r1").update;
    d.server.web("r1", author().append(LOST));
    await d.download(d.server.snapshot("r1").update, "r1");
    d.server.restore("r1", before);
    await giveBack(d);
    await leave(d);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await d.drafts.discard("r1");
    expect(await d.rows("r1")).toHaveLength(1);
    await d.publish([], { trash: [DB] });
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(NAMED);
    await d.drafts.discard("r1");
    expect(await scanFiles(d.replica, d.root, [LOST])).toEqual([]);
  });

  it("is not listed for another page that is held", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    await giveBack(d, "r1");
    await giveBack(d, "r2");
    await d.remove("r2");
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    expect(await d.sidebarRecovery()).toEqual(["r2"]);
    expect(await d.drafts.read("r1")).toBeUndefined();
  });

  // The sentence says that the iPad has text and tries to send it back, so it must hold for every page listed.
  it("is not listed when what the server lost is only a deletion", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    await giveBack(d, "r1", true);
    await d.remove("r1");
    expect(await d.rows("r1")).toHaveLength(1);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.drafts.authored("r1")).toBe(false);
  });

  it("leaves the list when the server is restored from a backup: text from before that is never sent, and goes once the row is back", async () => {
    const d = await lostRow();
    d.server.restoreGeneration(RESTORED);
    d.projection.generation(RESTORED);
    expect(await listedAfter(d.engine, () => d.publish([database()], { generation: RESTORED }))).toEqual([]);
    expect(await d.rows("r1")).toHaveLength(1);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await restore(d);
    expect(await d.readable("r1")).toBe(true);
    expect(await d.rows("r1")).toEqual([]);
    expect(d.requests).toEqual([]);
    expect(d.server.text("r1")).not.toContain(LOST);
  });

  it.each([
    ["this iPad deletes it for good", (d: Device) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now()))],
    ["the account's session ends for good", (d: Device) => d.replica.write((tx) => endAccountDocumentAccess(tx))],
  ])("goes by itself, and leaves the list, when %s", async (_name, end) => {
    const d = await lostRow();
    await end(d);
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.recovered("r1")).toBeUndefined();
    expect(await scanReplica(d.replica, [LOST])).toEqual([]);
  });

  it("stays, and stays listed, when the row is deleted for good on the web, which nothing tells this iPad", async () => {
    const d = await lostRow();
    await d.publish([database()]);
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await d.publish([database()]);
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(NAMED);
  });

  it("a page of the catalog's own in the trash is listed the same way, until it is deleted for good or discarded", async () => {
    for (const end of ["purge", "discard"] as const) {
      const d = await device([page("p")]);
      d.server.web("p", author().append(`alpha ${SERVER} omega`));
      await d.download(d.server.snapshot("p").update);
      await giveBack(d, "p");
      expect(await d.sidebarRecovery()).toEqual([]);
      await d.publish([], { trash: ["p"] });
      expect(await d.sidebarRecovery()).toEqual(["p"]);
      expect(await d.drafts.read("p")).toEqual(NAMED);
      if (end === "purge") await d.publish([]);
      else await d.drafts.discard("p");
      expect(await d.sidebarRecovery()).toEqual([]);
      expect(await d.drafts.read("p")).toBeUndefined();
      expect(await scanReplica(d.replica, [LOST])).toEqual([]);
    }
  });

  it("is named in a row created on this iPad too, whose draft typed nothing that is unsent", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    await draftRow(d, "r1");
    const ipad = author();
    ipad.receive(d.server.snapshot("r1").update);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "r1", operationId: d.newId(), bytes: ipad.erase(`alpha ${SERVER}r1 omega`), origin: "local" }));
    await giveBack(d);
    await d.remove("r1");
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toMatchObject({ text: "", issue: "forbidden", server: true });
    await d.drafts.discard("r1");
    expect(await d.rows("r1")).toEqual([]);
    expect(await scanFiles(d.replica, d.root, [LOST])).toEqual([]);
  });
});

it.each<[string, string, () => Promise<Device | UnsentRow>]>([
  [
    "a held row's editor typing",
    "r1",
    async () => {
      const d = await unsentRow("editor");
      await d.remove("r1");
      return d;
    },
  ],
  [
    "a held row's draft",
    "r1",
    async () => {
      const d = await unsentRow("draft");
      await d.remove("r1");
      return d;
    },
  ],
  [
    "recovery text",
    "p",
    async () => {
      const d = await trashedPage();
      await d.publish([]);
      return d;
    },
  ],
])("Discard makes the sender forget the page's waits and refusal counts: %s", async (_offer, id, make) => {
  const d = await make();
  const reset = vi.spyOn(d.drafts.sender, "reset");
  await d.drafts.discard(id);
  expect(reset).toHaveBeenCalledWith(id);
});
