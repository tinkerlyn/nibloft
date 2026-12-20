import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { selectionKey } from "../../../src/database/model/selection";
import { endDraftAccess, recoverEditorRows } from "../../../src/document/edit/access";
import { endRowBodies } from "../../../src/document/edit/rows";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, rowsDevice, SERVER } from "./row-fixture";
import { expectEnded, expectHeld, expectSentAfterRestore, type Pending, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const states = [["batch"], [null], ["catalog"], ["unresolved"]] as const;

/** Trashes row `r1` on the web and brings its hold to `pending`, as the source batch and the catalogs do. */
async function holdAs(d: UnsentRow, pending: Pending) {
  await d.remove("r1");
  if (pending === null) await d.publish([database()], { trash: ["r1"] });
  else if (pending === "catalog") await d.publish([database()]);
  // The trash list holds more than its first 50: it cannot show the row.
  else if (pending === "unresolved") await d.publish([database()], { more: true });
  await expectHeld(d, pending);
}

/** The row's own body and source are gone, nothing of it is offered or sent, and its database's projection is untouched. */
async function expectNothingLeft(d: UnsentRow) {
  expect(await d.hold()).toEqual([]);
  expect(await d.replica.read("SELECT 1 FROM document_row_sources WHERE page_id = 'r1'")).toEqual([]);
  expect(await scanReplica(d.replica, [SERVER + "r1", TYPED])).toEqual([]);
  expect(await d.recovered("r1")).toBeUndefined();
  expect(await d.sidebarRecovery()).not.toContain("r1");
  await d.flush();
  expect(d.sent()).toEqual([]);
}

/** Row `r1` is listed and downloaded again: both rows are readable and the database's projection was never cleared. */
async function expectBothReadable(d: UnsentRow) {
  expect(await d.readable("r1")).toBe(true);
  expect(await d.readable("r2")).toBe(true);
  expect(await d.projected()).toBe(true);
  expect(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id IN ('r1', 'r2') AND kind = 'document'")).toHaveLength(2);
}

describe("a held database row's draft discarded", () => {
  it("in the trash, then its source dropped by a batch, then restored: the next catalog keeps the database's projection", async () => {
    const d = await unsentRow("draft");
    await holdAs(d, null);
    await d.drafts.discard("r1");
    // Released in the discard's write: nothing is left to hold.
    expect(await d.hold()).toEqual([]);
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    expect(await d.replica.read("SELECT 1 FROM document_row_sources WHERE page_id = 'r1'")).toEqual([]);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.publish([database()]);
    await expectBothReadable(d);
    await d.flush();
    expect(d.sent()).toEqual([]);
  });

  describe.each(states)("while its hold waits for %s", (pending) => {
    it("then restored: both rows readable, the database's projection kept, nothing sent or offered", async () => {
      const d = await unsentRow("draft");
      await holdAs(d, pending);
      await d.drafts.discard("r1");
      expect(await d.hold()).toEqual([]);
      expect(await d.sidebarRecovery()).not.toContain("r1");
      await d.upsert("r1");
      await d.publish([database()]);
      await d.download(d.server.snapshot("r1").update, "r1");
      await d.publish([database()]);
      await expectBothReadable(d);
      await d.flush();
      expect(d.sent()).toEqual([]);
      expect(await d.recovered("r1")).toBeUndefined();
    });

    it("then deleted for good: nothing of the row is left or offered, and the other row stays readable", async () => {
      const d = await unsentRow("draft");
      await holdAs(d, pending);
      await d.drafts.discard("r1");
      await d.publish([database()]);
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("current");
      await d.publish([database()]);
      await expectNothingLeft(d);
      expect(await d.readable("r2")).toBe(true);
      expect(await d.projected()).toBe(true);
    });

    it("then its database goes: nothing of the row is left or offered", async () => {
      const d = await unsentRow("draft");
      await holdAs(d, pending);
      await d.drafts.discard("r1");
      await d.publish([]);
      await expectNothingLeft(d);
    });
  });
});

describe("a held database row whose unsent work goes otherwise: released in that write", () => {
  it.each(["acknowledged", "recovered as text"] as const)("its last unsent editor row %s", async (how) => {
    const d = await unsentRow("editor");
    await holdAs(d, "batch");
    await d.replica.write((tx) => (how === "acknowledged" ? acknowledgeDocumentUpdate(tx, "r1", d.before[0]!) : recoverEditorRows(tx, "r1")));
    expect(await d.hold()).toEqual([]);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.publish([database()]);
    await expectBothReadable(d);
  });

  it("its draft retired as text (a row it depends on is missing)", async () => {
    const d = await unsentRow("draft");
    await holdAs(d, "catalog");
    await d.replica.write((tx) => endDraftAccess(tx, "r1", "dependencies"));
    expect(await d.hold()).toEqual([]);
    expect(await d.recovered("r1")).toBe(TYPED);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.publish([database()]);
    await expectBothReadable(d);
  });

  it("an unsent row that is not the last keeps the hold", async () => {
    const d = await unsentRow("draft");
    await holdAs(d, "batch");
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    // The draft itself is still unsent work.
    expect(await d.pending()).toBe("batch");
  });
});

describe("a row body's hold with nothing left to keep (as no write leaves one)", () => {
  /** Records a hold of `r1` the release triggers did not see, as an earlier fault might leave one. */
  const staleHold = (d: UnsentRow, pending: Pending) =>
    d.replica.write((tx) =>
      tx.run({ table: "document_trash", key: "r1" }, "INSERT INTO document_trash(page_id, root, database_id, pending) VALUES ('r1', 'elsewhere', ?, ?)", [
        DB,
        pending,
      ]),
    );

  it.each(states)("waiting for %s while the row is listed: the catalog releases it and purges nothing", async (pending) => {
    const d = await unsentRow("draft");
    await d.drafts.discard("r1");
    await staleHold(d, pending);
    await d.publish([database()]);
    expect(await d.hold()).toEqual([]);
    await expectBothReadable(d);
  });

  it.each(states)("waiting for %s after a batch dropped the row: only the row's own body ends", async (pending) => {
    const d = await unsentRow("draft");
    await d.drafts.discard("r1");
    await d.remove("r1");
    await staleHold(d, pending);
    await d.publish([database()]);
    await expectNothingLeft(d);
    expect(await d.readable("r2")).toBe(true);
    expect(await d.projected()).toBe(true);
  });
});

/** Database `DB` as a catalog lists it to an account with edit access only: the trash shows none of its rows. */
const editable = (): PageFrame => ({ ...database(), role: "editor" });
/** Database `DB` in a space the account is no member of (shared with it): the trash covers the account's spaces only. */
const shared = (): PageFrame => ({ ...database(), workspaceId: "elsewhere" });

const unseen = [
  ["without full access to the database", editable, {}],
  ["in a space the account is no member of", shared, {}],
  ["past the trash list's first 50", database, { more: true }],
] as const;

describe.each(["draft", "editor"] as const)("a database row with an unsent %s row, trashed where the catalog's trash cannot show it", (kind) => {
  describe.each(unseen)("%s", (_, frame, options) => {
    /** Trashed on the web: the batch drops the row, and no catalog can show it in the trash. */
    async function unresolved() {
      const d = await unsentRow(kind);
      await d.publish([frame()], options);
      await d.remove("r1");
      await expectHeld(d, "batch");
      await d.publish([frame()], options);
      await expectHeld(d, "unresolved");
      // The person opens the database day after day: still in the trash, never listed, never ended.
      for (let day = 0; day < 3; day++) {
        d.projection.next([]);
        expect(await d.model.refresh(selection)).toBe("current");
        await d.publish([frame()], options);
      }
      await expectHeld(d, "unresolved");
      return d;
    }

    it("stays held through every batch; restored, it sends its row once, under its ID and with its bytes", async () => {
      const d = await unresolved();
      await expectSentAfterRestore(d, frame());
    });

    it("its database goes: access ends, its typing offered once", async () => {
      const d = await unresolved();
      await d.publish([], options);
      await expectEnded(d);
      await d.publish([], options);
      expect(await d.recovered("r1")).toBe(TYPED);
    });
  });

  it("a later catalog whose trash would show the row decides as one: the next batch ends it", async () => {
    const d = await unsentRow(kind);
    await holdAs(d, "unresolved");
    await d.publish([database()]);
    await expectHeld(d, "catalog");
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectEnded(d);
  });

  it("a later catalog whose trash could not show it takes a `catalog` hold back: no batch ends it", async () => {
    const d = await unsentRow(kind);
    await holdAs(d, "catalog");
    await d.publish([database()], { more: true });
    await expectHeld(d, "unresolved");
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d, "unresolved");
  });

  it("batches published without the watch (the download queue's) never end a `catalog` hold; the next watched one does", async () => {
    const d = await unsentRow(kind);
    await holdAs(d, "catalog");
    // What `publishProjection` does for the download queue's source downloads: `endRowBodies` with no `fetched`.
    for (let i = 0; i < 5; i++) {
      await d.replica.write((tx) => endRowBodies(tx, Date.now(), { database: DB, selection: selectionKey(selection) }));
      await d.publish([database()]);
    }
    await expectHeld(d, "catalog");
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectEnded(d);
  });
});

describe("the reader of a held row's draft with a plain-text buffer", () => {
  it("shows only the recorded typing in every hold state, the whole buffer again once released; nothing stored changes", async () => {
    const d = await unsentRow("draft");
    // The buffer holds the whole text as the person saw it: another person's line and their own typing.
    const buffer = `alpha ${SERVER}r1 omega\n${TYPED}`;
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = 'r1'", [buffer]),
    );
    const stored = async () =>
      (await d.replica.read<{ recovery_text: string | null }>("SELECT recovery_text FROM document_drafts WHERE page_id = 'r1'"))[0]?.recovery_text;
    const expectTypingOnly = async (pending: Pending) => {
      expect(await d.pending()).toBe(pending);
      expect(await d.drafts.read("r1")).toEqual({ text: TYPED, issue: "forbidden" });
      expect(await stored()).toBe(buffer);
    };
    await d.remove("r1");
    await expectTypingOnly("batch");
    await d.publish([database()], { trash: ["r1"] });
    await expectTypingOnly(null);
    await d.publish([database()]);
    await expectTypingOnly("catalog");
    await d.publish([database()], { more: true });
    await expectTypingOnly("unresolved");
    // Restored: listed again, the body downloaded again; the draft reads as before it was held.
    await d.upsert("r1");
    expect(await d.pending()).toBeUndefined();
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    expect((await d.drafts.read("r1"))?.text).toBe(buffer);
    expect(await stored()).toBe(buffer);
  });
});

describe("a row with no unsent work never held", () => {
  it("dropped by a batch: no hold, its body and source end, its database untouched", async () => {
    const d = await rowsDevice(["r1", "r2"]);
    await d.remove("r1");
    expect(await d.replica.read("SELECT 1 FROM document_trash")).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM document_row_sources WHERE page_id = 'r1'")).toEqual([]);
    expect(await d.readable("r2")).toBe(true);
  });
});
