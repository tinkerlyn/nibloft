import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";
import { apiError } from "../../../src/connection/errors";
import { selectionKey } from "../../../src/database/model/selection";
import { draftParagraphs, draftText, editDraft } from "../../../src/document/draftText";
import { endDraftAccess, recordDraftText, recoverEditorRows } from "../../../src/document/edit/access";
import { acknowledgeDocumentEdits, appendDocumentEdit, mergeUndispatched, prependDocumentEdit } from "../../../src/document/edit/journal";
import { endRowBodies } from "../../../src/document/edit/rows";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { purgeConfirmedPermanentDelete } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation, page } from "../../downloads/fixtures";
import { author, device, RESTORED } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";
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

describe("the release triggers keep a hold that still has something to keep", () => {
  /** An unsent editor row of `r1`, typed into its body, with its journal row. */
  async function editorRow(d: UnsentRow, text: string) {
    const operationId = d.newId();
    await d.replica.write((tx) =>
      appendDocumentEdit(tx, { pageId: "r1", operationId, update: author().append(text), session: d.session(), generation, typed: text }),
    );
    return operationId;
  }

  it("its draft retiring while an unsent editor row remains; then each row acknowledged, the last one releasing it", async () => {
    const d = await unsentRow("draft");
    const editor = await editorRow(d, "editortext");
    await d.remove("r1");
    expect(await d.pending()).toBe("batch");
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET retired = 1 WHERE page_id = 'r1'"));
    expect(await d.pending()).toBe("batch");
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "r1", [d.before[0]!]));
    expect(await d.pending()).toBe("batch");
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "r1", [editor]));
    expect(await d.hold()).toEqual([]);
  });

  it("its last unsent row deleted while its draft stays: the draft is unsent work", async () => {
    const d = await unsentRow("draft");
    await holdAs(d, "batch");
    await d.replica.write((tx) =>
      storageTransaction(tx).runInternal(
        { table: "document_updates", key: "r1" },
        "DELETE FROM document_updates WHERE page_id = 'r1' AND origin = 'local'",
        [],
      ),
    );
    expect(await d.unsent()).toEqual([]);
    expect(await d.pending()).toBe("batch");
  });

  // Neither rewrite deletes the page's last unsent row before its replacement is in (storage/base/documents.ts).
  it("its unsent editor rows merged into one (`mergeUndispatched`)", async () => {
    const d = await unsentRow("editor");
    await editorRow(d, "second");
    await d.remove("r1");
    expect(await d.pending()).toBe("batch");
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "r1", d.newId))).toBeGreaterThan(0);
    expect(await d.unsent()).toHaveLength(1);
    expect(await d.pending()).toBe("batch");
  });

  it("a row put ahead of its unsent editor rows (`prependDocumentEdit`)", async () => {
    const d = await unsentRow("editor");
    await holdAs(d, "batch");
    await d.replica.write((tx) =>
      prependDocumentEdit(tx, { pageId: "r1", operationId: d.newId(), update: author().append("repair"), session: d.session(), generation, typed: "" }),
    );
    expect((await d.unsent()).map(({ operation_id }) => operation_id).slice(1)).toEqual(d.before);
    expect(await d.pending()).toBe("batch");
  });

  it("a catalog page's hold is left to the catalog: its last row acknowledged by a late reply, the next catalog purges what is left", async () => {
    const d = await device([page("p")]);
    await d.type(author().append("typed"), "typed", "p");
    await d.drafts.journal.settled();
    const [{ operation_id }] = await d.replica.read<{ operation_id: string }>(
      "SELECT operation_id FROM document_updates WHERE page_id = 'p' AND origin = 'local'",
    );
    await d.publish([], { trash: ["p"] });
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "p", [operation_id!]));
    expect(await d.replica.read("SELECT root FROM document_trash WHERE page_id = 'p'")).toEqual([{ root: "p" }]);
    await d.publish([], { trash: [] });
    expect(await d.replica.read("SELECT 1 FROM document_trash WHERE page_id = 'p'")).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'p'")).toEqual([]);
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

    it("its database leaves the catalog: still held, as that catalog's trash cannot tell where it went; deleted for good here, access ends", async () => {
      const d = await unresolved();
      await d.publish([], options);
      await expectHeld(d, "unresolved");
      await d.publish([], options);
      await expectHeld(d, "unresolved");
      await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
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
      await d.replica.write((tx) => endRowBodies(tx, Date.now(), { database: DB, selection: selectionKey(selection) }, { kind: "batch", fetched: undefined }));
      await d.publish([database()]);
    }
    await expectHeld(d, "catalog");
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectEnded(d);
  });
});

