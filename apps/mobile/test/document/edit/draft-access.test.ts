import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { AccountRecovery, type RecoveryIntent } from "../../../src/account/recovery/flow";
import { DocumentDrafts } from "../../../src/document/drafts";
import { readRecoveredText, RECOVERED_TEXT, reconcileDocumentRows, recordDraftText, recoverEditorRows } from "../../../src/document/edit/access";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { removePages } from "../../../src/downloads/purge";
import { appendDocumentUpdate, purgeReplicaDerivedData } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { generation, identity, page } from "../../downloads/fixtures";
import { author, device, exportedText, RESTORED, type Device } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// A process killed inside a write: the catalog's, after the end of access and before the page's purge, or the account
// recovery scrub's, after the end of access and before the purge of the server's data, or after the end of access in
// the scrub an earlier release left unfinished. And a catalog write without its settling of drafts, to see what the
// purge itself leaves.
const fault = vi.hoisted(() => ({ pageData: false, derived: false, documentScrub: false, settle: true }));
vi.mock("../../../src/document/edit/access", async (original) => {
  const actual = await original<typeof import("../../../src/document/edit/access")>();
  return {
    ...actual,
    *endAccountDocumentAccess(...args: Parameters<typeof actual.endAccountDocumentAccess>) {
      yield* actual.endAccountDocumentAccess(...args);
      if (fault.documentScrub) {
        fault.documentScrub = false;
        throw new Error("killed after endAccountDocumentAccess, before the write committed");
      }
    },
    *settleDrafts(...args: Parameters<typeof actual.settleDrafts>) {
      if (fault.settle) yield* actual.settleDrafts(...args);
    },
  };
});
vi.mock("../../../src/storage", async (original) => {
  const actual = await original<typeof import("../../../src/storage")>();
  return {
    ...actual,
    *purgePageData(...args: Parameters<typeof actual.purgePageData>) {
      if (fault.pageData) {
        fault.pageData = false;
        throw new Error("killed after the end of access, before the page's purge");
      }
      return yield* actual.purgePageData(...args);
    },
    *purgeReplicaDerivedData(tx: Parameters<typeof actual.purgeReplicaDerivedData>[0]) {
      if (fault.derived) {
        fault.derived = false;
        throw new Error("killed after endAccountDocumentAccess, before the purge");
      }
      return yield* actual.purgeReplicaDerivedData(tx);
    },
  };
});

/** A line only the other person, on the web, wrote. */
const BOB = "Bob kqbobfirst kqbobsecond";
/** Words of it, and fragments a character-level rewrite could leave. */
const BOBS_WORDS = ["kqbob", "bobfirst", "bobsecond"];
/** Pressing Enter after "Bob kqbobfirst " moves the end of Bob's line into a new paragraph, then the person types on. */
const ENTER_IN_BOBS_LINE = "Typed in Note\nBob kqbobfirst \nkqbobsecond and mine";

/** A page created on this iPad with its first line sent; the pane stays open, so the draft is not retired. */
async function draftPage(text = "Typed in Note") {
  const d = await device([]);
  const edits = new SidebarEdits(
    SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
  );
  const id = randomUUID();
  await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
  d.drafts.retain(id);
  await d.drafts.save(id, text);
  await d.publish([page(id)]);
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
  await d.flush();
  expect(d.server.text(id)).toBe(`<paragraph>${text}</paragraph>`);
  return { d, id };
}

/** As `draftPage("First line")`, then the person types a second line, which is not sent yet. */
async function unsentSecondLine() {
  const { d, id } = await draftPage("First line");
  await d.drafts.save(id, "First line\nSecond line", (await d.drafts.read(id))!.base);
  return { d, id };
}

/** The download queue stores the server's current body of the page. */
async function download(d: Device, id: string) {
  await d.replica.write((tx) =>
    tx.run(
      { table: "download_pages", key: id },
      `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, ?, ?)
       ON CONFLICT(page_id) DO UPDATE SET body = excluded.body, version = excluded.version`,
      [id, d.generation(), randomUUID(), d.server.snapshot(id).update],
    ),
  );
}

/** A browser edit of the page's server body, which the iPad then downloads. */
async function onTheWeb(d: Device, id: string, edit: (fragment: ReturnType<Doc["getXmlFragment"]>) => void) {
  const web = new Doc();
  applyUpdate(web, d.server.snapshot(id).update);
  let update: Uint8Array | undefined;
  web.on("update", (value: Uint8Array) => (update = value));
  edit(web.getXmlFragment("default"));
  web.destroy();
  d.server.web(id, update!);
  await download(d, id);
}

/** As `draftPage`; then Bob adds a line on the web, and the iPad downloads the body that holds it. */
async function draftWithBobsLine() {
  const { d, id } = await draftPage();
  await onTheWeb(d, id, (fragment) => {
    const line = new XmlElement("paragraph");
    line.insert(0, [new XmlText(BOB)]);
    fragment.push([line]);
  });
  const read = await d.drafts.read(id);
  expect(read?.text).toBe(`Typed in Note\n${BOB}`);
  return { d, id, base: read!.base! };
}

/** Someone centres the first paragraph on the web, so the body the iPad downloads is no longer plain text. */
const centreFirstLine = (d: Device, id: string) => onTheWeb(d, id, (fragment) => (fragment.get(0) as XmlElement).setAttribute("textAlign", "center"));

