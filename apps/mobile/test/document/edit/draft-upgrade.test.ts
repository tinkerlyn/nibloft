import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, XmlElement, XmlText } from "yjs";
import { DocumentDrafts } from "../../../src/document/drafts";
import { RECOVERED_TEXT, recoveryUpdate } from "../../../src/document/edit/access";
import { acknowledgeDocumentUpdate } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { removeConfirmedSpace } from "../../../src/sync/catalog";
import { discardNotSent } from "../../../src/sync/outbox";
import { page } from "../../downloads/fixtures";
import { RESTORED } from "./access-fixture";
import { build11, legacyDevice } from "./legacy-device";
import { scanReplica } from "./replica-scan";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

// A kill inside the catalog write, after it settled the drafts and before it commits.
const kill = vi.hoisted(() => ({ armed: false }));
vi.mock("../../../src/document/edit/access", async (original) => {
  const real = await original<typeof import("../../../src/document/edit/access")>();
  return {
    ...real,
    *settleDrafts(...args: Parameters<typeof real.settleDrafts>) {
      yield* real.settleDrafts(...args);
      if (kill.armed) {
        kill.armed = false;
        throw new Error("killed inside the catalog write");
      }
    },
  };
});

type Legacy = Awaited<ReturnType<typeof legacyDevice>>;

const unsent = (d: Legacy, id: string) =>
  d.replica.read<{ operation_id: string; bytes: Uint8Array }>(
    "SELECT operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
    [id],
  );
const retired = async (d: Legacy, id: string) =>
  (await d.replica.read<{ retired: number }>("SELECT retired FROM document_drafts WHERE page_id = ?", [id]))[0]?.retired;
const sent = (d: Legacy) => d.requests.flatMap(({ ids, updates }) => ids.map((id, index) => ({ id, bytes: Buffer.from(updates[index]!, "base64url") })));

/** A page created on an iPad running build 11, whose first line reached the server. */
async function sentFirstLine(text: string) {
  const d = await legacyDevice();
  const id = await d.createPage(text);
  await d.publish([page(id)]);
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
  // This build's sender needs the newer tables, so the row is put on the server and acknowledged as build 11 would.
  const [first] = await unsent(d, id);
  d.server.handle(id, d.generation(), [{ id: first!.operation_id, update: Buffer.from(first!.bytes).toString("base64url") }]);
  await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, id, first!.operation_id));
  return { d, id };
}

/**
 * Build 11 ended access with a second line unsent: its purge copied the page's unsent rows into sync_detached_updates
 * and deleted the page's rows and body. Access is granted again, and the person types on the server's body.
 */
async function grantedAgain(text: string, typed: (seen: string) => string) {
  const { d, id } = await sentFirstLine(text);
  await d.drafts.save(id, `${text}\nUnsent at revocation`, (await d.drafts.read(id))!.base);
  await d.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_detached_updates" },
      `INSERT INTO sync_detached_updates(page_id, operation_id, bytes)
       SELECT page_id, operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0`,
      [id],
    );
    yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id }, "DELETE FROM document_updates WHERE page_id = ?", [id]);
  });
  await d.download(id);
  const read = await d.drafts.read(id);
  expect(read).toMatchObject({ text });
  await d.drafts.save(id, typed(read!.text), read!.base);
  const after = await unsent(d, id);
  expect(after).toHaveLength(1);
  return { d, id, after };
}

