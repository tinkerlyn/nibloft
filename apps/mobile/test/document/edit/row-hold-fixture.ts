import { expect } from "vitest";
import { appendDocumentUpdate, type Replica } from "../../../src/storage";
import { replaceCatalog, withCatalogRead } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation } from "../../downloads/fixtures";
import { author, HOME, homeFrames, recheckDocumentGrant, trashed } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, rowsDevice, SERVER } from "./row-fixture";

/** The text typed on this iPad into row `r1`. */
export const TYPED = "kvwtypedonipad";

type Catalog = Parameters<typeof replaceCatalog>[3];

/**
 * Rows `r1` and `r2` of database `DB`, each holding the server's text. Row `r1` has unsent work: a draft (it was created
 * on this iPad, its create applied, and the projection lists it) with an unsent draft row, or an unsent editor row.
 */
export async function unsentRow(kind: "draft" | "editor", team = false, databaseFrame = database()) {
  const d = await rowsDevice(["r1", "r2"], { team, databaseFrame });
  const ipad = author();
  if (kind === "draft") {
    const typed = ipad.append(TYPED);
    const op = d.newId();
    await d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "document_drafts", key: "r1" },
        "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('r1', 'create-r1', ?, ?, ?)",
        [d.session(), generation, DB],
      );
      yield* appendDocumentUpdate(tx, { pageId: "r1", operationId: op, bytes: typed, origin: "local" });
      yield* tx.run({ table: "document_draft_edits", key: "r1" }, "INSERT INTO document_draft_edits VALUES (?, 'r1', ?)", [op, TYPED]);
    });
  } else {
    await d.type(ipad.append(TYPED), TYPED, "r1");
    await d.drafts.journal.settled();
  }
  const unsent = () =>
    d.replica.read<{ operation_id: string }>("SELECT operation_id FROM document_updates WHERE page_id = 'r1' AND origin = 'local' AND acknowledged = 0");
  const before = (await unsent()).map(({ operation_id }) => operation_id);
  expect(before).toHaveLength(1);
  const [{ bytes }] = await d.replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE operation_id = ?", [before[0]!]);
  return {
    ...d,
    kind,
    /** The Yjs client that typed row `r1`'s unsent row: rows of one client can be merged (`mergeUndispatched`). */
    ipad,
    before,
    /** The unsent row's bytes, as the update route carries them. */
    beforeBytes: Buffer.from(bytes).toString("base64url"),
    unsent,
    locked: async () => (await d.replica.read("SELECT 1 FROM document_edit_holds WHERE page_id = 'r1'")).length > 0,
    /** Whether the trash holds row `r1`. */
    held: async () => (await d.replica.read("SELECT 1 FROM document_trash WHERE page_id = 'r1'")).length > 0,
    hold: () => d.replica.read<{ root: string; database_id: string | null }>("SELECT root, database_id FROM document_trash"),
    draft: async () => (await d.replica.read<{ retired: number }>("SELECT retired FROM document_drafts WHERE page_id = 'r1'"))[0]?.retired,
    sent: () => d.requests.filter(({ pageId }) => pageId === "r1").flatMap(({ ids }) => ids),
    /** The rows of `r1` the server accepted, with their bytes. */
    accepted: () => d.server.accepted.filter(({ pageId }) => pageId === "r1").map(({ id, update }) => ({ id, update })),
    /** Whether the database's source selection still holds its projection (`purgeDatabasePage` clears it). */
    projected: async () => (await d.replica.read("SELECT 1 FROM database_selections WHERE database_id = ? AND state IS NOT NULL", [DB])).length > 0,
  };
}
export type UnsentRow = Awaited<ReturnType<typeof unsentRow>>;