const pending = (d: Device, id: string) =>
  d.replica.read<{ operation_id: string; bytes: Uint8Array }>(
    "SELECT operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
    [id],
  );
const recordedText = (d: Device, id: string) =>
  d.replica.read<{ operation_id: string; typed: string }>("SELECT operation_id, typed FROM document_draft_edits WHERE page_id = ?", [id]);
const draftState = async (d: Device, id: string) =>
  (await d.replica.read<{ session: string; retired: number }>("SELECT session, retired FROM document_drafts WHERE page_id = ?", [id]))[0];
const sentFor = (d: Device, id: string) => d.requests.filter((request) => request.pageId === id).flatMap(({ ids }) => ids);
const acceptedFor = (d: Device, id: string) => d.server.accepted.filter(({ pageId }) => pageId === id);
const holds = (bytes: Uint8Array | string, words: readonly string[]) =>
  words.some((word) => (typeof bytes === "string" ? Buffer.from(bytes, "base64url") : Buffer.from(bytes)).includes(Buffer.from(word)));

type Exported = { pageId: string; operationId: string; updateBase64url: string };
const exportedUpdates = (content: string) => (JSON.parse(content.slice(content.indexOf("{"))) as { documentUpdates: Exported[] }).documentUpdates;

/** The account recovery export offered before an account deletion, which leaves the replica as it is. */
async function exportBeforeDeletion(d: Device) {
  let content = "";
  const recovery = new AccountRecovery(d.manager, identity, { load: async () => null, save: async () => undefined, remove: async () => undefined });
  await recovery.exportBeforeDeletion(async (value) => {
    content = value;
    return false;
  }, String);
  return exportedUpdates(content);
}