describe("a page created on this iPad, on a replica build 11 wrote", () => {
  it("is opened with build 11's migrations, which end at the draft lifecycle", () => {
    expect(build11.at(-1)!.id).toBe(601);
  });

  it("sends an unsent row build 11 wrote once, with its ID and bytes, and keeps the draft", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nSecond line", (await d.drafts.read(id))!.base);
    const before = await unsent(d, id);
    await d.upgrade();
    await d.publish([page(id)]);
    expect(await unsent(d, id)).toEqual(before);
    expect(await retired(d, id)).toBe(0);
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
  });

  it("granted again after build 11 set rows aside: sends what was typed after the grant as build 11 would, and only the set-aside rows become text", async () => {
    const { d, id, after } = await grantedAgain("First line", (seen) => `${seen}\nTyped after the grant`);
    await d.upgrade();
    await d.publish([page(id)]);
    // The first catalog write turns the rows build 11 set aside into text and leaves the draft and its row as they were.
    expect(await unsent(d, id)).toEqual(after);
    expect(await retired(d, id)).toBe(0);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([{ operation_id: RECOVERED_TEXT }]);
    expect(await d.recovered(id)).toBe("Unsent at revocation");
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(after.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph>Typed after the grant</paragraph>");
    // Once the body holds every row, the draft retires as any draft does, and the reader offers what was set aside.
    await d.download(id);
    const reader = new DocumentDrafts(d.replica, () => true, d.newId);
    expect(await reader.read(id)).toBeUndefined();
    expect(await reader.read(id)).toEqual({ text: "Unsent at revocation", issue: "ended", recovered: true });
  });

  it("granted again after build 11 set rows aside: sends a row that pressed Enter in the person's own sent line, whose earlier row build 11 deleted", async () => {
    const { d, id, after } = await grantedAgain("First line of mine", () => "First line\n of mine, continued by me");
    await d.upgrade();
    await d.publish([page(id)]);
    expect(await unsent(d, id)).toEqual(after);
    expect(await retired(d, id)).toBe(0);
    expect(await d.recovered(id)).toBe("Unsent at revocation");
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(after.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toBe("<paragraph>First line</paragraph><paragraph> of mine, continued by me</paragraph>");
  });
});

const BOB = "Bob kqsecret words";
const SECRET = ["kqsecret", "secret words"];
const draftRow = async (d: Legacy, id: string) =>
  (
    await d.replica.read<{ retired: number; refusal: string | null; recovery_text: string | null; access_ended: number }>(
      "SELECT retired, refusal, recovery_text, access_ended FROM document_drafts WHERE page_id = ?",
      [id],
    )
  )[0];
const setAside = (d: Legacy, id: string) =>
  d.replica.read<{ operation_id: string }>("SELECT operation_id FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? ORDER BY sequence", [
    id,
    RECOVERED_TEXT,
  ]);
const setCreate = (d: Legacy, state: string) => d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = ?", [state]));

/** Someone adds a line on the web, and the iPad downloads the body. */
async function webLine(d: Legacy, id: string, text: string) {
  const doc = new Doc();
  applyUpdate(doc, d.server.snapshot(id).update);
  let update: Uint8Array | undefined;
  doc.on("update", (value: Uint8Array) => (update = value));
  const line = new XmlElement("paragraph");
  line.insert(0, [new XmlText(text)]);
  doc.getXmlFragment("default").push([line]);
  doc.destroy();
  d.server.web(id, update!);
  await d.download(id);
}

/** Build 11: "Mine" sent, Bob's line arrives, and an unsent save presses Enter in Bob's line, moving its end into a row. */
async function enterInBobsLine() {
  const { d, id } = await sentFirstLine("Mine");
  await webLine(d, id, BOB);
  const read = await d.drafts.read(id);
  expect(read?.text).toBe(`Mine\n${BOB}`);
  await d.drafts.save(id, "Mine\nBob \nkqsecret words and mine", read!.base);
  return { d, id };
}

/** Build 11 kept a plain-text buffer: a formatted body arrived during an edit, so it holds the whole text the person saw. */
async function build11Buffer(d: Legacy, id: string, text: string) {
  const [draft] = await d.replica.read<{ create_id: string }>("SELECT create_id FROM document_drafts WHERE page_id = ?", [id]);
  await d.replica.write(function* (tx) {
    yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = ?", [text, id]);
    yield* tx.run({ table: "sync_detached_updates", key: id }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)", [
      id,
      draft!.create_id,
      recoveryUpdate(text),
    ]);
  });
}

/**
 * What build 11's purge did when the catalog stopped listing a page created on the iPad: it copied the unsent rows
 * into sync_detached_updates and deleted the page's rows, body, frame and acknowledged create command, and kept the
 * draft, its buffer included.
 */
async function build11Purge(d: Legacy, id: string) {
  await d.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_detached_updates" },
      `INSERT OR IGNORE INTO sync_detached_updates(page_id, operation_id, bytes)
       SELECT page_id, operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0`,
      [id],
    );
    yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id }, "DELETE FROM document_updates WHERE page_id = ?", [id]);
    yield* storageTransaction(tx).runInternal({ table: "download_pages", key: id }, "DELETE FROM download_pages WHERE page_id = ?", [id]);
    yield* tx.run({ table: "sync_frames", key: id }, "DELETE FROM sync_frames WHERE key = 'page:' || ?", [id]);
    yield* tx.run({ table: "sync_outbox", key: id }, "DELETE FROM sync_outbox WHERE state = 'applied' AND json_extract(command, '$.payload.id') = ?", [id]);
  });
}

