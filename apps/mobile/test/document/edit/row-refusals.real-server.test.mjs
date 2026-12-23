// What the real server answers when a database row's projection becomes unreadable, and what the iPad does with a row
// body that has unsent work (a draft) then: the row trashed, its database trashed, the page above the database
// trashed, the account removed from the space, the database deleted for good. Every refusal is the same 404 with
// `not_found`, and no catalog's trash tells the rest apart either: each holds the row, and only a fact ends the hold
// (the row readable again here; the account recovery scrub at the end).
import { afterEach, expect, it } from "vitest";
import { Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { inviteUser } from "../../../../server/test/helpers.ts";
import { endAccountDocumentAccess, readRecoveredText } from "../../../src/document/edit/access";
import { appendDocumentUpdate } from "../../../src/storage";
import { markReset, readCatalogState } from "../../../src/sync/catalog";
import { fixture, ok } from "../../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const TYPED = "typed on the iPad";

/** A Document update with one paragraph of `text`. */
function paragraph(text) {
  const doc = new Doc();
  const element = new XmlElement("paragraph");
  element.insert(0, [new XmlText(text)]);
  doc.getXmlFragment("default").insert(0, [element]);
  return encodeStateAsUpdate(doc);
}

it("refuses every unreadable row projection with 404 not_found; the iPad holds the row each time, through every catalog after it", async () => {
  const f = await fixture(cleanup);
  const admin = f.browser;
  const ada = await inviteUser(f.instance.app, admin, { name: "Ada Editor", email: "ada@example.test", password: "refusals-passphrase" });
  const adaId = await ada.id();
  const team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: adaId, role: "editor" }));
  const parent = ok(await admin.post("/api/pages", { workspaceId: team, parentId: null, title: "Projects" })).page.id;
  const db = ok(await admin.post("/api/databases", { workspaceId: team, parentId: parent, title: "Tasks" })).database.id;
  const r1 = ok(await admin.post(`/api/databases/${db}/rows`, { title: "First", values: {} })).row.id;
  ok(await admin.post(`/api/databases/${db}/rows`, { title: "Second", values: {} }));

  const ipad = await f.open(await f.connect(ada.cookie));
  const selection = { databaseId: db };
  const scoped = { databaseId: db, rowId: r1 };
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  for (const each of [selection, scoped]) {
    await ipad.model.follow(each);
    expect(await ipad.model.refresh(each)).toBe("current");
  }
  // A draft of row `r1`, as a row created on this iPad has: one unsent draft row.
  await ipad.replica.write(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    yield* tx.run(
      { table: "document_drafts", key: r1 },
      "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES (?, 'create-r1', ?, ?, ?)",
      [r1, catalog.session, catalog.watermark.incarnation, db],
    );
    yield* appendDocumentUpdate(tx, { pageId: r1, operationId: "0190a5b2-7c00-7000-8000-000000000001", bytes: paragraph(TYPED), origin: "local" });
    yield* tx.run({ table: "document_draft_edits", key: r1 }, "INSERT INTO document_draft_edits VALUES ('0190a5b2-7c00-7000-8000-000000000001', ?, ?)", [
      r1,
      TYPED,
    ]);
  });

  const hold = async () => (await ipad.replica.read("SELECT root, database_id FROM document_trash WHERE page_id = ?", [r1]))[0];
  const draft = async () => (await ipad.replica.read("SELECT retired FROM document_drafts WHERE page_id = ?", [r1]))[0]?.retired;
  const recovered = () => ipad.replica.readSnapshot((tx) => readRecoveredText(tx, r1));
  const unsent = async () =>
    (await ipad.replica.read("SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0", [r1])).length;
  /** The projection refusals since `from`, as the server sent them: which selection, status and error code. */
  const refusals = (from) =>
    f.answers
      .slice(from)
      .flatMap(({ path, query, status, error }) =>
        path.endsWith("/database/projection") ? [{ row: new URLSearchParams(query).get("rowId"), status, error }] : [],
      );
  /** Held, the hold naming the row and its database, with its typing unsent and not recovered. */
  const expectHeld = async () => {
    expect(await hold()).toEqual({ root: r1, database_id: db });
    expect(await draft()).toBe(0);
    expect(await unsent()).toBe(1);
    expect(await recovered()).toBeUndefined();
  };
  /**
   * A whole catalog, as after a grant check: a delta catalog may still list a restored row in the trash (seen for a
   * space editor), which only keeps a hold longer, and this test is about the refusals.
   */
  const catalog = async () => {
    await ipad.replica.write((tx) => markReset(tx, "access_changed"));
    expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  };
  /** Readable again: the catalog lists the database and its source projection lists the row. */
  const restore = async () => {
    await catalog();
    for (const each of [selection, scoped]) await ipad.model.follow(each);
    expect(await ipad.model.refresh(selection)).toBe("current");
    expect(await hold()).toBeUndefined();
    expect(await draft()).toBe(0);
    expect(await unsent()).toBe(1);
  };
  const notFound = { status: 404, error: "not_found" };

  // The row trashed: its database's projection still answers and no longer lists it (a batch holds the row); its own
  // row-scoped projection is refused. The next catalog's trash shows it, which changes nothing.
  let from = f.answers.length;
  ok(await admin.delete(`/api/pages/${r1}`));
  expect(await ipad.model.refresh(selection)).toBe("current");
  await expectHeld();
  expect(await ipad.model.refresh(scoped)).toBe("unavailable");
  expect(refusals(from)).toEqual([{ row: r1, ...notFound }]);
  await expectHeld();
  await catalog();
  await expectHeld();
  // Restored: the source projection lists it again, which releases it once the catalog lists its database.
  ok(await admin.post(`/api/pages/${r1}/restore`, {}));
  await restore();

  // The database trashed, then the page above it: the database's projection is refused, and the row stays held through
  // the catalog whose trash shows the trashed page.
  for (const trashed of [db, parent]) {
    from = f.answers.length;
    ok(await admin.delete(`/api/pages/${trashed}`));
    expect(await ipad.model.refresh(selection)).toBe("unavailable");
    expect(refusals(from)).toEqual([{ row: null, ...notFound }]);
    await expectHeld();
    await catalog();
    await expectHeld();
    ok(await admin.post(`/api/pages/${trashed}/restore`, {}));
    await restore();
  }

  // The account removed from the space: the same refusal. The catalog no longer lists the database, and without a
  // space frame its trash cannot show it: the row stays held until access comes back.
  from = f.answers.length;
  ok(await admin.delete(`/api/workspaces/${team}/members/${adaId}`));
  expect(await ipad.model.refresh(selection)).toBe("unavailable");
  expect(refusals(from)).toEqual([{ row: null, ...notFound }]);
  await expectHeld();
  await catalog();
  await expectHeld();
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: adaId, role: "editor" }));
  await restore();

  // The database deleted for good on the web: the same refusal holds the row, and the catalog after it, whose trash
  // does not show it, looks as it would for a database out of view. It stays held, its typing unsent, until a fact
  // ends it: here the account recovery scrub, which signing out runs, which offers the typing once.
  from = f.answers.length;
  ok(await admin.delete(`/api/pages/${db}`));
  ok(await admin.delete(`/api/pages/${db}/permanent`));
  expect(await ipad.model.refresh(selection)).toBe("unavailable");
  expect(refusals(from)).toEqual([{ row: null, ...notFound }]);
  await expectHeld();
  await catalog();
  await expectHeld();
  await ipad.replica.write((tx) => endAccountDocumentAccess(tx));
  expect(await hold()).toBeUndefined();
  expect(await draft()).toBe(1);
  expect(await unsent()).toBe(0);
  expect(await recovered()).toBe(TYPED);
}, 60_000);