describe("a page created on this iPad, when access to it ends", () => {
  it("keeps what the person typed after pressing Enter in someone else's line, and none of that person's text", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    // The row carries the end of Bob's line as new items.
    const [row] = await pending(d, id);
    expect(holds(row!.bytes, ["kqbobsecond"])).toBe(true);
    expect(await recordedText(d, id)).toEqual([{ operation_id: row!.operation_id, typed: "\n and mine" }]);
    // While access lasts, the export before an account deletion offers the typed text, not the row.
    const before = await exportBeforeDeletion(d);
    expect(before.map(({ pageId, operationId }) => [pageId, operationId])).toEqual([[id, "unsent-text"]]);
    expect(exportedText(before[0]!)).toBe(" and mine");
    expect(holds(before[0]!.updateBase64url, BOBS_WORDS)).toBe(false);

    await d.publish([]);
    expect(await d.recovered(id)).toBe(" and mine");
    expect(await d.drafts.read(id)).toEqual({ text: " and mine", issue: "gone", recovered: true });
    expect(await d.sidebarRecovery()).toEqual([id]);
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
    expect(await scanReplica(d.replica, [row!.bytes])).toEqual([]);
    // Nor in the files: the write-ahead log was truncated after the catalog's write (the log scrub it owed).
    expect(await scanFiles(d.replica, d.root, [...BOBS_WORDS, row!.bytes])).toEqual([]);
    expect(await recordedText(d, id)).toEqual([]);
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    const after = await exportBeforeDeletion(d);
    expect(after.map(({ operationId }) => operationId)).toEqual([RECOVERED_TEXT]);
    expect(exportedText(after[0]!)).toBe(" and mine");
    expect(holds(after[0]!.updateBase64url, BOBS_WORDS)).toBe(false);
  });

  it("keeps no fragment of someone else's line that the person's own line was rewritten into", async () => {
    const { d, id, base } = await draftWithBobsLine();
    // The person deletes their line and adds "!" to Bob's: the plain-text editor rewrites their paragraph into Bob's
    // text character by character, reusing letters of their own, and deletes his. The save removed text and added
    // text, and nothing tells the "!" from a character moved out of what it removed, so it records nothing.
    await d.drafts.save(id, `${BOB}!`, base);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual([""]);
    await d.publish([]);
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("does it in the catalog's write: a kill inside it leaves the draft as it was, and the next catalog ends it once", async () => {
    const { d, id } = await unsentSecondLine();
    const rows = await pending(d, id);
    const commits: string[][] = [];
    d.replica.subscribe(({ changes }) => commits.push([...new Set(changes.map(({ table }) => table))]));
    fault.pageData = true;
    await expect(d.publish([])).rejects.toThrow("before the page's purge");
    expect(await pending(d, id)).toEqual(rows);
    expect(await recordedText(d, id)).toHaveLength(1);
    expect(await draftState(d, id)).toMatchObject({ retired: 0 });
    expect(await d.recovered(id)).toBeUndefined();
    expect(commits).toEqual([]);
    await d.publish([]);
    expect(await d.recovered(id)).toBe("Second line");
    expect(commits).toHaveLength(1);
    expect(commits[0]).toEqual(
      expect.arrayContaining(["sync_catalog", "document_updates", "document_drafts", "document_draft_edits", "sync_detached_updates"]),
    );
    // A later catalog finds nothing more to end.
    await d.publish([]);
    expect(await d.recovered(id)).toBe("Second line");
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([{ operation_id: RECOVERED_TEXT }]);
  });

  it("offers the typed text once in the account recovery scrub: killed inside its write, killed after it committed, and run twice", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    const store = { intent: null as RecoveryIntent | null, failSaveAfterScrub: false };
    const journal = {
      load: async () => store.intent,
      save: async (value: RecoveryIntent) => {
        if (store.failSaveAfterScrub && value.scrubbed) {
          store.failSaveAfterScrub = false;
          throw new Error("killed after the scrub committed, before the journal save");
        }
        store.intent = value;
      },
      remove: async () => void (store.intent = null),
    };
    const exported = async (recovery: AccountRecovery) => {
      let content = "";
      await recovery.export(async (value) => {
        content = value;
        return false;
      }, String);
      return exportedUpdates(content).map((entry) => ({
        pageId: entry.pageId,
        operationId: entry.operationId,
        text: exportedText(entry),
        bob: holds(entry.updateBase64url, BOBS_WORDS),
      }));
    };
    const recovery = new AccountRecovery(d.manager, identity, journal);
    await recovery.begin("session_revoked", d.replica);
    fault.derived = true;
    await expect(recovery.finish()).rejects.toThrow("before the purge");
    expect(await pending(d, id)).toHaveLength(1);
    expect(await recordedText(d, id)).toHaveLength(1);
    expect(await d.recovered(id)).toBeUndefined();
    store.failSaveAfterScrub = true;
    await expect(recovery.finish()).rejects.toThrow("before the journal save");
    expect(store.intent?.scrubbed).toBeFalsy();
    await d.replica.close();
    const relaunched = new AccountRecovery(d.manager, identity, journal);
    await relaunched.finish();
    await relaunched.finish();
    const reopened = await d.manager.open(identity);
    expect(await reopened.readSnapshot((tx) => readRecoveredText(tx, id))).toBe(" and mine");
    expect(await reopened.read("SELECT operation_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual([]);
    expect(await reopened.read("SELECT retired FROM document_drafts")).toEqual([{ retired: 1 }]);
    expect(await scanReplica(reopened, BOBS_WORDS)).toEqual([]);
    const offered = [{ pageId: id, operationId: RECOVERED_TEXT, text: " and mine", bob: false }];
    expect(await exported(relaunched)).toEqual(offered);
    expect(await exported(relaunched)).toEqual(offered);
    await reopened.close();
  });

  it("from rows an earlier build wrote without their typed text, keeps only the text of rows that changed nobody else's", async () => {
    const { d, id, base } = await draftWithBobsLine();
    const split = await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    await d.drafts.save(id, `${ENTER_IN_BOBS_LINE}\nA line of my own`, split);
    // As build 11 and earlier wrote them.
    await d.replica.write((tx) => tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits"));
    await d.publish([]);
    // The first row deleted the end of Bob's line to move it, so it gives nothing, not even " and mine". The second
    // only added a paragraph, which starts a new line as it would in a recorded save.
    expect(await d.recovered(id)).toBe("A line of my own");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("turns rows an earlier build set aside with their bytes into text at the next catalog, and leaves a draft listed again as it was", async () => {
    const { d, id, base } = await draftWithBobsLine();
    const split = await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    await d.drafts.save(id, `${ENTER_IN_BOBS_LINE}\nA line of my own`, split);
    // An earlier build ended access by copying the rows into sync_detached_updates and purging the page; the page was
    // granted again before this build's first catalog.
    await d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "sync_detached_updates" },
        `INSERT INTO sync_detached_updates(page_id, operation_id, bytes)
         SELECT page_id, operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0`,
        [id],
      );
      yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id }, "DELETE FROM document_updates WHERE page_id = ?", [id]);
      yield* tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits");
      yield* tx.run({ table: "download_pages" }, "DELETE FROM download_pages");
    });
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual(["sync_detached_updates.bytes"]);
    await d.publish([page(id)]);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([{ operation_id: RECOVERED_TEXT }]);
    expect(await d.recovered(id)).toBe("A line of my own");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
    // The draft was reachable again under that build, so it stays a draft. Once the server's body is downloaded and
    // nothing is unsent, it retires as any draft does, and the reader offers the text that was set aside.
    expect(await draftState(d, id)).toMatchObject({ retired: 0 });
    await download(d, id);
    // A reader with no pane open on the page, as after the person leaves it.
    const reader = new DocumentDrafts(d.replica, () => true, d.newId);
    expect(await reader.read(id)).toBeUndefined();
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await reader.read(id)).toEqual({ text: "A line of my own", issue: "ended", recovered: true });
  });

  it("keeps what was typed into the plain-text buffer a formatted body interrupted", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await centreFirstLine(d, id);
    // The buffer holds the whole text as the person saw it, Bob's line included.
    await d.drafts.save(id, `Typed in Note\n${BOB} and mine`, base);
    expect(await d.drafts.read(id)).toMatchObject({ text: `Typed in Note\n${BOB} and mine`, issue: "rich" });
    await d.publish([]);
    expect(await d.recovered(id)).toBe(" and mine");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("keeps nothing of a plain-text buffer an earlier build wrote, which holds the page's text as it was seen", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await centreFirstLine(d, id);
    await d.drafts.save(id, `Typed in Note\n${BOB} and mine`, base);
    await d.replica.write((tx) => tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits"));
    await d.publish([]);
    expect(await d.recovered(id)).toBeUndefined();
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("keeps what each save typed into the plain-text buffer, from the text the save before it left", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await centreFirstLine(d, id);
    await d.drafts.save(id, `Typed in Note\n${BOB} and mine`, base);
    // Then the person deletes a word of Bob's: compared with the base, that save would both remove and add text.
    await d.drafts.save(id, "Typed in Note\nBob kqbobsecond and mine", base);
    expect(await recordedText(d, id)).toEqual([{ operation_id: expect.any(String), typed: " and mine" }]);
    await d.publish([]);
    expect(await d.recovered(id)).toBe(" and mine");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("records nothing for a plain-text buffer saved without a plain-text base, which holds the page's text as it was seen", async () => {
    const { d, id } = await draftWithBobsLine();
    await centreFirstLine(d, id);
    await d.drafts.save(id, `Typed in Note\n${BOB} and mine`);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual([""]);
    await d.publish([]);
    expect(await d.recovered(id)).toBeUndefined();
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("keeps nothing of someone else's line when the person moves their own paragraph below it in one save", async () => {
    const MINE = "My own paragraph, longer than Bob's line";
    const { d, id } = await draftPage(MINE);
    await onTheWeb(d, id, (fragment) => {
      const line = new XmlElement("paragraph");
      line.insert(0, [new XmlText("Bob kqsecret")]);
      fragment.push([line]);
    });
    const read = await d.drafts.read(id);
    expect(read?.text).toBe(`${MINE}\nBob kqsecret`);
    // A drag, or keystrokes coalesced into one save: the paragraph moved, nothing was typed.
    await d.drafts.save(id, `Bob kqsecret\n${MINE}`, read!.base);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual([""]);
    expect(await exportBeforeDeletion(d)).toEqual([]);
    await d.publish([]);
    expect(await d.recovered(id)).toBeUndefined();
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await exportBeforeDeletion(d)).toEqual([]);
    expect(await scanReplica(d.replica, ["kqsecret"])).toEqual([]);
  });

  it("records the next accepted save after refused ones against the text of the last accepted save", async () => {
    const { d, id, base } = await draftWithBobsLine();
    // The page is briefly read-only. The pane keeps the base of its last accepted save while saves are refused.
    await d.publish([{ ...page(id), role: "viewer" }]);
    await expect(d.drafts.save(id, "Typed in Note\nBob kqbobfirst \nkqbobsecond", base)).rejects.toMatchObject({ code: "forbidden" });
    await expect(d.drafts.save(id, ENTER_IN_BOBS_LINE, base)).rejects.toMatchObject({ code: "forbidden" });
    expect(await pending(d, id)).toEqual([]);
    await d.publish([page(id)]);
    // What was typed while refused arrives in one save, together with what was typed since.
    await d.drafts.save(id, `${ENTER_IN_BOBS_LINE}\nmore`, base);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual(["\n and mine\nmore"]);
    await d.publish([]);
    expect(await d.recovered(id)).toBe(" and mine\nmore");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("from two rows an earlier build wrote, each a new line, keeps both lines", async () => {
    const { d, id } = await draftPage("First line");
    await d.drafts.save(id, "First line\nSecond line", (await d.drafts.read(id))!.base);
    await d.drafts.save(id, "First line\nSecond line\nThird line", (await d.drafts.read(id))!.base);
    await d.replica.write((tx) => tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits"));
    await d.publish([]);
    expect(await d.recovered(id)).toBe("Second line\nThird line");
  });

  it("from a recorded row and a later row an earlier build wrote, keeps both texts in order with nothing between them", async () => {
    // Seed 7112 of send.random: the text the first save recorded ends with a word, and the text inferred for the next
    // row, which has no record, starts with a digit typed onto that word. The recovery text joins them as typed, so
    // the word reads as a longer one there; the random test's check has to allow for that.
    const { d, id } = await draftPage("First line");
    await d.drafts.save(id, "First line\nd1-8", (await d.drafts.read(id))!.base);
    const [recorded] = await recordedText(d, id);
    await d.drafts.save(id, "First line\nd1-84 and on", (await d.drafts.read(id))!.base);
    // As build 11 and earlier wrote the second row.
    await d.replica.write((tx) =>
      tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits WHERE operation_id <> ?", [recorded!.operation_id]),
    );
    expect(await recordedText(d, id)).toEqual([{ operation_id: recorded!.operation_id, typed: "\nd1-8" }]);
    await d.publish([]);
    expect(await d.recovered(id)).toBe("d1-84 and on");
  });

  it("gives no text for a set-aside row of a page with no draft row, which could have been a plain-text buffer", async () => {
    const d = await device([]);
    const id = randomUUID();
    // Bytes that change nobody else's text, so a row of a draft would give their text.
    await d.replica.write((tx) =>
      tx.run({ table: "sync_detached_updates", key: id }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)", [
        id,
        "set-aside",
        author().append("Typed in Note and Bob kqbobfirst"),
      ]),
    );
    expect(await exportBeforeDeletion(d)).toEqual([]);
    await d.publish([]);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([]);
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("ends access in the purge's own write, before the catalog settles anything", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    fault.settle = false;
    try {
      await d.publish([]);
    } finally {
      fault.settle = true;
    }
    expect(await pending(d, id)).toEqual([]);
    expect(await recordedText(d, id)).toEqual([]);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([{ operation_id: RECOVERED_TEXT }]);
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await d.recovered(id)).toBe(" and mine");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("turns the draft rows of a choice an earlier release scrubbed into text once: killed inside the write, killed after it, and run twice", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await d.drafts.save(id, ENTER_IN_BOBS_LINE, base);
    // An earlier release's scrub, which kept the rows, and the person's choice still pending at the upgrade.
    await d.replica.write(function* (tx) {
      yield* purgeReplicaDerivedData(tx);
      yield* tx.run({ table: "sync_catalog" }, "DELETE FROM sync_catalog");
      yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
    });
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual(["document_updates.bytes"]);
    const store = {
      intent: {
        reason: "session_revoked",
        phase: "choice",
        scrubbed: true,
        personalScrubbed: true,
        inkScrubbed: true,
        deferred: true,
      } as RecoveryIntent | null,
      failSave: false,
    };
    const journal = {
      load: async () => store.intent,
      save: async (value: RecoveryIntent) => {
        if (store.failSave && value.documentScrubbed) {
          store.failSave = false;
          throw new Error("killed after the write committed, before the journal save");
        }
        store.intent = value;
      },
      remove: async () => void (store.intent = null),
    };
    const recovery = new AccountRecovery(d.manager, identity, journal);
    fault.documentScrub = true;
    await expect(recovery.finish()).rejects.toThrow("before the write committed");
    expect(await pending(d, id)).toHaveLength(1);
    expect(await d.recovered(id)).toBeUndefined();
    store.failSave = true;
    await expect(recovery.finish()).rejects.toThrow("before the journal save");
    expect(store.intent?.documentScrubbed).toBeFalsy();
    await d.replica.close();
    const relaunched = new AccountRecovery(d.manager, identity, journal);
    await relaunched.finish();
    await relaunched.finish();
    expect(store.intent).toMatchObject({ phase: "choice", documentScrubbed: true, deferred: true });
    const reopened = await d.manager.open(identity);
    expect(await reopened.readSnapshot((tx) => readRecoveredText(tx, id))).toBe(" and mine");
    expect(await reopened.read("SELECT operation_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual([]);
    expect(await reopened.read("SELECT retired FROM document_drafts")).toEqual([{ retired: 1 }]);
    expect(await scanReplica(reopened, BOBS_WORDS)).toEqual([]);
    await reopened.close();
  });
});

describe("a page created on this iPad, in the trash", () => {
  /** A page created here and never typed into, listed by the catalog. */
  async function emptyDraft() {
    const d = await device([]);
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.publish([page(id)]);
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    expect(await d.drafts.read(id)).toMatchObject({ text: "" });
    return { d, id };
  }

  it("stays a draft without rows while held, and takes typing again once restored", async () => {
    const { d, id } = await emptyDraft();
    await d.publish([], { trash: [id] });
    expect(await draftState(d, id)).toMatchObject({ retired: 0 });
    expect(await d.sidebarRecovery()).toEqual([]);
    await d.publish([page(id)]);
    await d.drafts.save(id, "Typed after restore");
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>Typed after restore</paragraph>");
    expect(await d.drafts.read(id)).toMatchObject({ text: "Typed after restore", issue: undefined });
  });

  it("retires, leaving nothing, when deleted for good", async () => {
    const { d, id } = await emptyDraft();
    await d.publish([], { trash: [id] });
    await d.publish([], { trash: [] });
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await d.recovered(id)).toBeUndefined();
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
  });
});

describe("a page created on this iPad, restored from the trash before its body is downloaded again", () => {
  // Seeds 7101 and 7117 of send.random. The catalog's purge removes the downloaded body of a page in the trash and
  // keeps its draft rows; once the page is restored, the draft is read from those rows alone. A row that changed a
  // line of the body (here a save that moved Bob's line and typed into "Cc") cannot be placed in full without it, so
  // Yjs holds back part of what the row typed. A save diffed from what remained deleted what was held back: the
  // person's word, or the copy of Bob's line the save moved. Until the body is downloaded again, the draft offers no
  // text and refuses saves; the reader shows the page loading.

  /** The draft "Cc\nAa\nBb", sent; Bob's line on the web above it, downloaded; then `save` from what the iPad read. */
  async function moved(
    save: string,
    after = async (d: Device, id: string) => {
      await d.publish([], { trash: [id] });
      await d.publish([page(id)]);
    },
  ) {
    const { d, id } = await draftPage("Cc");
    await d.drafts.save(id, "Cc\nAa\nBb", (await d.drafts.read(id))!.base);
    await d.flush();
    await onTheWeb(d, id, (fragment) => {
      const line = new XmlElement("paragraph");
      line.insert(0, [new XmlText("Bob kq")]);
      fragment.insert(0, [line]);
    });
    const read = await d.drafts.read(id);
    expect(read?.text).toBe("Bob kq\nCc\nAa\nBb");
    const base = await d.drafts.save(id, save, read!.base);
    await after(d, id);
    return { d, id, base: base! };
  }

  /** Everything a save could change on disk. */
  const onDisk = (d: Device, id: string) =>
    Promise.all([
      d.replica.read("SELECT operation_id, hex(bytes) AS bytes, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [id]),
      recordedText(d, id),
      d.replica.read("SELECT * FROM document_drafts WHERE page_id = ?", [id]),
      d.replica.read("SELECT * FROM sync_detached_updates WHERE page_id = ?", [id]),
    ]);

  /** Every line of the page is on the server exactly once. */
  const once = (d: Device, id: string, lines: readonly string[]) => {
    const text = d.server.text(id);
    for (const line of lines) expect(text.split(line).length - 1, `${line} in ${text}`).toBe(1);
  };

  it("keeps what was typed into the person's own line: no text or save while the body is gone, the whole text once it is back", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa");
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    // A save during the wait, from the replica or from a base of the part that integrates, changes nothing.
    const before = await onDisk(d, id);
    await expect(d.drafts.save(id, "Aa\nCc")).rejects.toMatchObject({ code: "cancelled" });
    expect(await onDisk(d, id)).toEqual(before);
    await download(d, id);
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
    await d.drafts.save(id, `${read!.text}\nmore`, read!.base);
    await d.flush();
    expect(d.server.text(id)).toBe(
      "<paragraph>Bb</paragraph><paragraph>Bob kq</paragraph><paragraph>Cc km</paragraph><paragraph>Aa</paragraph><paragraph>more</paragraph>",
    );
  });

  it("keeps Bob's line that a save moved; the row is sent while the draft waits, and once", async () => {
    const { d, id } = await moved("Aa km\nCc\nBob kq\nBb");
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await d.flush();
    once(d, id, ["Aa km", "Cc", "Bob kq", "Bb"]);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await download(d, id);
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "Aa km\nCc\nBob kq\nBb", issue: undefined });
    await d.drafts.save(id, "Aa km\nCc and on\nBob kq\nBb", read!.base);
    await d.flush();
    once(d, id, ["Aa km", "Cc and on", "Bob kq", "Bb"]);
    const updates = acceptedFor(d, id).map(({ update }) => update);
    expect(new Set(updates).size).toBe(updates.length);
  });

  it("still saves typing whose base was read while the body was there", async () => {
    const { d, id, base } = await moved("Bb\nBob kq\nCc km\nAa");
    await d.drafts.save(id, "Bb\nBob kq\nCc km\nAa\nin flight", base);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await download(d, id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa\nin flight", issue: undefined });
    await d.flush();
    once(d, id, ["Bb", "Bob kq", "Cc km", "Aa", "in flight"]);
  });

  it("keeps waiting across a kill between the restore and the download, then offers the whole text", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa");
    const before = await onDisk(d, id);
    await d.replica.close();
    const reopened = await d.manager.open(identity);
    const drafts = new DocumentDrafts(reopened, () => true, d.newId);
    expect(await drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await reopened.write((tx) =>
      tx.run({ table: "download_pages", key: id }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, ?, ?)", [
        id,
        d.generation(),
        randomUUID(),
        d.server.snapshot(id).update,
      ]),
    );
    expect(await drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
    expect(
      await reopened.read("SELECT operation_id, hex(bytes) AS bytes, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [id]),
    ).toEqual(before[0]);
    await reopened.close();
  });

  it("waits for the body the same way when downloads were removed after the rows were acknowledged", async () => {
    // Remove downloads and eviction keep a body while a row of the page is unacknowledged, not after: a draft whose
    // pane stays open keeps its acknowledged rows, which build on that body.
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa", async (d) => d.flush());
    expect(await pending(d, id)).toEqual([]);
    expect(await draftState(d, id)).toMatchObject({ retired: 0 });
    await d.replica.write((tx) => removePages(tx, [id]));
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await expect(d.drafts.save(id, "Aa")).rejects.toMatchObject({ code: "cancelled" });
    await download(d, id);
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
    await d.drafts.save(id, `${read!.text}\nmore`, read!.base);
    await d.flush();
    once(d, id, ["Bb", "Bob kq", "Cc km", "Aa", "more"]);
  });

  it("waits for the body the same way for a database row's draft", async () => {
    // A row's draft is read and saved as a page's: only how access is decided differs (`confirmed`).
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa", async (d, id) => {
      await d.flush();
      await d.replica.write((tx) =>
        tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET database_id = 'database' WHERE page_id = ?", [id]),
      );
      await d.replica.write((tx) => removePages(tx, [id]));
    });
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await expect(d.drafts.save(id, "Aa")).rejects.toMatchObject({ code: "cancelled" });
    await download(d, id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
  });

  it("waits for the body after signing in again while the trash held the page, once the sender has placed its row", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa", async (d, id) => {
      await d.publish([], { trash: [id] });
      d.server.session = "session-2";
      await d.publish([], { trash: [id], session: "session-2" });
      await d.publish([page(id)]);
    });
    await d.flush();
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    once(d, id, ["Bb", "Bob kq", "Cc km", "Aa"]);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await download(d, id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
  });

  it("offers no editable text after a restore to a new generation, as for any draft of an earlier generation", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa", async (d, id) => {
      await d.publish([], { trash: [id] });
      d.server.restoreGeneration(RESTORED);
      d.server.session = "session-2";
      await d.publish([page(id)], { session: "session-2", generation: RESTORED });
    });
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ issue: "generation" });
    expect(read?.base).toBeUndefined();
    await expect(d.drafts.save(id, "Aa")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("waits for the body the same way for rows an earlier build wrote without their typed text", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa", async (d, id) => {
      // As build 11 and earlier wrote them.
      await d.replica.write((tx) => tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits"));
      await d.publish([], { trash: [id] });
      await d.publish([page(id)]);
    });
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await download(d, id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
    await d.flush();
    once(d, id, ["Bb", "Bob kq", "Cc km", "Aa"]);
  });

  it("offline after the restore, keeps waiting with the row unsent; back online, sends it once and offers the whole text", async () => {
    const { d, id } = await moved("Bb\nBob kq\nCc km\nAa");
    d.refuseWith(() => new ConnectionError("offline"));
    await d.flush();
    await d.flush();
    expect(await pending(d, id)).toHaveLength(1);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await expect(d.drafts.save(id, "Aa")).rejects.toMatchObject({ code: "cancelled" });
    d.refuseWith(() => undefined);
    d.drafts.sender.resume();
    await d.flush();
    expect(await pending(d, id)).toEqual([]);
    once(d, id, ["Bb", "Bob kq", "Cc km", "Aa"]);
    await download(d, id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
    const updates = acceptedFor(d, id).map(({ update }) => update);
    expect(new Set(updates).size).toBe(updates.length);
  });
});