describe("a held row's draft with a plain-text buffer", () => {
  /** Row `r1`'s draft with a buffer holding another person's line and the person's own typing, and its bytes kept for the export. */
  async function withBuffer() {
    const d = await unsentRow("draft");
    const typing = "kvwbufferedtyping";
    const buffer = `alpha ${SERVER}r1 omega\n${typing}`;
    const [{ create_id }] = await d.replica.read<{ create_id: string }>("SELECT create_id FROM document_drafts WHERE page_id = 'r1'");
    const doc = new Doc();
    editDraft(doc, [], buffer);
    const bytes = encodeStateAsUpdate(doc);
    doc.destroy();
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = 'r1'", [buffer]);
      yield* tx.run({ table: "sync_detached_updates", key: "r1" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('r1', ?, ?)", [
        create_id,
        bytes,
      ]);
      yield* recordDraftText(tx, "r1", create_id, typing);
    });
    /** The buffer's text and the text of its bytes. */
    const stored = async () => {
      const [row] = await d.replica.read<{ recovery_text: string; bytes: Uint8Array }>(
        `SELECT d.recovery_text, x.bytes FROM document_drafts d
         JOIN sync_detached_updates x ON x.page_id = d.page_id AND x.operation_id = d.create_id WHERE d.page_id = 'r1'`,
      );
      const copy = new Doc();
      applyUpdate(copy, row!.bytes);
      const text = draftText(draftParagraphs(copy)!);
      copy.destroy();
      return [row!.recovery_text, text];
    };
    const expectTypingOnly = async (pending: Pending, kept: string) => {
      expect(await d.pending()).toBe(pending);
      expect(await d.drafts.read("r1")).toEqual({ text: `${TYPED}\n${typing}`, issue: "forbidden" });
      expect((await d.sidebarRecovery()).filter((id) => id === "r1")).toEqual(["r1"]);
      expect(await stored()).toEqual([kept, kept]);
    };
    return { d, typing, buffer, expectTypingOnly };
  }

  it("shows only the recorded typing while a catalog soon decides, keeps the buffer whole, and shows it whole once released", async () => {
    const { d, buffer, expectTypingOnly } = await withBuffer();
    await d.remove("r1");
    await expectTypingOnly("batch", buffer);
    await d.publish([database()], { trash: ["r1"] });
    await expectTypingOnly(null, buffer);
    await d.publish([database()]);
    await expectTypingOnly("catalog", buffer);
    // Restored: listed again, the body downloaded again; the draft reads as before it was held.
    await d.upsert("r1");
    expect(await d.pending()).toBeUndefined();
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    expect((await d.drafts.read("r1"))?.text).toBe(buffer);
  });

  // An `unresolved` hold may never end (deleted for good, or access lost): nothing of other people's text is kept.
  for (const [label, hold] of [
    ["its database's catalog could not have shown it", (d: UnsentRow) => d.remove("r1").then(() => d.publish([database()], { more: true }))],
    ["its database left a catalog whose trash could not show it", (d: UnsentRow) => d.publish([], { more: true })],
  ] as const) {
    it(`held \`unresolved\` (${label}): the buffer keeps only the typing, offered once; released, its row is sent once`, async () => {
      const { d, typing, expectTypingOnly } = await withBuffer();
      await hold(d);
      await expectTypingOnly("unresolved", typing);
      expect(await scanReplica(d.replica, [`${SERVER}r1`])).toEqual([]);
      // Nor in the files: the write that cut the buffer owed a log scrub.
      expect(await scanFiles(d.replica, d.root, [`${SERVER}r1`])).toEqual([]);
      // A later catalog that keeps it `unresolved` changes nothing more.
      await d.publish([database()], { more: true });
      await expectTypingOnly("unresolved", typing);
      // Listed again: released, the buffer offers the typing, and the row is sent once.
      await d.upsert("r1");
      await d.publish([database()]);
      expect(await d.pending()).toBeUndefined();
      await d.download(d.server.snapshot("r1").update, "r1");
      expect((await d.drafts.read("r1"))?.text).toBe(typing);
      for (let i = 0; i < 2; i++) await d.flush();
      expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
    });
  }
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

// The download queue's reader cache (`ShownCache`) drops a page's layered read on every announced change to its rows
// (`document_updates`, `document_edits`) or its body (`download_pages`, keyed by the page or `unavailable:` and the
// page; queue.ts). A row body with editor rows can have such a read; every write that ends, holds or resets it must
// announce both, so that no read of its text outlives what the replica holds.
describe("the writes that end, hold or reset a row body announce its rows and body to the reader cache", () => {
  const events: [string, (d: UnsentRow) => Promise<unknown>][] = [
    ["a batch holds it", (d) => d.remove("r1")],
    [
      "a refusal holds it",
      async (d) => {
        d.projection.fault(() => {
          throw apiError(404, { error: "not_found" });
        });
        expect(await d.model.refresh(selection)).toBe("unavailable");
        d.projection.fault();
      },
    ],
    ["a catalog ends it", (d) => d.publish([])],
    ["a catalog holds it unresolved", (d) => d.publish([], { more: true })],
    ["a restore generation resets it", (d) => d.publish([database()], { generation: RESTORED })],
  ];
  for (const [label, run] of events) {
    it(label, async () => {
      const d = await unsentRow("editor");
      expect(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = 'r1'")).toHaveLength(1);
      const announced: string[] = [];
      const stop = d.replica.subscribe(({ changes }) => {
        for (const { table, key } of changes) announced.push(`${table}:${key ?? ""}`);
      });
      try {
        await run(d);
      } finally {
        stop();
      }
      expect(announced).toContain("document_updates:r1");
      expect(announced.some((change) => change === "download_pages:unavailable:r1" || change === "download_pages:r1")).toBe(true);
      expect(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = 'r1'")).toEqual([]);
    });
  }
});