/** After the catalog write that ends it: retired, its rows, buffer and set-aside rows gone, and nothing of Bob's left. */
async function ended(d: Legacy, id: string, recovered: string | undefined) {
  expect(await draftRow(d, id)).toEqual({ retired: 1, refusal: null, recovery_text: null, access_ended: recovered ? 1 : 0 });
  expect(await setAside(d, id)).toEqual([]);
  expect(await unsent(d, id)).toEqual([]);
  expect(await d.recovered(id)).toBe(recovered);
  expect(await scanReplica(d.replica, SECRET)).toEqual([]);
  expect(await d.sidebarRecovery()).toEqual(recovered ? [id] : []);
}

// Every state a page created on the iPad can be in on a replica build 11 wrote, and what the first catalog write after
// the upgrade does with it (settleDrafts). A draft whose access ended on build 11 ends; every other draft is left as it
// is and sends its rows as build 11 would.
describe("the first catalog write after the upgrade from build 11", () => {
  it.each(["queued", "sent", "not_sent", "applied"])(
    "leaves a page created offline, its create command %s, as it is while the catalog does not list it, and sends its rows once it does",
    async (state) => {
      const d = await legacyDevice();
      const id = await d.createPage("Typed offline");
      await setCreate(d, state);
      const before = await unsent(d, id);
      expect(before).toHaveLength(1);
      await d.upgrade();
      // Two catalogs without the page: an acknowledged create command goes with the first.
      await d.publish([]);
      await d.publish([]);
      expect(await draftRow(d, id)).toEqual({ retired: 0, refusal: null, recovery_text: null, access_ended: 0 });
      expect(await unsent(d, id)).toEqual(before);
      expect(await d.recovered(id)).toBeUndefined();
      await setCreate(d, "applied");
      await d.publish([page(id)]);
      await d.flush();
      await d.flush();
      expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
      expect(d.server.text(id)).toBe("<paragraph>Typed offline</paragraph>");
    },
  );

  it("leaves a listed draft with a plain-text buffer as it is: the person still reads the page", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    await build11Buffer(d, id, `Mine\n${BOB}\nTyped into the buffer`);
    await d.upgrade();
    await d.publish([page(id)]);
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `Mine\n${BOB}\nTyped into the buffer` });
    expect(await setAside(d, id)).toHaveLength(1);
    expect(await d.drafts.read(id)).toMatchObject({ text: `Mine\n${BOB}\nTyped into the buffer`, issue: "rich" });
  });

  it("ends a draft whose access ended on build 11 with a row holding someone else's moved words: the reader never shows them", async () => {
    const { d, id } = await enterInBobsLine();
    await build11Purge(d, id);
    await d.upgrade();
    // Offline, before any catalog write: nothing of the set-aside row's bytes, which hold Bob's words.
    expect(await d.drafts.read(id)).toBeUndefined();
    await d.publish([]);
    await ended(d, id, undefined);
    expect(await d.drafts.read(id)).toBeUndefined();
  });

  it("ends a draft whose access ended on build 11 with a plain-text buffer holding someone else's line", async () => {
    const { d, id } = await enterInBobsLine();
    await build11Buffer(d, id, `Mine\n${BOB}\nTyped into the buffer`);
    await build11Purge(d, id);
    await d.upgrade();
    expect(await d.drafts.read(id)).toBeUndefined();
    await d.publish([]);
    await ended(d, id, undefined);
    await d.publish([]);
    await ended(d, id, undefined);
  });

  it("ends a draft whose access ended on build 11 with only a plain-text buffer", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    await build11Buffer(d, id, `Mine\n${BOB}`);
    await build11Purge(d, id);
    await d.upgrade();
    await d.publish([]);
    await ended(d, id, undefined);
  });

  it("ends a draft whose access ended on build 11 with a line of the person's own, which it offers, before the catalog write and after", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Purge(d, id);
    await d.upgrade();
    expect(await d.drafts.read(id)).toEqual({ text: "Unsent at revocation", issue: "gone", recovered: true });
    await d.publish([]);
    await ended(d, id, "Unsent at revocation");
    expect(await d.drafts.read(id)).toEqual({ text: "Unsent at revocation", issue: "gone", recovered: true });
    // Granted again later: the page opens from the server's body, and the text says that access ended.
    await d.publish([page(id)]);
    expect(await d.drafts.read(id)).toEqual({ text: "Unsent at revocation", issue: "ended", recovered: true });
    await expect(d.drafts.save(id, "More")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("ends it once when killed inside that write, after a relaunch", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Buffer(d, id, `First line\n${BOB}\nUnsent at revocation`);
    await build11Purge(d, id);
    await d.upgrade();
    const before = await setAside(d, id);
    kill.armed = true;
    await expect(d.publish([])).rejects.toThrow("killed inside the catalog write");
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `First line\n${BOB}\nUnsent at revocation` });
    expect(await setAside(d, id)).toEqual(before);
    await d.upgrade();
    await d.publish([]);
    await ended(d, id, "Unsent at revocation");
    await d.upgrade();
    await d.publish([]);
    await ended(d, id, "Unsent at revocation");
  });

  it("leaves a draft whose access ended on build 11 with nothing unsent as build 11 did: granted again, it retires as any draft its body covers", async () => {
    const { d, id } = await sentFirstLine("First line");
    await build11Purge(d, id);
    await d.upgrade();
    await d.publish([]);
    expect(await draftRow(d, id)).toEqual({ retired: 0, refusal: null, recovery_text: null, access_ended: 0 });
    expect(await d.drafts.read(id)).toBeUndefined();
    await d.publish([page(id)]);
    await d.download(id);
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await draftRow(d, id)).toEqual({ retired: 1, refusal: null, recovery_text: null, access_ended: 0 });
    expect(await d.recovered(id)).toBeUndefined();
  });

  it("ends a draft whose page build 11 purged when it moved to the trash, which build 11 did not hold", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Purge(d, id);
    await d.upgrade();
    await d.publish([], { trash: [id] });
    await ended(d, id, "Unsent at revocation");
  });

  it("ends a draft of an earlier catalog session whose access ended on build 11, and keeps one the new session lists", async () => {
    const gone = await sentFirstLine("First line");
    await gone.d.drafts.save(gone.id, "First line\nUnsent at revocation", (await gone.d.drafts.read(gone.id))!.base);
    await build11Purge(gone.d, gone.id);
    await gone.d.upgrade();
    await gone.d.publish([], { session: "session-2" });
    await ended(gone.d, gone.id, "Unsent at revocation");

    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    await build11Buffer(d, id, `Mine\n${BOB}`);
    await d.upgrade();
    await d.publish([page(id)], { session: "session-2" });
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `Mine\n${BOB}` });
  });

  it("ends a draft of an earlier restore generation whose access ended on build 11", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Purge(d, id);
    await d.upgrade();
    await d.publish([], { generation: RESTORED });
    await ended(d, id, "Unsent at revocation");
  });

  it("leaves a database row's draft, whose access the catalog does not decide: only its set-aside rows become text", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Purge(d, id);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET database_id = 'database' WHERE page_id = ?", [id]));
    await d.upgrade();
    await d.publish([]);
    expect(await draftRow(d, id)).toEqual({ retired: 0, refusal: null, recovery_text: null, access_ended: 1 });
    expect(await setAside(d, id)).toEqual([]);
    expect(await d.recovered(id)).toBe("Unsent at revocation");
  });

  it("keeps a draft whose create command waited for a lost reply when access ended on build 11: granted again, it sends what was typed after, once", async () => {
    const { d, id } = await sentFirstLine("First line");
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await setCreate(d, "sent");
    await build11Purge(d, id);
    // Build 11 lets the person go on typing: the create command is in the outbox and the parent grants creation.
    const read = await d.drafts.read(id);
    await d.drafts.save(id, "Typed after the purge", read!.base);
    const typed = await unsent(d, id);
    expect(typed).toHaveLength(1);
    await d.upgrade();
    await d.publish([]);
    expect(await draftRow(d, id)).toMatchObject({ retired: 0 });
    expect(await unsent(d, id)).toEqual(typed);
    // The replay is answered with its saved outcome, and access is granted again.
    await setCreate(d, "applied");
    await d.publish([page(id)]);
    await d.download(id);
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(typed.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(d.server.text(id)).toContain("Typed after the purge");
    expect(await d.recovered(id)).toBe("Unsent at revocation");
  });

  it("keeps a listed draft with a plain-text buffer while the trash holds it: restored, it sends its unsent row once", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    await d.drafts.save(id, `Mine\n${BOB}\nUnsent mine`, (await d.drafts.read(id))!.base);
    await build11Buffer(d, id, `Mine\n${BOB}\nUnsent mine\nTyped into the buffer`);
    await d.upgrade();
    await d.publish([page(id)]);
    const before = await unsent(d, id);
    expect(before).toHaveLength(1);
    await d.publish([], { trash: [id] });
    await d.publish([], { trash: [id] });
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `Mine\n${BOB}\nUnsent mine\nTyped into the buffer` });
    expect(await unsent(d, id)).toEqual(before);
    await d.publish([page(id)]);
    await d.download(id);
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    expect(await d.recovered(id)).toBeUndefined();
  });
});