/** An update that adds text inside a paragraph neither this iPad nor the server holds: no copy can place it. */
function unplaceable(text: string) {
  const doc = new Doc();
  const line = new XmlElement("paragraph");
  doc.getXmlFragment("default").push([line]);
  const vector = encodeStateVector(doc);
  line.insert(0, [new XmlText(text)]);
  const update = encodeStateAsUpdate(doc, vector);
  doc.destroy();
  return update;
}

describe("a page created on this iPad, after signing in again", () => {
  /** The account signs in again: a new device session, in the same restore generation unless `restored` is given. */
  async function signInAgain(d: Device, id: string, restored?: string) {
    d.server.session = "session-2";
    await d.publish([page(id)], { session: "session-2", generation: restored });
  }

  it("sends an unsent draft row of the previous session once, in the new session, and keeps the draft", async () => {
    const { d, id } = await unsentSecondLine();
    const [row] = await pending(d, id);
    await signInAgain(d, id);
    // Until the sender has placed its rows, the draft is not offered and refuses saves.
    expect(await d.drafts.read(id)).toBeUndefined();
    const commits: string[][] = [];
    d.replica.subscribe(({ changes }) => commits.push([...new Set(changes.map(({ table }) => table))]));
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
    const sent = sentFor(d, id);
    expect(sent).toHaveLength(2);
    expect(sent.at(-1)).not.toBe(row!.operation_id);
    expect(acceptedFor(d, id).map(({ session }) => session)).toEqual(["session", "session-2"]);
    expect(await pending(d, id)).toEqual([]);
    expect(await recordedText(d, id)).toEqual([]);
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    // The row's new ID, its typed text's and the draft's new session are one write.
    expect(commits[0]).toEqual(expect.arrayContaining(["document_updates", "document_draft_edits", "document_drafts"]));
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "First line\nSecond line", issue: undefined });
    await d.drafts.save(id, "First line\nSecond line\nThird line", read!.base);
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph><paragraph>Third line</paragraph>");
    expect(await d.recovered(id)).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
  });

  it("with a pane open in the gap, hides the draft and refuses its saves; once placed, saves the pane's text on its base and sends it once", async () => {
    // draftPage keeps a pane open on the page.
    const { d, id } = await unsentSecondLine();
    const base = (await d.drafts.read(id))!.base;
    await signInAgain(d, id);
    expect(await d.drafts.read(id)).toBeUndefined();
    await expect(d.drafts.save(id, "First line\nSecond line\nThird line", base)).rejects.toMatchObject({ code: "forbidden" });
    expect(await pending(d, id)).toHaveLength(1);
    expect(await d.sidebarRecovery()).toEqual([]);
    await d.flush();
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    // The pane saves its text again on the base of its last accepted save: what was typed since is recorded.
    await d.drafts.save(id, "First line\nSecond line\nThird line", base);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual(["\nThird line"]);
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph><paragraph>Third line</paragraph>");
    expect(acceptedFor(d, id).map(({ session }) => session)).toEqual(["session", "session-2", "session-2"]);
  });

  it("acknowledges a row the server applied in the previous session when a body holds it, and does not send it again", async () => {
    const { d, id } = await unsentSecondLine();
    d.loseReplies();
    await d.flush();
    expect(d.server.text(id)).toContain("Second line");
    expect(await pending(d, id)).toHaveLength(1);
    await download(d, id);
    await signInAgain(d, id);
    const before = sentFor(d, id).length;
    await d.flush();
    expect(sentFor(d, id)).toHaveLength(before);
    expect(await pending(d, id)).toEqual([]);
    expect(acceptedFor(d, id)).toHaveLength(2);
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    expect(await d.drafts.read(id)).toMatchObject({ text: "First line\nSecond line", issue: undefined });
  });

  it("offers as recovery text, and never sends, the draft's rows when one of them cannot be placed; the draft retires", async () => {
    const { d, id } = await unsentSecondLine();
    // A row that depends on a paragraph the server never received.
    await d.replica.write(function* (tx) {
      const operationId = d.newId();
      yield* appendDocumentUpdate(tx, { pageId: id, operationId, bytes: unplaceable("Third line"), origin: "local" });
      yield* recordDraftText(tx, id, operationId, "\nThird line");
    });
    await signInAgain(d, id);
    const before = sentFor(d, id).length;
    await d.flush();
    await d.flush();
    expect(sentFor(d, id)).toHaveLength(before);
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph>");
    expect(await pending(d, id)).toEqual([]);
    expect(await recordedText(d, id)).toEqual([]);
    expect(await d.recovered(id)).toBe("Second line\nThird line");
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await d.drafts.read(id)).toEqual({ text: "Second line\nThird line", issue: "dependencies", recovered: true });
    expect(await d.sidebarRecovery()).toEqual([id]);
  });

  it("offers at once, and does not send, a draft of the previous session written before a restore", async () => {
    const { d, id } = await unsentSecondLine();
    d.server.restoreGeneration(RESTORED);
    await signInAgain(d, id, RESTORED);
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    // Shown from the rows, as an editor row of an earlier generation is: the page is still readable.
    expect(await d.drafts.read(id)).toMatchObject({ text: "Second line", issue: "generation" });
    expect(await d.sidebarRecovery()).toEqual([id]);
    await d.flush();
    expect(sentFor(d, id)).toHaveLength(1);
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph>");
  });

  it("offers the plain-text buffer of a draft of the previous session from the catalog's write", async () => {
    const { d, id, base } = await draftWithBobsLine();
    await centreFirstLine(d, id);
    await d.drafts.save(id, `Typed in Note\n${BOB} and mine`, base);
    await signInAgain(d, id);
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    expect(await d.drafts.read(id)).toMatchObject({ text: `Typed in Note\n${BOB} and mine`, issue: "rich" });
  });

  it("offers a draft of the previous session while the trash holds it, and sends its row once after the page is restored", async () => {
    const { d, id } = await unsentSecondLine();
    await d.publish([], { trash: [id] });
    d.server.session = "session-2";
    await d.publish([], { trash: [id], session: "session-2" });
    expect(await d.sidebarRecovery()).toEqual([id]);
    expect((await d.drafts.read(id))?.text).toBe("Second line");
    await d.flush();
    expect(sentFor(d, id)).toHaveLength(1);
    await d.publish([page(id)]);
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
    expect(acceptedFor(d, id).map(({ session }) => session)).toEqual(["session", "session-2"]);
    expect(await draftState(d, id)).toEqual({ session: "session-2", retired: 0 });
    expect(await d.drafts.read(id)).toMatchObject({ text: "First line\nSecond line", issue: undefined });
    expect(await d.sidebarRecovery()).toEqual([]);
  });

  it("changes nothing when killed inside the reconciling write, and sends the row once afterwards", async () => {
    const { d, id } = await unsentSecondLine();
    await signInAgain(d, id);
    const rows = await pending(d, id);
    await expect(
      d.replica.write(function* (tx) {
        yield* reconcileDocumentRows(tx, id, d.server.snapshot(id).update, { session: "session-2", generation }, d.newId);
        throw new Error("killed");
      }),
    ).rejects.toThrow("killed");
    expect(await pending(d, id)).toEqual(rows);
    expect(await recordedText(d, id)).toHaveLength(1);
    expect(await draftState(d, id)).toEqual({ session: "session", retired: 0 });
    await d.flush();
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
    expect(acceptedFor(d, id)).toHaveLength(2);
  });
});

