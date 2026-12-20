import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { AccountRecovery, type RecoveryIntent } from "../../../src/account/recovery/flow";
import { readRecoveredText, RECOVERED_TEXT, reconcileDocumentRows, recordDraftText } from "../../../src/document/edit/access";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { appendDocumentUpdate } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { generation, identity, page } from "../../downloads/fixtures";
import { device, exportedText, RESTORED, type Device } from "./access-fixture";
import { scanReplica } from "./replica-scan";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// A process killed inside a write: the catalog's, after the end of access and before the page's purge, or the account
// recovery scrub's, after the end of access and before the purge of the server's data.
const fault = vi.hoisted(() => ({ pageData: false, derived: false }));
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
    expect(exportedText(before[0]!)).toBe("\n and mine");
    expect(holds(before[0]!.updateBase64url, BOBS_WORDS)).toBe(false);

    await d.publish([]);
    expect(await d.recovered(id)).toBe("\n and mine");
    expect(await d.drafts.read(id)).toEqual({ text: "\n and mine", issue: "gone", recovered: true });
    expect(await d.sidebarRecovery()).toEqual([id]);
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
    expect(await scanReplica(d.replica, [row!.bytes])).toEqual([]);
    expect(await recordedText(d, id)).toEqual([]);
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    const after = await exportBeforeDeletion(d);
    expect(after.map(({ operationId }) => operationId)).toEqual([RECOVERED_TEXT]);
    expect(exportedText(after[0]!)).toBe("\n and mine");
    expect(holds(after[0]!.updateBase64url, BOBS_WORDS)).toBe(false);
  });

  it("keeps no fragment of someone else's line that the person's own line was rewritten into", async () => {
    const { d, id, base } = await draftWithBobsLine();
    // The person deletes their line and adds "!" to Bob's: the plain-text editor rewrites their paragraph into Bob's
    // text character by character, reusing letters of their own, and deletes his.
    await d.drafts.save(id, `${BOB}!`, base);
    expect((await recordedText(d, id)).map(({ typed }) => typed)).toEqual(["!"]);
    await d.publish([]);
    expect(await d.drafts.read(id)).toEqual({ text: "!", issue: "gone", recovered: true });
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
    expect(await d.recovered(id)).toBe("\nSecond line");
    expect(commits).toHaveLength(1);
    expect(commits[0]).toEqual(
      expect.arrayContaining(["sync_catalog", "document_updates", "document_drafts", "document_draft_edits", "sync_detached_updates"]),
    );
    // A later catalog finds nothing more to end.
    await d.publish([]);
    expect(await d.recovered(id)).toBe("\nSecond line");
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
    expect(await reopened.readSnapshot((tx) => readRecoveredText(tx, id))).toBe("\n and mine");
    expect(await reopened.read("SELECT operation_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual([]);
    expect(await reopened.read("SELECT retired FROM document_drafts")).toEqual([{ retired: 1 }]);
    expect(await scanReplica(reopened, BOBS_WORDS)).toEqual([]);
    const offered = [{ pageId: id, operationId: RECOVERED_TEXT, text: "\n and mine", bob: false }];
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
    // only added a paragraph.
    expect(await d.recovered(id)).toBe("A line of my own");
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
  });

  it("turns rows an earlier build set aside with their bytes into text at the next catalog, and retires a draft listed again", async () => {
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
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await d.drafts.read(id)).toEqual({ text: "A line of my own", issue: "dependencies", recovered: true });
    expect(await scanReplica(d.replica, BOBS_WORDS)).toEqual([]);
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
    expect(await d.recovered(id)).toBe("\nSecond line\nThird line");
    expect(await draftState(d, id)).toMatchObject({ retired: 1 });
    expect(await d.drafts.read(id)).toEqual({ text: "\nSecond line\nThird line", issue: "dependencies", recovered: true });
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
    expect(await d.drafts.read(id)).toEqual({ text: "\nSecond line", issue: "gone", recovered: true });
    await d.publish([page(id)]);
    // The page is back and its earlier text is in the recovery list. The draft is retired, so the page opens from the
    // server's body, and typing goes against that body, not above it.
    expect(await d.drafts.read(id)).toEqual({ text: "\nSecond line", issue: "dependencies", recovered: true });
    expect(await d.sidebarRecovery()).toEqual([id]);
    await expect(d.drafts.save(id, "Third line")).rejects.toMatchObject({ code: "forbidden" });
    await d.flush();
    await download(d, id);
    expect(await d.drafts.read(id)).toEqual({ text: "\nSecond line", issue: "dependencies", recovered: true });
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph>");
    await d.drafts.discard(id);
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
  });
});