/** Held: nothing of the row's server state is left or readable, its unsent row stays with its ID, nothing is sent. */
export async function expectHeld(d: UnsentRow) {
  expect(await d.hold()).toEqual([expect.objectContaining({ root: "r1", database_id: DB })]);
  expect(await d.readable("r1")).toBe(false);
  expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
  expect(await d.recovered("r1")).toBeUndefined();
  if (d.kind === "draft") expect(await d.draft()).toBe(0);
  else expect(await d.head("r1")).toBe("gone");
  // The person sees the unsent text in the recovery list, once, and in the reader: their own typing, nothing of the body.
  expect((await d.sidebarRecovery()).filter((id) => id === "r1")).toEqual(["r1"]);
  expect(await d.drafts.authored("r1")).toBe(true);
  expect(await d.drafts.read("r1")).toEqual({ text: TYPED, issue: "forbidden", ...(d.kind === "editor" && { edits: true }) });
  await d.flush();
  expect(d.sent()).toEqual([]);
}

export async function expectAccessLocked(d: UnsentRow) {
  expect(await d.locked()).toBe(true);
  expect(await d.recovered("r1")).toBeUndefined();
  expect(await d.drafts.read("r1")).toBeUndefined();
  expect(await d.sidebarRecovery()).not.toContain("r1");
  await expect(d.drafts.discard("r1")).rejects.toMatchObject({ code: "forbidden" });
  expect(await d.replica.read("SELECT operation_id, hex(bytes) AS bytes FROM document_updates WHERE page_id = 'r1' AND acknowledged = 0"))
    .toEqual([{ operation_id: d.before[0], bytes: Buffer.from(d.beforeBytes, "base64url").toString("hex").toUpperCase() }]);
  expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  await d.flush();
  expect(d.sent()).toEqual([]);
}

export async function recheckRowGrant(d: UnsentRow, frame: PageFrame) {
  await recheckDocumentGrant(d.replica, { id: "r1", workspaceId: frame.workspaceId, parentId: DB });
}

/**
 * Restored: the projection lists the row again and a newer catalog lets it send its row once, under its own ID and with
 * its own bytes. `frame` is the database as the catalogs list it.
 */
export async function expectSentAfterRestore(d: UnsentRow, frame: PageFrame = database()) {
  await d.publish([frame]);
  await d.upsert("r1");
  if (await d.locked()) {
    await expectAccessLocked(d);
    await recheckRowGrant(d, frame);
  }
  expect(await d.held()).toBe(false);
  await d.publish([frame]);
  await d.download(d.server.snapshot("r1").update, "r1");
  await d.flush();
  await d.flush();
  expect(d.sent()).toEqual(d.before);
  expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
  expect(d.server.text("r1")).toContain(TYPED);
  expect(await d.unsent()).toEqual([]);
  expect(await d.recovered("r1")).toBeUndefined();
}

/**
 * Deleted for good on the web: a catalog no longer shows it in the trash, and its database's batches still leave it
 * out. Nothing tells that from a row out of the account's reach for a while, so it stays held, its typing offered.
 */
export async function expectHeldAfterWebDelete(d: UnsentRow) {
  await d.publish([database()]);
  await expectHeld(d);
  d.projection.next([]);
  expect(await d.model.refresh(selection)).toBe("current");
  await d.publish([database()]);
  await expectHeld(d);
}

/** Access ended: no hold, nothing unsent, the typing recovered once and offered, nothing of the body, nothing sent. */
export async function expectEnded(d: UnsentRow) {
  expect(await d.held()).toBe(false);
  expect(await d.unsent()).toEqual([]);
  expect(await d.recovered("r1")).toBe(TYPED);
  expect(await d.sidebarRecovery()).toContain("r1");
  if (d.kind === "draft") expect(await d.draft()).toBe(1);
  expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  await d.flush();
  expect(d.sent()).toEqual([]);
}

let seq = 1_000;
/** A catalog write on `replica`, listing database `DB`, with `trash` in the trash list. */
export function publishOn(replica: Replica, session: string, trash: string[], read: Parameters<Parameters<typeof withCatalogRead>[1]>[0]) {
  const list = [
    { type: "sidebar", hidden: [], homePageId: HOME, inboxPageId: null, captureTargetPageId: null, trash: { pages: trash.map(trashed), more: false } },
    ...homeFrames,
    database(),
  ] as Catalog;
  seq++;
  return replaceCatalog(
    replica,
    session,
    { incarnation: generation, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) },
    list,
    Date.now(),
    false,
    read,
  );
}