describe("a page created on this iPad, when access to it ends and is granted again", () => {
  it("offers the text that was unsent when access ended, and takes no more typing into the draft", async () => {
    const { d, id } = await unsentSecondLine();
    await d.publish([]);
    expect(await d.drafts.read(id)).toEqual({ text: "Second line", issue: "gone", recovered: true });
    await d.publish([page(id)]);
    // The page is back and its earlier text is in the recovery list, saying access ended while it was unsent. The
    // draft is retired, so the page opens from the server's body like any page: this build takes no typing into it.
    expect(await d.drafts.read(id)).toEqual({ text: "Second line", issue: "ended", recovered: true });
    expect(await d.sidebarRecovery()).toEqual([id]);
    await expect(d.drafts.save(id, "Third line")).rejects.toMatchObject({ code: "forbidden" });
    await d.flush();
    await download(d, id);
    expect(await d.drafts.read(id)).toEqual({ text: "Second line", issue: "ended", recovered: true });
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph>");
    await d.drafts.discard(id);
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
  });
});

describe("the reader's label for text recovered on a page created on this iPad", () => {
  it("says the edits depend on what the server is missing for editor rows recovered after the draft retired as any draft does", async () => {
    const { d, id } = await draftPage();
    await download(d, id);
    const reader = new DocumentDrafts(d.replica, () => true, d.newId);
    expect(await reader.read(id)).toBeUndefined();
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    // As signing in again does with editor rows it cannot place: access never ended.
    await d.replica.write((tx) => recoverEditorRows(tx, id, [{ operation_id: "editor-row", typed: "typed in the editor" }]));
    expect(await reader.read(id)).toEqual({ text: "typed in the editor", issue: "dependencies", recovered: true });
  });

  it("says access ended only until that text is discarded", async () => {
    const { d, id } = await unsentSecondLine();
    await d.publish([]);
    await d.publish([page(id)]);
    expect(await d.drafts.read(id)).toEqual({ text: "Second line", issue: "ended", recovered: true });
    await d.drafts.discard(id);
    await d.replica.write((tx) => recoverEditorRows(tx, id, [{ operation_id: "editor-row", typed: "typed in the editor" }]));
    expect(await d.drafts.read(id)).toEqual({ text: "typed in the editor", issue: "dependencies", recovered: true });
  });
});