/** As a page the gallery created: its draft's creation command is a gallery.create, kept once acknowledged until dismissed. */
const fromGallery = (d: Legacy) =>
  d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = json_set(command, '$.type', 'gallery.create')"));
/** Build 11 ended access with "Unsent mine" unsent and a plain-text buffer holding Bob's line, its create command in `state`. */
async function endedWhileCreating(state: string) {
  const { d, id } = await sentFirstLine("Mine");
  await webLine(d, id, BOB);
  await d.drafts.save(id, `Mine\n${BOB}\nUnsent mine`, (await d.drafts.read(id))!.base);
  await build11Buffer(d, id, `Mine\n${BOB}\nUnsent mine\nTyped into the buffer`);
  await setCreate(d, state);
  return { d, id };
}
const noneOfBobs = (read: { text: string } | undefined) => expect(read?.text ?? "").not.toContain("kqsecret");

// A draft whose page is neither listed nor held by the trash, but whose create command is still in the outbox, is not
// ended: the page may still be created or listed again. Its buffer stays in the replica, and the reader shows it only
// as the text an end of access would keep.
describe("a draft out of reach while its create command waits, after the upgrade from build 11", () => {
  it.each([
    ["sent", "rich"],
    ["not_sent", "forbidden"],
  ] as const)("with its create command %s, shows none of the buffer's other text, and ends as before once the command resolves", async (state, issue) => {
    const { d, id } = await endedWhileCreating(state);
    await build11Purge(d, id);
    await d.upgrade();
    const before = await d.drafts.read(id);
    expect(before).toMatchObject({ text: "Unsent mine", issue });
    noneOfBobs(before);
    for (let i = 0; i < 2; i++) {
      await d.publish([]);
      const read = await d.drafts.read(id);
      expect(read).toMatchObject({ text: "Unsent mine", issue });
      noneOfBobs(read);
      // Nothing stored changes: the buffer stays until the command is sent or discarded.
      expect(await draftRow(d, id)).toEqual({ retired: 0, refusal: null, recovery_text: `Mine\n${BOB}\nUnsent mine\nTyped into the buffer`, access_ended: 1 });
      expect(await scanReplica(d.replica, SECRET)).toEqual(["document_drafts.recovery_text", "sync_detached_updates.bytes"]);
    }
    const [draft] = await d.replica.read<{ create_id: string }>("SELECT create_id FROM document_drafts WHERE page_id = ?", [id]);
    if (state === "not_sent") expect(await d.replica.write((tx) => discardNotSent(tx, draft!.create_id))).toBe(true);
    else {
      // The replay is answered with its saved outcome; the catalog write after it deletes the acknowledged command.
      await setCreate(d, "applied");
      await d.publish([]);
      expect(await draftRow(d, id)).toMatchObject({ retired: 0 });
    }
    await d.publish([]);
    await ended(d, id, "Unsent mine");
    expect(await d.drafts.read(id)).toEqual({ text: "Unsent mine", issue: "gone", recovered: true });
  });

  it("ends a draft the gallery created whose access ended on build 11: build 11's purge deleted its acknowledged gallery command", async () => {
    const { d, id } = await sentFirstLine("First line");
    await fromGallery(d);
    await d.drafts.save(id, "First line\nUnsent at revocation", (await d.drafts.read(id))!.base);
    await build11Purge(d, id);
    expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
    await d.upgrade();
    await d.publish([]);
    await ended(d, id, "Unsent at revocation");
  });

  it("keeps a draft the gallery created whose gallery command waited for a lost reply until its acknowledgment is dismissed, showing none of the buffer's other text", async () => {
    const { d, id } = await endedWhileCreating("sent");
    await fromGallery(d);
    await build11Purge(d, id);
    await d.upgrade();
    await d.publish([]);
    noneOfBobs(await d.drafts.read(id));
    // The replay is acknowledged. The gallery's acknowledgment stays in the outbox until the person dismisses it.
    await setCreate(d, "applied");
    await d.publish([]);
    await d.publish([]);
    expect(await draftRow(d, id)).toMatchObject({ retired: 0 });
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "Unsent mine", issue: "rich" });
    noneOfBobs(read);
    await d.replica.write((tx) =>
      tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE state IN ('not_sent', 'applied') AND json_extract(command, '$.type') = 'gallery.create'"),
    );
    await d.publish([]);
    await ended(d, id, "Unsent mine");
  });

  it("shows and saves a page created offline, never listed, as before", async () => {
    const d = await legacyDevice();
    await d.upgrade();
    const id = await d.createPage("Typed offline");
    const read = await d.drafts.read(id);
    expect(read).toMatchObject({ text: "Typed offline" });
    expect(read!.base).toBeDefined();
    expect(read!.issue).toBeUndefined();
    await d.drafts.save(id, "Typed offline and more", read!.base);
    await d.publish([]);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Typed offline and more", issue: undefined });
    expect(await draftRow(d, id)).toEqual({ retired: 0, refusal: null, recovery_text: null, access_ended: 0 });
  });

  it("reads as without access, with Retry, right after its space is left, showing none of the buffer's other text; kept once the catalog lists the page again", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    await d.drafts.save(id, `Mine\n${BOB}\nUnsent mine`, (await d.drafts.read(id))!.base);
    await build11Buffer(d, id, `Mine\n${BOB}\nUnsent mine\nTyped into the buffer`);
    await d.upgrade();
    await d.publish([page(id)]);
    const before = await unsent(d, id);
    // Leaving the space hides its pages until the next catalog confirms a remaining grant (here a grant on the page).
    await removeConfirmedSpace(d.replica, "w", d.generation(), 1_800_000_000_000, "leave");
    expect(await d.drafts.read(id)).toEqual({ text: "Unsent mine", issue: "forbidden", missing: true });
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `Mine\n${BOB}\nUnsent mine\nTyped into the buffer` });
    await d.publish([page(id)]);
    expect(await draftRow(d, id)).toMatchObject({ retired: 0, recovery_text: `Mine\n${BOB}\nUnsent mine\nTyped into the buffer` });
    await d.download(id);
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
  });
});

