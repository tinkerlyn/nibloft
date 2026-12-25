import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { apiError } from "../../../src/connection/errors";
import { draftParagraphs, draftText, editDraft } from "../../../src/document/draftText";
import { endDraftAccess, recordDraftText, recoverEditorRows } from "../../../src/document/edit/access";
import { acknowledgeDocumentEdits, appendDocumentEdit, mergeUndispatched, prependDocumentEdit } from "../../../src/document/edit/journal";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { purgeConfirmedPermanentDelete } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { selection } from "../../database/fixture";
import { generation, page } from "../../downloads/fixtures";
import { author, device, RESTORED } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, rowsDevice, SERVER } from "./row-fixture";
import { expectAccessLocked, expectEnded, expectHeld, expectSentAfterRestore, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";
import { emptyRecord } from "../../../src/document/edit/record";
import { untold } from "./record-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/** Refused as the server refuses a row in the trash and one the account lost alike. */
async function refuse(d: UnsentRow) {
  d.projection.fault(() => {
    throw apiError(404, { error: "not_found" });
  });
  d.projection.next([]);
  expect(await d.model.refresh(selection)).toBe("unavailable");
  d.projection.fault();
}

/** The ways row `r1` comes to be held. Each leaves the same hold: only a fact ends it. */
const routes: (readonly [string, (d: UnsentRow) => Promise<unknown>])[] = [
  ["a batch that leaves it out", (d) => d.remove("r1")],
  ["the trash (a batch leaves it out, then a catalog's trash shows it)", (d) => d.remove("r1").then(() => d.publish([database()], { trash: ["r1"] }))],
  ["a catalog that drops its database", (d) => d.publish([])],
];

/** Row `r1` held by `route`. */
async function holdBy(d: UnsentRow, route: (d: UnsentRow) => Promise<unknown>) {
  await route(d);
  await expectHeld(d);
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

/**
 * The bodies of rows `r1` and `r2` downloaded again where they are missing: a catalog that drops their database ends
 * `r2`'s at once, as a row without unsent work.
 */
async function downloadAgain(d: UnsentRow) {
  for (const id of ["r1", "r2"])
    if (!(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = ?", [id])).length) await d.download(d.server.snapshot(id).update, id);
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
    await holdBy(d, routes[1]![1]);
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

  describe.each(routes)("held by %s", (_, route) => {
    it("then restored: both rows readable, the database's projection kept, nothing sent or offered", async () => {
      const d = await unsentRow("draft");
      await holdBy(d, route);
      await d.drafts.discard("r1");
      expect(await d.hold()).toEqual([]);
      expect(await d.sidebarRecovery()).not.toContain("r1");
      await d.upsert("r1");
      await d.publish([database()]);
      await downloadAgain(d);
      await d.publish([database()]);
      await expectBothReadable(d);
      await d.flush();
      expect(d.sent()).toEqual([]);
      expect(await d.recovered("r1")).toBeUndefined();
    });

    it("then deleted for good: nothing of the row is left or offered, and the other row stays readable", async () => {
      const d = await unsentRow("draft");
      await holdBy(d, route);
      await d.drafts.discard("r1");
      await d.publish([database()]);
      await d.remove("r1");
      await d.publish([database()]);
      await expectNothingLeft(d);
      expect(await d.readable("r2")).toBe(true);
      expect(await d.projected()).toBe(true);
    });

    it("then its database goes: nothing of the row is left or offered", async () => {
      const d = await unsentRow("draft");
      await holdBy(d, route);
      await d.drafts.discard("r1");
      await d.publish([]);
      await expectNothingLeft(d);
    });
  });
});

describe("a held database row whose unsent work goes otherwise: released in that write", () => {
  it.each(["acknowledged", "recovered as text"] as const)("its last unsent editor row %s", async (how) => {
    const d = await unsentRow("editor");
    await holdBy(d, routes[0]![1]);
    await d.replica.write((tx) => (how === "acknowledged" ? acknowledgeDocumentUpdate(tx, "r1", d.before[0]!) : recoverEditorRows(tx, "r1")));
    expect(await d.hold()).toEqual([]);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.publish([database()]);
    await expectBothReadable(d);
  });

  it("its draft retired as text (a row it depends on is missing)", async () => {
    const d = await unsentRow("draft");
    await holdBy(d, routes[2]![1]);
    await d.replica.write((tx) => endDraftAccess(tx, "r1", "dependencies"));
    expect(await d.hold()).toEqual([]);
    expect(await d.recovered("r1")).toBe(TYPED);
    await d.upsert("r1");
    await downloadAgain(d);
    await d.publish([database()]);
    await expectBothReadable(d);
  });

  it("an unsent row that is not the last keeps the hold", async () => {
    const d = await unsentRow("draft");
    await holdBy(d, routes[0]![1]);
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    // The draft itself is still unsent work.
    expect(await d.held()).toBe(true);
  });

  // The hold keeps a draft's acknowledged rows; released before its body is downloaded again, the draft waits for the
  // body (the server holds text its read lacks), then reads as the whole text with the person's typing, never empty.
  it("a draft's acknowledged row stays held with it: released before its body comes back, the draft waits for it, then reads as the whole text with the person's", async () => {
    const d = await unsentRow("draft");
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await d.replica.read("SELECT acknowledged FROM document_updates WHERE page_id = 'r1' AND origin = 'local'")).toEqual([{ acknowledged: 1 }]);
    await d.upsert("r1");
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    expect(await d.drafts.read("r1")).toEqual({ text: "", awaitingBody: true });
    await downloadAgain(d);
    expect(await d.drafts.read("r1")).toMatchObject({ text: expect.stringContaining(TYPED), issue: undefined, base: expect.anything() });
  });

  it("a row draft never sent, whose body was never downloaded, stays editable on what the iPad holds", async () => {
    const d = await unsentRow("draft");
    // The state of a draft typed before the row's body was ever downloaded: no body, and no mark of one removed.
    await d.replica.write((tx) => tx.run({ table: "download_pages", key: "r1" }, "DELETE FROM download_pages WHERE page_id = 'r1'"));
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET body_removed = 0 WHERE page_id = 'r1'"));
    const reader = await d.drafts.read("r1");
    expect(reader).toMatchObject({ text: expect.stringContaining(TYPED), issue: undefined, base: expect.anything() });
    await d.drafts.save("r1", `${reader!.text}\nmore`, reader!.base);
    expect((await d.drafts.read("r1"))?.text).toBe(`${reader!.text}\nmore`);
  });
});

describe("the release triggers keep a hold that still has something to keep", () => {
  /** An unsent editor row of `r1`, typed into its body by the client that typed its first, with its journal row. */
  async function editorRow(d: UnsentRow, text: string) {
    const operationId = d.newId();
    await d.replica.write((tx) =>
      appendDocumentEdit(tx, { pageId: "r1", operationId, update: d.ipad.append(text), session: d.session(), generation, typed: text, record: untold(text) }),
    );
    return operationId;
  }

  it("its draft retiring while an unsent editor row remains; then each row acknowledged, the last one releasing it", async () => {
    const d = await unsentRow("draft");
    const editor = await editorRow(d, "editortext");
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET retired = 1 WHERE page_id = 'r1'"));
    expect(await d.held()).toBe(true);
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "r1", [d.before[0]!]));
    expect(await d.held()).toBe(true);
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "r1", [editor]));
    expect(await d.hold()).toEqual([]);
  });

  it("its last unsent row deleted while its draft stays: the draft is unsent work", async () => {
    const d = await unsentRow("draft");
    await holdBy(d, routes[0]![1]);
    await d.replica.write((tx) =>
      storageTransaction(tx).runInternal(
        { table: "document_updates", key: "r1" },
        "DELETE FROM document_updates WHERE page_id = 'r1' AND origin = 'local'",
        [],
      ),
    );
    expect(await d.unsent()).toEqual([]);
    expect(await d.held()).toBe(true);
  });

  // Neither rewrite deletes the page's last unsent row before its replacement is in (storage/base/documents.ts).
  it("its unsent editor rows merged into one (`mergeUndispatched`)", async () => {
    const d = await unsentRow("editor");
    await editorRow(d, "second");
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "r1", d.newId))).toBeGreaterThan(0);
    expect(await d.unsent()).toHaveLength(1);
    expect(await d.held()).toBe(true);
  });

  it("a row put ahead of its unsent editor rows (`prependDocumentEdit`)", async () => {
    const d = await unsentRow("editor");
    await holdBy(d, routes[0]![1]);
    await d.replica.write((tx) =>
      prependDocumentEdit(tx, {
        pageId: "r1",
        operationId: d.newId(),
        update: author().append("repair"),
        session: d.session(),
        generation,
        typed: "",
        record: emptyRecord("server"),
      }),
    );
    expect((await d.unsent()).map(({ operation_id }) => operation_id).slice(1)).toEqual(d.before);
    expect(await d.held()).toBe(true);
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

/** Database `DB` as a catalog lists it to an account with edit access only: the trash shows none of its rows. */
const editable = (): PageFrame => ({ ...database(), role: "editor" });
/** Database `DB` in a space the account is no member of (shared with it): the trash covers the account's spaces only. */
const shared = (): PageFrame => ({ ...database(), workspaceId: "elsewhere" });

const unseen = [
  ["without full access to the database", editable, {}],
  ["in a space the account is no member of", shared, {}],
  ["past the trash list's first 50", database, { more: true }],
  ["where the trash, complete and with full access, would show it", database, {}],
] as const;

describe.each(["draft", "editor"] as const)("a database row with an unsent %s row, trashed on the web", (kind) => {
  describe.each(unseen)("%s", (_, frame, options) => {
    const inaccessible = frame === shared;
    const check = inaccessible ? expectAccessLocked : expectHeld;
    /** Trashed on the web: the batch leaves the row out, and the catalogs show nothing of it. */
    async function trashed() {
      const d = await unsentRow(kind, false, frame());
      await d.publish([frame()], options);
      await d.remove("r1");
      await check(d);
      // The person opens the database day after day: never listed, never ended.
      for (let day = 0; day < 3; day++) {
        d.projection.next([]);
        expect(await d.model.refresh(selection)).toBe("current");
        await d.publish([frame()], options);
      }
      await check(d);
      return d;
    }

    it("stays held through every batch and catalog; restored, it sends its row once, under its ID and with its bytes", async () => {
      const d = await trashed();
      await expectSentAfterRestore(d, frame());
    });

    it(inaccessible ? "keeps the inaccessible edits locked after permanent deletion" : "recovers typing when a known personal row is deleted for good", async () => {
      const d = await trashed();
      await d.publish([], options);
      await check(d);
      await d.publish([], options);
      await check(d);
      await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
      if (inaccessible) await expectAccessLocked(d);
      else await expectEnded(d);
      await d.publish([], options);
      expect(await d.recovered("r1")).toBe(inaccessible ? undefined : TYPED);
    });
  });
});

describe("a held row's draft with a plain-text buffer", () => {
  const typing = "kvwbufferedtyping";
  /**
   * Row `r1`'s draft with a buffer holding another person's line and, unless `typed` says otherwise, the person's own
   * typing, recorded as typed (`typed`: what the draft records; null, no record, as an earlier build wrote it), and
   * its bytes kept for the export.
   */
  async function withBuffer(typed: string | null = typing) {
    const d = await unsentRow("draft");
    const buffer = typed ? `alpha ${SERVER}r1 omega\n${typed}` : `alpha ${SERVER}r1 omega`;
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
      if (typed !== null) yield* recordDraftText(tx, "r1", create_id, typed);
    });
    return { d, buffer, stored: () => stored(d) };
  }

  /** The buffer's text and the text of its bytes, if it has any. */
  async function stored(d: UnsentRow) {
    const [row] = await d.replica.read<{ recovery_text: string | null; bytes: Uint8Array | null }>(
      `SELECT d.recovery_text, x.bytes FROM document_drafts d
       LEFT JOIN sync_detached_updates x ON x.page_id = d.page_id AND x.operation_id = d.create_id WHERE d.page_id = 'r1'`,
    );
    if (!row!.bytes) return [row!.recovery_text, null];
    const copy = new Doc();
    applyUpdate(copy, row!.bytes);
    const paragraphs = draftParagraphs(copy);
    copy.destroy();
    return [row!.recovery_text, paragraphs ? draftText(paragraphs) : null];
  }

  /** Released: listed again, its body downloaded again, and its row sent once. */
  async function release(d: UnsentRow) {
    await d.upsert("r1");
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 3; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
  }

  // A hold changes nothing stored: the buffer and its bytes stay as they were, other people's lines included, until a
  // fact ends the row's access, the person discards it or signs out. While the row cannot be read, nothing shows them.
  for (const [label, hold] of [...routes, ["a refusal of its database's projection", refuse] as const]) {
    it(`held by ${label}: the buffer stays as it was, the reader shows only the typing; released, the whole buffer again, its row sent once`, async () => {
      const { d, buffer, stored } = await withBuffer();
      await hold(d);
      expect(await d.held()).toBe(true);
      expect(await stored()).toEqual([buffer, buffer]);
      expect(await d.drafts.read("r1")).toEqual({ text: `${TYPED}\n${typing}`, issue: "forbidden", missing: true });
      expect((await d.sidebarRecovery()).filter((id) => id === "r1")).toEqual(["r1"]);
      // Later catalogs and batches change nothing.
      await d.publish([database()], { more: true });
      d.projection.next([]);
      await d.model.refresh(selection);
      expect(await stored()).toEqual([buffer, buffer]);
      await release(d);
      expect(await stored()).toEqual([buffer, buffer]);
      expect(await d.drafts.read("r1")).toMatchObject({ text: buffer, issue: "rich" });
    });
  }

  // The third release path: a catalog that lists the row itself (restored on the web and opened there, so it is one of
  // the recents) releases the hold in `settleTrash` as it does a catalog page's, not through `settleHeldRow`.
  it("held, then a catalog lists the row itself (restored on the web and opened there): released, the buffer and its bytes as they were, its row sent once", async () => {
    const { d, buffer, stored } = await withBuffer();
    const bytes = () =>
      d.replica.read<{ bytes: Uint8Array }>(
        "SELECT x.bytes FROM sync_detached_updates x JOIN document_drafts d ON d.page_id = x.page_id AND d.create_id = x.operation_id WHERE d.page_id = 'r1'",
      );
    const before = await bytes();
    expect(before).toHaveLength(1);
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await d.drafts.read("r1")).toEqual({ text: `${TYPED}\n${typing}`, issue: "forbidden", missing: true });
    const listed = [database(), { ...page("r1"), kind: "row", parentId: DB } as PageFrame];
    await d.publish(listed);
    expect(await d.held()).toBe(false);
    expect(await stored()).toEqual([buffer, buffer]);
    expect(await bytes()).toEqual(before);
    expect(await d.drafts.read("r1")).toMatchObject({ text: buffer, issue: "rich" });
    await d.upsert("r1");
    await d.publish(listed);
    await d.download(d.server.snapshot("r1").update, "r1");
    for (let i = 0; i < 3; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
    expect(await bytes()).toEqual(before);
  });

  it("held by a catalog that drops its database, then listed by a batch: the catalog that lists the database again releases it, the whole buffer shown again", async () => {
    const { d, buffer, stored } = await withBuffer();
    await d.publish([]);
    await d.upsert("r1");
    expect(await d.held()).toBe(true);
    expect(await d.drafts.read("r1")).toEqual({ text: `${TYPED}\n${typing}`, issue: "forbidden", missing: true });
    await d.publish([database()]);
    expect(await d.held()).toBe(false);
    expect(await stored()).toEqual([buffer, buffer]);
    expect(await d.drafts.read("r1")).toMatchObject({ text: buffer, issue: "rich" });
  });

  // At a fact the buffer goes as a catalog page's does when its access ends (`endDraftAccess`): its recorded typing is
  // kept with the rows' typing; a buffer an earlier build wrote gives nothing (README, "Rows written before migration
  // 604"). Nothing of other people's text is left, in the tables or the files.
  for (const [label, typed, kept] of [
    ["its typing recorded", typing, `${TYPED}\n${typing}`],
    ["the person only deleted text in it (its typing recorded as nothing)", "", TYPED],
    ["written by an earlier build (no typing recorded)", null, TYPED],
  ] as const) {
    it(`held, then this iPad deletes its database for good, a buffer ${label}: the typing kept, the buffer gone`, async () => {
      const { d, stored } = await withBuffer(typed);
      await d.remove("r1");
      await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()));
      expect(await d.held()).toBe(false);
      expect(await d.draft()).toBe(1);
      expect(await d.recovered("r1")).toBe(kept);
      expect(await stored()).toEqual([null, null]);
      expect(await scanReplica(d.replica, [`${SERVER}r1`])).toEqual([]);
      expect(await scanFiles(d.replica, d.root, [`${SERVER}r1`])).toEqual([]);
    });
  }

  for (const [label, typed] of [
    ["the person only deleted text in the buffer (its typing recorded as nothing)", ""],
    ["a buffer an earlier build wrote (no typing recorded)", null],
  ] as const) {
    it(`${label}: held, the reader shows the row's typing; released, the whole buffer with Copy and Discard, which removes it`, async () => {
      const { d, buffer, stored } = await withBuffer(typed);
      await d.remove("r1");
      expect(await stored()).toEqual([buffer, buffer]);
      expect(await d.drafts.read("r1")).toEqual({ text: TYPED, issue: "forbidden", missing: true });
      await release(d);
      // Never an empty offer: the reader shows the buffer, so Copy and Discard are there (LocalDocument.tsx).
      expect(await d.drafts.read("r1")).toMatchObject({ text: buffer, issue: "rich" });
      expect(await d.sidebarRecovery()).toContain("r1");
      await d.drafts.discard("r1");
      expect(await d.sidebarRecovery()).not.toContain("r1");
      expect(await d.replica.read("SELECT 1 FROM document_drafts WHERE page_id = 'r1' AND recovery_text IS NOT NULL")).toEqual([]);
      expect(await d.replica.read("SELECT 1 FROM sync_detached_updates WHERE page_id = 'r1'")).toEqual([]);
    });
  }

  it("a buffer with no typing recorded and a draft with no row of its own: held, it is kept; released, the whole buffer again", async () => {
    const { d, buffer, stored } = await withBuffer("");
    await d.replica.write((tx) =>
      storageTransaction(tx).runInternal(
        { table: "document_updates", key: "r1" },
        "DELETE FROM document_updates WHERE page_id = 'r1' AND origin = 'local'",
        [],
      ),
    );
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await stored()).toEqual([buffer, buffer]);
    expect(JSON.stringify((await d.drafts.read("r1")) ?? null)).not.toContain(SERVER);
    await d.upsert("r1");
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    expect(await d.held()).toBe(false);
    expect(await d.drafts.read("r1")).toMatchObject({ text: buffer, issue: "rich" });
  });

  it("a buffer written through the editor, with a correction and an autocorrect, then a short trash and a restore: the buffer as it was", async () => {
    const d = await unsentRow("draft");
    const read = await d.drafts.read("r1");
    const seen = read!.text;
    // Someone on the web adds a heading: the draft is no longer plain paragraphs, so its saves write a buffer.
    const doc = new Doc();
    const heading = new XmlElement("heading");
    heading.setAttribute("level", "2");
    heading.insert(0, [new XmlText("zzheadingword")]);
    doc.getXmlFragment("default").insert(0, [heading]);
    const web = encodeStateAsUpdate(doc);
    doc.destroy();
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "r1", operationId: "web-heading", bytes: web, origin: "remote" }));
    // "teh", "eh" deleted, "he" typed, then " recieve", autocorrected.
    for (const value of [`${seen}\nteh`, `${seen}\nt`, `${seen}\nthe`, `${seen}\nthe recieve`, `${seen}\nthe receive`])
      await d.drafts.save("r1", value, read!.base);
    const before = await stored(d);
    expect(before[0]).toContain("the receive");
    await d.remove("r1");
    expect(await stored(d)).toEqual(before);
    await release(d);
    expect(await stored(d)).toEqual(before);
    expect((await d.drafts.read("r1"))?.text).toBe(before[0]);
  });

  it("a buffer an earlier build wrote, with bytes of no text, holding the person's own line: kept through a short trash and a restore", async () => {
    const d = await unsentRow("draft");
    const [{ create_id }] = await d.replica.read<{ create_id: string }>("SELECT create_id FROM document_drafts WHERE page_id = 'r1'");
    const own = "my own line written on an earlier build";
    const text = `alpha ${SERVER}r1 omega\n${TYPED}\n${own}`;
    const doc = new Doc();
    doc.getXmlFragment("default");
    const bytes = encodeStateAsUpdate(doc);
    doc.destroy();
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = 'r1'", [text]);
      yield* tx.run({ table: "sync_detached_updates", key: "r1" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('r1', ?, ?)", [
        create_id,
        bytes,
      ]);
    });
    await d.remove("r1");
    expect((await stored(d))[0]).toBe(text);
    await release(d);
    expect((await stored(d))[0]).toBe(text);
    expect((await d.drafts.read("r1"))?.text).toBe(text);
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

// The download queue's reader cache (`ShownCache`) drops a page's layered read on every announced change to its rows
// (`document_updates`, `document_edits`) or its body (`download_pages`, keyed by the page or `unavailable:` and the
// page; queue.ts). A row body with editor rows can have such a read; every write that ends, holds or resets it must
// announce both, so that no read of its text outlives what the replica holds.
describe("the writes that end, hold or reset a row body announce its rows and body to the reader cache", () => {
  const events: [string, (d: UnsentRow) => Promise<unknown>][] = [
    ["a batch holds it", (d) => d.remove("r1")],
    ["a refusal holds it", refuse],
    ["a catalog holds it", (d) => d.publish([])],
    ["this iPad deletes its database for good, which ends it", (d) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, DB, Date.now()))],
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