describe("a page created on this iPad, upgraded to migration 607 with its body", () => {
  const marked = async (d: Legacy, id: string) =>
    (await d.replica.read<{ body_removed: number }>("SELECT body_removed FROM document_drafts WHERE page_id = ?", [id]))[0]?.body_removed;

  it("removed while a row was acknowledged: waits for the body, then offers the whole text", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await webLine(d, id, BOB);
    // An earlier build's purge or eviction took the body, and kept the draft's rows; nothing marked it then.
    await d.replica.write((tx) => tx.run({ table: "download_pages", key: id }, "DELETE FROM download_pages WHERE page_id = ?", [id]));
    await d.upgrade();
    d.drafts.retain(id);
    await d.publish([page(id)]);
    expect(await marked(d, id)).toBe(1);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await d.download(id);
    expect(await d.drafts.read(id)).toMatchObject({ text: `Mine\n${BOB}`, issue: undefined, base: expect.anything() });
  });

  it("sent and never downloaded, with only the queue's placeholder row: marked, as an earlier build cannot tell it from a lost body; waits, its row sent once", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await d.drafts.save(id, "Mine\nUnsent", (await d.drafts.read(id))!.base);
    const before = await unsent(d, id);
    await d.replica.write((tx) =>
      tx.run({ table: "download_pages", key: id }, "INSERT INTO download_pages(page_id, kind, generation) VALUES (?, 'document', ?)", [id, d.generation()]),
    );
    await d.upgrade();
    d.drafts.retain(id);
    await d.publish([page(id)]);
    expect(await marked(d, id)).toBe(1);
    expect(await d.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
    await d.flush();
    await d.flush();
    expect(sent(d)).toEqual(before.map(({ operation_id, bytes }) => ({ id: operation_id, bytes: Buffer.from(bytes) })));
    await d.download(id);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Mine\nUnsent", issue: undefined, base: expect.anything() });
  });

  it("still there, or never downloaded and nothing acknowledged: stays editable as before", async () => {
    const { d, id } = await sentFirstLine("Mine");
    await d.download(id);
    const offline = await d.createPage("Typed offline");
    await d.upgrade();
    d.drafts.retain(id);
    d.drafts.retain(offline);
    await d.publish([page(id)]);
    expect([await marked(d, id), await marked(d, offline)]).toEqual([0, 0]);
    expect(await d.drafts.read(id)).toMatchObject({ text: "Mine", issue: undefined, base: expect.anything() });
    expect(await d.drafts.read(offline)).toMatchObject({ text: "Typed offline", issue: undefined, base: expect.anything() });
  });
});
