import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { AccountRecovery, type RecoveryIntent } from "../../../src/account/recovery/flow";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { knownServerState, pendingDocumentEdits, readRecoveredText, reconcileDocumentRows, RECOVERED_TEXT } from "../../../src/document/edit/access";
import { appendDocumentEdit, markDispatched, mergeUndispatched, readPendingRows } from "../../../src/document/edit/journal";
import type { SendContext } from "../../../src/document/edit/send";
import { finishSearchPurges } from "../../../src/search/indexing";
import { searchReplica } from "../../../src/search/query";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { appendDocumentUpdate, type Replica } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { replicaMigrations } from "../../../src/storage/migrations";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { replaceCatalog } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer } from "./fake-server";
import { scanReplica } from "./replica-scan";
import { saveBody } from "../../search/fixtures";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// A process killed inside the account recovery scrub's write, after access ended and before the purge.
const fault = vi.hoisted(() => ({ purge: false }));
vi.mock("../../../src/storage", async (original) => {
  const actual = await original<typeof import("../../../src/storage")>();
  return {
    ...actual,
    *purgeReplicaDerivedData(tx: Parameters<typeof actual.purgeReplicaDerivedData>[0]) {
      if (fault.purge) {
        fault.purge = false;
        throw new Error("killed after endAccountDocumentAccess, before the purge");
      }
      return yield* actual.purgeReplicaDerivedData(tx);
    },
  };
});

const RESTORED = "c".repeat(32);
const START = 1_800_000_000_000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Catalog = Parameters<typeof replaceCatalog>[3];

/** A Yjs editing document that hands out the update of each change it makes itself. */
function author() {
  const doc = new Doc();
  cleanup.push(async () => doc.destroy());
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") updates.push(update);
  });
  const fragment = doc.getXmlFragment("default");
  const paragraph = (text: string) => {
    const element = new XmlElement("paragraph");
    element.insert(0, [new XmlText(text)]);
    return element;
  };
  const textAt = (index: number | string) =>
    (
      fragment.get(
        typeof index === "number" ? index : fragment.toArray().findIndex((block) => block.toString() === `<paragraph>${index}</paragraph>`),
      ) as XmlElement
    ).get(0) as XmlText;
  return {
    append(text: string) {
      fragment.push([paragraph(text)]);
      return updates.pop()!;
    },
    prepend(text: string) {
      fragment.insert(0, [paragraph(text)]);
      return updates.pop()!;
    },
    /** Adds text at the end of the paragraph at `index`, or of the paragraph that holds just that text. */
    extend(index: number | string, text: string) {
      const target = textAt(index);
      target.insert(target.length, text);
      return updates.pop()!;
    },
    /** Enter after `offset` characters: the tail of the paragraph moves into a new paragraph, as new items. */
    split(index: number, offset: number) {
      doc.transact(() => {
        const target = textAt(index);
        const tail = target.toString().slice(offset);
        target.delete(offset, tail.length);
        fragment.insert(index + 1, [paragraph(tail)]);
      });
      return updates.pop()!;
    },
    receive(update: Uint8Array) {
      applyUpdate(doc, update, "remote");
    },
    state: () => encodeStateAsUpdate(doc),
    text: () => fragment.toString(),
  };
}

const trashed = (id: string) => ({ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" });

/**
 * One iPad replica with its drafts and sender, a fake update route, and a catalog the test publishes: its session,
 * restore generation, pages and trash list.
 */
async function device(pages: PageFrame[] = [page("p")]) {
  const root = makeTestTempDir("nibloft-access-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  // As sync/native.ts registers them: they keep a replica holding unsent rows or recovery text from deletion.
  manager.registerUnsentWork(pendingSyncWork);
  manager.registerUnsentWork(pendingDocumentEdits);
  const replica = await manager.open(identity);
  cleanup.push(() => replica.close().catch(() => undefined));
  let real = START;
  let mono = 1_000;
  const newId = () => uuid7(randomBytes(16), real);
  const server = new FakeServer(() => real);
  cleanup.push(async () => server.destroy());
  let seq = 1;
  let session = "session";
  let catalogGeneration = generation;
  async function publish(frames: PageFrame[], options: { trash?: string[]; session?: string; generation?: string; more?: boolean } = {}) {
    session = options.session ?? session;
    catalogGeneration = options.generation ?? catalogGeneration;
    const list = [
      {
        type: "sidebar",
        hidden: [],
        homePageId: null,
        inboxPageId: null,
        captureTargetPageId: null,
        trash: { pages: (options.trash ?? []).map(trashed), more: options.more ?? false },
      },
      space(),
      ...frames,
    ] as Catalog;
    seq++;
    await replaceCatalog(replica, session, { incarnation: catalogGeneration, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, real);
  }
  await publish(pages);
  const drafts = new DocumentDrafts(
    replica,
    () => true,
    newId,
    () => true,
    () => real,
    () => mono,
  );
  const requests: { pageId: string; generation: string; ids: string[] }[] = [];
  let lost = 0;
  let refuse: (pageId: string) => Error | undefined = () => undefined;
  let refresh = async () => {};
  const context: SendContext = {
    wire: {
      send: async (pageId, wireGeneration, updates, beforeSend) => {
        const guard = await beforeSend();
        const start = async () => {
          requests.push({ pageId, generation: wireGeneration, ids: updates.map(({ id }) => id) });
          const refusal = refuse(pageId);
          if (refusal) throw refusal;
          server.handle(pageId, wireGeneration, updates);
          if (lost > 0) {
            lost--;
            throw new ConnectionError("timeout", { delivery: "unknown" });
          }
        };
        await (guard ? guard(start) : start());
      },
      snapshot: async (pageId) => server.snapshot(pageId),
    },
    online: () => true,
    refresh: () => refresh(),
  };
  return {
    root,
    manager,
    replica,
    server,
    drafts,
    requests,
    newId,
    publish,
    session: () => session,
    generation: () => catalogGeneration,
    /** Queues an editor row typed into the page in the catalog's current session and generation. */
    type: (update: Uint8Array, typed: string, pageId = "p") => drafts.journal.queue({ pageId, session, generation: catalogGeneration, update, typed }),
    /** Lets time pass, then runs one sending pass. */
    async flush(ms = 61_000) {
      real += ms;
      mono += ms;
      await drafts.journal.settled();
      await drafts.sender.flush(context);
    },
    loseReplies: (count = 1) => {
      lost = count;
    },
    refuseWith: (value: typeof refuse) => {
      refuse = value;
    },
    onRefresh: (value: typeof refresh) => {
      refresh = value;
    },
    rows: (pageId = "p") => replica.readSnapshot((tx) => readPendingRows(tx, pageId)),
    recovered: (pageId = "p") => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
    head: async (pageId = "p") =>
      (await replica.read<{ blocked: string | null }>("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]))[0]?.blocked,
    sidebarRecovery: async () => (await readSidebarSnapshot(replica)).tree.documentRecovery ?? [],
  };
}
type Device = Awaited<ReturnType<typeof device>>;

/** Every row of the tables this slice writes, for comparing the state before and after a write. */
async function journalState(replica: Replica) {
  const dump = async (sql: string) =>
    (await replica.read(sql)).map((row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value])),
    );
  return {
    updates: await dump("SELECT * FROM document_updates ORDER BY sequence"),
    edits: await dump("SELECT * FROM document_edits ORDER BY operation_id"),
    heads: await dump("SELECT * FROM document_heads ORDER BY page_id"),
    detached: await dump("SELECT * FROM sync_detached_updates ORDER BY sequence"),
    trash: await dump("SELECT * FROM document_trash ORDER BY page_id"),
  };
}

/**
 * A history on page `p` a restore cuts short. The server applied `zero` (acknowledged) and `one` (reply lost) before
 * the backup it is restored from; a web edit after the backup is lost; this iPad then typed `two` (integrates into the
 * restored body), `three` (into the lost web paragraph, so it cannot integrate) and `four` (after it).
 */
async function restoredHistory(d: Device, options: { dependent?: boolean } = {}) {
  const server = author();
  const ipad = author();
  const web = author();
  d.server.web("p", server.append("base"));
  ipad.receive(server.state());
  const zero = ipad.append("zero");
  const one = ipad.append("one");
  const ids = {
    zero: await d.type(zero, "zero"),
    one: "",
    two: "",
    three: "",
    four: "",
  };
  await d.flush();
  ids.one = await d.type(one, "one");
  d.loseReplies();
  await d.flush();
  const backup = d.server.snapshot("p").update;
  web.receive(backup);
  const later = web.append("web");
  d.server.web("p", later);
  ipad.receive(later);
  const two = ipad.prepend("two");
  const three = ipad.extend(4, "three");
  const four = ipad.prepend("four");
  ids.two = await d.type(two, "two");
  if (options.dependent !== false) {
    ids.three = await d.type(three, "three");
    ids.four = await d.type(four, "\nfour");
  }
  await d.drafts.journal.settled();
  return { ids, backup, bytes: { zero, one, two, three, four } };
}

/** A page whose body holds text only the server-side author wrote, and an editor row that copies some of it. */
async function withServerText(d: Device, pageId = "p") {
  const server = author();
  const ipad = author();
  const base = server.append("alpha qzxserverword omega");
  d.server.web(pageId, base);
  ipad.receive(base);
  await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId, operationId: "server-body", bytes: base, origin: "remote" }));
  const split = ipad.split(0, 6);
  const typed = ipad.extend(0, "kvwipadword");
  const splitId = await d.type(split, "\n", pageId);
  const typedId = await d.type(typed, "kvwipadword", pageId);
  await d.drafts.journal.settled();
  return { split, typed, ids: [splitId, typedId] };
}

describe("reconciliation after a restore", () => {
  it("deletes rows the restored body holds, renumbers rows that add to it, and recovers from the first row that does not integrate", async () => {
    const d = await device();
    const { ids, backup, bytes } = await restoredHistory(d);
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "remote-row", bytes: bytes.zero, origin: "remote" });
      yield* tx.run(
        { table: "document_heads", key: "p" },
        `INSERT INTO document_heads(page_id, generation, sequence, revision, blocked) VALUES ('p', ?, '7', 'r', NULL)
         ON CONFLICT(page_id) DO UPDATE SET sequence = '7'`,
        [generation],
      );
    });
    const before = await d.rows();
    expect(before.map(({ operationId }) => operationId)).toEqual([ids.one, ids.two, ids.three, ids.four]);
    const minted: string[] = [];
    const result = await d.replica.write((tx) =>
      reconcileDocumentRows(tx, "p", backup, { session: "session", generation: RESTORED }, () => {
        const id = d.newId();
        minted.push(id);
        return id;
      }),
    );
    expect(result).toEqual({ renumbered: minted, contained: 1, recovered: 2 });
    const after = await d.rows();
    expect(after).toHaveLength(1);
    const [row] = after;
    const two = before.find(({ operationId }) => operationId === ids.two)!;
    expect(row).toMatchObject({ operationId: minted[0], sequence: two.sequence, session: "session", generation: RESTORED, dispatched: false, typed: "two" });
    expect(Buffer.from(row!.bytes).equals(Buffer.from(bytes.two))).toBe(true);
    expect(Object.values(ids)).not.toContain(minted[0]);
    expect(await d.recovered()).toBe("three\nfour");
    const state = await journalState(d.replica);
    expect(state.updates.map(({ operation_id }) => operation_id)).toEqual([minted[0]]);
    expect(state.edits.map(({ operation_id }) => operation_id)).toEqual([minted[0]]);
    expect(state.heads).toEqual([]);
    // The recovery update holds only the typed text, not the rows' bytes.
    expect(await scanReplica(d.replica, [bytes.three, bytes.four])).toEqual([]);
  });

  it("is one write: a write interrupted before its commit changes nothing, and a committed one survives a relaunch and is not repeated", async () => {
    const d = await device();
    const { backup } = await restoredHistory(d);
    const before = await journalState(d.replica);
    await expect(
      d.replica.write(function* (tx) {
        yield* reconcileDocumentRows(tx, "p", backup, { session: "session", generation: RESTORED }, d.newId);
        throw new Error("killed before the commit");
      }),
    ).rejects.toThrow("killed before the commit");
    expect(await journalState(d.replica)).toEqual(before);

    const result = await d.replica.write((tx) => reconcileDocumentRows(tx, "p", backup, { session: "session", generation: RESTORED }, d.newId));
    const committed = await journalState(d.replica);
    await d.replica.close();
    const reopened = await d.manager.open(identity);
    cleanup.push(() => reopened.close().catch(() => undefined));
    expect(await journalState(reopened)).toEqual(committed);
    expect(committed.updates.map(({ operation_id }) => operation_id)).toEqual(result!.renumbered);
    // Every row is of the target now: nothing to do, nothing changes.
    expect(await reopened.write((tx) => reconcileDocumentRows(tx, "p", backup, { session: "session", generation: RESTORED }, d.newId))).toBeUndefined();
    expect(await journalState(reopened)).toEqual(committed);
  });

  it("keeps the IDs of rows already of the target, and leaves a page with draft rows to the drafts", async () => {
    const d = await device([page("p"), page("q")]);
    const ipad = author();
    const stale = await d.type(ipad.append("stale"), "stale");
    await d.publish([page("p"), page("q")], { generation: RESTORED });
    const current = await d.type(ipad.append("current"), "current");
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "q", operationId: "draft-row", bytes: author().append("draft"), origin: "local" });
      yield* appendDocumentEdit(tx, { pageId: "q", operationId: "q-stale", session: "session", generation, update: author().append("q"), typed: "q" });
    });
    const renumbered = await d.replica.write((tx) =>
      reconcileDocumentRows(tx, "p", new Uint8Array([0, 0]), { session: "session", generation: RESTORED }, d.newId),
    );
    expect(renumbered?.renumbered).toHaveLength(1);
    expect((await d.rows()).map(({ operationId }) => operationId)).toEqual([renumbered!.renumbered[0], current]);
    expect(renumbered!.renumbered[0]).not.toBe(stale);
    const q = await journalState(d.replica);
    expect(
      await d.replica.write((tx) => reconcileDocumentRows(tx, "q", new Uint8Array([0, 0]), { session: "session", generation: RESTORED }, d.newId)),
    ).toBeUndefined();
    expect(await journalState(d.replica)).toEqual(q);
  });

  it("refuses a body that is itself incomplete and changes nothing", async () => {
    const d = await device();
    const { bytes } = await restoredHistory(d);
    const before = await journalState(d.replica);
    await expect(d.replica.write((tx) => reconcileDocumentRows(tx, "p", bytes.three, { session: "session", generation: RESTORED }, d.newId))).rejects.toThrow(
      "incomplete",
    );
    expect(await journalState(d.replica)).toEqual(before);
  });

  it("once the catalog shows the new generation, sends only the rows the restored body lacks, once, under new IDs", async () => {
    const d = await device();
    const { ids, backup } = await restoredHistory(d);
    d.server.restore("p", backup);
    d.server.restoreGeneration(RESTORED);
    await d.publish([page("p")], { generation: RESTORED });
    await d.flush();
    const restored = d.server.accepted.filter(({ generation: value }) => value === RESTORED);
    expect(restored).toHaveLength(1);
    expect(Object.values(ids)).not.toContain(restored[0]!.id);
    expect(d.requests.filter(({ generation: value }) => value === RESTORED).flatMap(({ ids: sent }) => sent)).toEqual([restored[0]!.id]);
    expect(await d.rows()).toEqual([]);
    expect(d.server.text("p")).toBe("<paragraph>two</paragraph><paragraph>base</paragraph><paragraph>zero</paragraph><paragraph>one</paragraph>");
    expect(await d.recovered()).toBe("three\nfour");
    expect(await d.drafts.read("p")).toEqual({ text: "three\nfour", issue: "dependencies", recovered: true });
    expect(await d.sidebarRecovery()).toEqual(["p"]);
  });

  it.each([
    ["places every row, without asking for a snapshot", false],
    ["cannot place some rows, and asks the server for its copy once before they become recovery text", true],
  ])("reconciles from the downloaded body of the new generation when it %s", async (_, dependent) => {
    const d = await device();
    const { backup } = await restoredHistory(d, { dependent });
    d.server.restore("p", backup);
    d.server.restoreGeneration(RESTORED);
    await d.publish([page("p")], { generation: RESTORED });
    await d.replica.write((tx) =>
      tx.run({ table: "download_pages", key: "p" }, "INSERT INTO download_pages(page_id, kind, generation, body) VALUES ('p', 'document', ?, ?)", [
        RESTORED,
        backup,
      ]),
    );
    const snapshot = vi.spyOn(d.server, "snapshot");
    await d.flush();
    expect(snapshot).toHaveBeenCalledTimes(dependent ? 1 : 0);
    expect(d.server.accepted.filter(({ generation: value }) => value === RESTORED)).toHaveLength(1);
    expect(await d.recovered()).toBe(dependent ? "three\nfour" : undefined);
  });

  it("places a row the downloaded body cannot, with the server's copy: the session received a web edit after the download", async () => {
    const d = await device();
    const web = author();
    const ipad = author();
    const base = web.append("base");
    d.server.web("p", base);
    ipad.receive(base);
    await d.type(ipad.append("one"), "one");
    await d.drafts.journal.settled();
    d.server.restoreGeneration(RESTORED);
    await d.publish([page("p")], { generation: RESTORED });
    await d.replica.write((tx) =>
      tx.run({ table: "download_pages", key: "p" }, "INSERT INTO download_pages(page_id, kind, generation, body) VALUES ('p', 'document', ?, ?)", [
        RESTORED,
        d.server.snapshot("p").update,
      ]),
    );
    // After the download, a web edit the reopened session receives, and a row typed into it.
    const later = web.append("web");
    d.server.web("p", later);
    ipad.receive(later);
    await d.type(ipad.extend("web", " typed"), " typed");
    await d.drafts.journal.settled();
    const snapshot = vi.spyOn(d.server, "snapshot");
    await d.flush();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(d.server.text("p")).toContain("<paragraph>web typed</paragraph>");
    expect(d.server.text("p")).toContain("<paragraph>one</paragraph>");
    expect(await d.recovered()).toBeUndefined();
    expect(await d.rows()).toEqual([]);
  });

  it("on mobile_generation_changed refreshes the catalog, then reconciles before sending anything again", async () => {
    const d = await device();
    const { ids, backup } = await restoredHistory(d, { dependent: false });
    d.server.restore("p", backup);
    d.server.restoreGeneration(RESTORED);
    d.onRefresh(() => d.publish([page("p")], { generation: RESTORED }));
    await d.flush();
    // The rows went out under the generation the catalog showed, and the server refused them.
    expect(d.requests.at(-1)).toEqual({ pageId: "p", generation, ids: [ids.one, ids.two] });
    expect(d.generation()).toBe(RESTORED);
    await d.flush();
    const restored = d.server.accepted.filter(({ generation: value }) => value === RESTORED);
    expect(restored).toHaveLength(1);
    expect(Object.values(ids)).not.toContain(restored[0]!.id);
    expect(d.requests.filter(({ generation: value }) => value === RESTORED).flatMap(({ ids: sent }) => sent)).toEqual([restored[0]!.id]);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    expect(d.server.text("p")).toBe("<paragraph>two</paragraph><paragraph>base</paragraph><paragraph>zero</paragraph><paragraph>one</paragraph>");
  });

  it("on mobile_generation_changed, rows merged before the refusal are placed or recovered as one row", async () => {
    const d = await device();
    const { ids, backup } = await restoredHistory(d);
    d.server.restore("p", backup);
    d.server.restoreGeneration(RESTORED);
    d.onRefresh(() => d.publish([page("p")], { generation: RESTORED }));
    await d.flush();
    // `two`, `three` and `four` were merged into one row before the request; it cannot integrate without the web edit.
    const refused = d.requests.at(-1)!;
    expect(refused.generation).toBe(generation);
    expect(refused.ids[0]).toBe(ids.one);
    expect(refused.ids).toHaveLength(2);
    await d.flush();
    expect(d.requests.filter(({ generation: value }) => value === RESTORED)).toEqual([]);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe("twothree\nfour");
  });

  it("reconciles a new catalog session after signing in again the same way", async () => {
    const d = await device();
    const { ids } = await restoredHistory(d);
    const sentBefore = d.requests.length;
    await d.publish([page("p")], { session: "session-2" });
    await d.flush();
    const sent = d.requests.slice(sentBefore).flatMap(({ ids: value }) => value);
    // `one` is in the server's body already; the rest integrate into it, get new IDs, merge and go once.
    expect(sent).toHaveLength(1);
    for (const id of sent) expect(Object.values(ids)).not.toContain(id);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    expect(d.server.text("p")).toBe(
      "<paragraph>four</paragraph><paragraph>two</paragraph><paragraph>base</paragraph><paragraph>zero</paragraph><paragraph>one</paragraph><paragraph>webthree</paragraph>",
    );
  });

  // Signing in again keeps the restore generation: what the server acknowledged in it is still there. Here `one` was
  // acknowledged after the body was downloaded, and ` two` was typed at its end and left unsent.
  it.each([
    ["a body downloaded before an acknowledged row", true],
    ["a snapshot, when nothing is downloaded", false],
  ])("after signing in again, measures rows against what the server acknowledged too, from %s", async (_, downloaded) => {
    const d = await device();
    const web = author();
    const ipad = author();
    const base = web.append("base");
    d.server.web("p", base);
    ipad.receive(base);
    if (downloaded) {
      await d.replica.write((tx) =>
        tx.run(
          { table: "download_pages", key: "p" },
          "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, 'v1', ?)",
          [generation, d.server.snapshot("p").update],
        ),
      );
    }
    await d.type(ipad.append("one"), "one");
    await d.flush();
    expect(d.server.text("p")).toBe("<paragraph>base</paragraph><paragraph>one</paragraph>");
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE acknowledged = 1")).toHaveLength(1);
    const two = await d.type(ipad.extend(1, " two"), " two");
    await d.drafts.journal.settled();
    await d.publish([page("p")], { session: "session-2" });
    const snapshot = vi.spyOn(d.server, "snapshot");
    const before = d.requests.length;
    await d.flush();
    expect(snapshot).toHaveBeenCalledTimes(downloaded ? 0 : 1);
    const sent = d.requests.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ids).not.toContain(two);
    expect(d.server.text("p")).toBe("<paragraph>base</paragraph><paragraph>one two</paragraph>");
    expect(await d.recovered()).toBeUndefined();
    expect(await d.rows()).toEqual([]);
    // The acknowledged rows stay, as the server's copy they are, until a body covers them.
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE acknowledged = 1")).toHaveLength(2);
  });

  it("after signing in again, takes a snapshot when the downloaded body and the acknowledged rows are no complete copy", async () => {
    const d = await device();
    const web = author();
    const ipad = author();
    const base = web.append("base");
    d.server.web("p", base);
    ipad.receive(base);
    await d.replica.write((tx) =>
      tx.run(
        { table: "download_pages", key: "p" },
        "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, 'v1', ?)",
        [generation, d.server.snapshot("p").update],
      ),
    );
    // A web paragraph the downloaded body lacks; the iPad saw it (from a snapshot) and typed into it.
    const later = web.append("web");
    d.server.web("p", later);
    ipad.receive(later);
    await d.type(ipad.extend(1, " one"), " one");
    await d.flush();
    await d.type(ipad.extend(1, " two"), " two");
    await d.drafts.journal.settled();
    await d.publish([page("p")], { session: "session-2" });
    const snapshot = vi.spyOn(d.server, "snapshot");
    await d.flush();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(d.server.text("p")).toBe("<paragraph>base</paragraph><paragraph>web one two</paragraph>");
    expect(await d.recovered()).toBeUndefined();
    expect(await d.rows()).toEqual([]);
  });

  it("after a restore, measures rows against the restored body alone, not rows the server acknowledged in the old generation", async () => {
    const d = await device();
    const ipad = author();
    const base = ipad.append("base");
    d.server.web("p", base);
    const restored = d.server.snapshot("p").update;
    await d.type(ipad.append("one"), "one");
    await d.flush();
    await d.type(ipad.extend(1, " two"), " two");
    await d.drafts.journal.settled();
    await d.publish([page("p")], { generation: RESTORED });
    // The catalog's purge deleted the acknowledged row with the old generation's body. Were one left, it would still
    // not count: the server took it in the old generation, and the body it was restored to lacks it.
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE acknowledged = 1")).toEqual([]);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "old-remote", bytes: ipad.state(), origin: "remote" }));
    const known = await d.replica.readSnapshot((tx) => knownServerState(tx, "p", restored, { generation: RESTORED }));
    expect(Buffer.from(known!).equals(Buffer.from(restored))).toBe(true);
    const result = await d.replica.write((tx) => reconcileDocumentRows(tx, "p", known!, { session: "session", generation: RESTORED }, d.newId));
    expect(result).toEqual({ renumbered: [], contained: 0, recovered: 1 });
    expect(await d.recovered()).toBe(" two");
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'p'")).toEqual([]);
  });

  it("recovers rows of the current generation that follow a row it cannot place: they were never dispatched", async () => {
    const d = await device();
    const web = author();
    const ipad = author();
    const base = web.append("base");
    ipad.receive(base);
    const lostWeb = web.append("lost web");
    ipad.receive(lostWeb);
    // Old generation: typed into the web paragraph the restored body lacks.
    await d.type(ipad.extend(1, " old"), " old");
    await d.drafts.journal.settled();
    await d.publish([page("p")], { generation: RESTORED });
    // Current generation: an independent paragraph, journaled after it.
    const current = await d.type(ipad.prepend("current"), "current");
    await d.drafts.journal.settled();
    const doc = new Doc();
    applyUpdate(doc, base);
    const result = await d.replica.write((tx) =>
      reconcileDocumentRows(tx, "p", encodeStateAsUpdate(doc), { session: "session", generation: RESTORED }, d.newId),
    );
    doc.destroy();
    expect(result).toEqual({ renumbered: [], contained: 0, recovered: 2 });
    expect((await d.rows()).map(({ operationId }) => operationId)).not.toContain(current);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" oldcurrent");
  });

  it("sends a row typed into a paragraph the restored body deleted: it integrates as deleted content, and nothing is recovered", async () => {
    const d = await device();
    const web = author();
    const ipad = author();
    const base = web.append("hello");
    d.server.web("p", base);
    ipad.receive(base);
    await d.type(ipad.extend(0, " world"), " world");
    await d.drafts.journal.settled();
    // On the web the paragraph is deleted before the backup the server is restored from.
    const deleter = new Doc();
    applyUpdate(deleter, d.server.snapshot("p").update);
    let deletion: Uint8Array | undefined;
    deleter.on("update", (update: Uint8Array) => (deletion = update));
    deleter.getXmlFragment("default").delete(0, 1);
    deleter.destroy();
    d.server.web("p", deletion!);
    d.server.restoreGeneration(RESTORED);
    await d.publish([page("p")], { generation: RESTORED });
    await d.flush();
    expect(d.server.accepted).toHaveLength(1);
    expect(d.server.text("p")).toBe("");
    expect(await d.recovered()).toBeUndefined();
  });
});

describe("access ends", () => {
  it("when the catalog removes the page, replaces editor rows by their typed text in the purge's write; draft and raw rows keep their bytes", async () => {
    const d = await device([page("p"), page("d")]);
    const { split, typed } = await withServerText(d);
    const raw = author().append("raw local row");
    const draft = author().append("draft row");
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "raw-row", bytes: raw, origin: "local" });
      yield* appendDocumentUpdate(tx, { pageId: "d", operationId: "draft-row", bytes: draft, origin: "local" });
    });
    const commits: string[][] = [];
    d.replica.subscribe(({ changes }) => commits.push([...new Set(changes.map(({ table }) => table))]));
    await d.publish([]);
    // One write: the catalog, the purge and the recovery text.
    const write = commits.find((tables) => tables.includes("sync_detached_updates"))!;
    expect(write).toEqual(expect.arrayContaining(["sync_catalog", "document_updates", "document_edits", "sync_detached_updates"]));
    expect(await d.recovered()).toBe("\nkvwipadword");
    const detached = await d.replica.read<{ page_id: string; operation_id: string; bytes: Uint8Array }>(
      "SELECT page_id, operation_id, bytes FROM sync_detached_updates ORDER BY page_id, operation_id",
    );
    expect(detached.map(({ page_id, operation_id }) => [page_id, operation_id])).toEqual([
      ["d", "draft-row"],
      ["p", "raw-row"],
      ["p", RECOVERED_TEXT],
    ]);
    expect(Buffer.from(detached[0]!.bytes).equals(Buffer.from(draft))).toBe(true);
    expect(Buffer.from(detached[1]!.bytes).equals(Buffer.from(raw))).toBe(true);
    expect(await journalState(d.replica)).toMatchObject({ updates: [], edits: [], heads: [], trash: [] });
    expect(await scanReplica(d.replica, ["qzxserverword", split, typed])).toEqual([]);
    expect(await scanReplica(d.replica, ["kvwipadword"])).toEqual(["sync_detached_updates.bytes"]);
    expect(await d.drafts.read("p")).toEqual({ text: "\nkvwipadword", issue: "gone", recovered: true });
    expect(await d.sidebarRecovery()).toContain("p");
  });

  it("joins the typed text of merged and dispatched rows in sequence order", async () => {
    const d = await device();
    const ipad = author();
    const first = await d.type(ipad.append("a"), "first ");
    await d.replica.write((tx) => markDispatched(tx, "p", [first]));
    await d.type(ipad.append("b"), "second ");
    await d.type(ipad.append("c"), "third\n");
    await d.type(ipad.append("d"), "fourth");
    await d.drafts.journal.settled();
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "p", d.newId))).toBe(1);
    const rows = await d.rows();
    expect(rows.map(({ typed }) => typed)).toEqual(["first ", "second third\nfourth"]);
    await d.publish([]);
    expect(await d.recovered()).toBe("first second third\nfourth");
    // Text recovered later for the same page follows, as a new paragraph.
    await d.publish([page("p")]);
    await d.type(ipad.append("e"), "later");
    await d.publish([]);
    expect(await d.recovered()).toBe("first second third\nfourth\nlater");
  });

  it("when the page stops being a Document, recovers the rows and removes the Document's body", async () => {
    const d = await device();
    const { split, typed } = await withServerText(d);
    await d.publish([{ ...page("p"), pageType: "whiteboard" }]);
    expect(await d.recovered()).toBe("\nkvwipadword");
    expect(await journalState(d.replica)).toMatchObject({ updates: [], edits: [], heads: [] });
    expect(await scanReplica(d.replica, ["qzxserverword", split, typed])).toEqual([]);
    expect(await d.drafts.read("p")).toEqual({ text: "\nkvwipadword", issue: "dependencies", recovered: true });
  });

  it("on 409 unsupported_page_type, recovers the rows and refreshes the catalog", async () => {
    const d = await device();
    const { split, typed } = await withServerText(d);
    let refreshed = 0;
    d.onRefresh(async () => {
      refreshed++;
      await d.publish([{ ...page("p"), pageType: "whiteboard" }]);
    });
    d.refuseWith(() => apiError(409, { error: "unsupported_page_type" }));
    await d.flush();
    expect(refreshed).toBe(1);
    expect(await d.recovered()).toBe("\nkvwipadword");
    expect(await d.rows()).toEqual([]);
    expect(await scanReplica(d.replica, ["qzxserverword", split, typed])).toEqual([]);
  });

  it("when the account's session ends for good, offers typed text only, in the replica and in the recovery export", async () => {
    const d = await device();
    const { split, typed } = await withServerText(d);
    await d.drafts.journal.settled();
    let intent: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(d.manager, identity, {
      load: async () => intent,
      save: async (value) => void (intent = value),
      remove: async () => void (intent = null),
    });
    // Before the scrub, the export offered ahead of an account deletion already holds only the typed text.
    let early = "";
    await recovery.exportBeforeDeletion(async (content) => {
      early = content;
      return true;
    }, String);
    expect(early).not.toContain(Buffer.from(split).toString("base64url"));
    expect(JSON.parse(early.slice(early.indexOf("{"))).documentUpdates).toEqual([
      { pageId: "p", operationId: "unsent-text", updateBase64url: expect.any(String) },
    ]);
    await recovery.begin("session_revoked", d.replica);
    expect(await recovery.finish()).toBe(false);
    expect(intent).toMatchObject({ phase: "choice", scrubbed: true });
    expect(await scanReplica(d.replica, ["qzxserverword", split, typed])).toEqual([]);
    expect(await d.recovered()).toBe("\nkvwipadword");
    let exported = "";
    await recovery.export(async (content) => {
      exported = content;
      return false;
    }, String);
    const data = JSON.parse(exported.slice(exported.indexOf("{"))) as { documentUpdates: { pageId: string; operationId: string; updateBase64url: string }[] };
    expect(data.documentUpdates.map(({ pageId, operationId }) => [pageId, operationId])).toEqual([["p", RECOVERED_TEXT]]);
    const bytes = Buffer.from(data.documentUpdates[0]!.updateBase64url, "base64url");
    expect(bytes.includes(Buffer.from("kvwipadword"))).toBe(true);
    for (const needle of ["qzxserverword", split, typed]) expect(bytes.includes(Buffer.from(needle))).toBe(false);
  });

  describe("the account recovery scrub, run again after a kill", () => {
    async function scrubbing() {
      const d = await device();
      await withServerText(d);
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
      return { d, store, journal };
    }
    async function exported(recovery: AccountRecovery) {
      let content = "";
      await recovery.export(async (value) => {
        content = value;
        return false;
      }, String);
      const data = JSON.parse(content.slice(content.indexOf("{"))) as { documentUpdates: { pageId: string; operationId: string; updateBase64url: string }[] };
      return data.documentUpdates.map(({ pageId, operationId, updateBase64url }) => ({
        pageId,
        operationId,
        typed: Buffer.from(updateBase64url, "base64url").includes(Buffer.from("kvwipadword")),
      }));
    }
    const offered = [{ pageId: "p", operationId: RECOVERED_TEXT, typed: true }];

    it("finishing twice keeps one recovery update, and exports it the same way twice", async () => {
      const { d, journal } = await scrubbing();
      const recovery = new AccountRecovery(d.manager, identity, journal);
      await recovery.begin("session_revoked", d.replica);
      await recovery.finish();
      await recovery.finish();
      expect(await d.recovered()).toBe("\nkvwipadword");
      expect(await exported(recovery)).toEqual(offered);
      expect(await exported(recovery)).toEqual(offered);
    });

    it("killed after the scrub committed and before the journal save, keeps the recovery text across the relaunch", async () => {
      const { d, store, journal } = await scrubbing();
      const recovery = new AccountRecovery(d.manager, identity, journal);
      await recovery.begin("session_revoked", d.replica);
      store.failSaveAfterScrub = true;
      await expect(recovery.finish()).rejects.toThrow("before the journal save");
      expect(store.intent?.scrubbed).toBeFalsy();
      await d.replica.close();
      const relaunched = new AccountRecovery(d.manager, identity, journal);
      await relaunched.finish();
      const reopened = await d.manager.open(identity);
      expect(await reopened.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = 'p'")).toEqual([{ operation_id: RECOVERED_TEXT }]);
      expect(await exported(relaunched)).toEqual(offered);
      expect(await scanReplica(reopened, ["qzxserverword"])).toEqual([]);
      await reopened.close();
    });

    it("killed inside its write, between the end of access and the purge, changes nothing and runs whole after the relaunch", async () => {
      const { d, journal } = await scrubbing();
      const recovery = new AccountRecovery(d.manager, identity, journal);
      await recovery.begin("session_revoked", d.replica);
      fault.purge = true;
      await expect(recovery.finish()).rejects.toThrow("before the purge");
      expect((await d.rows()).map(({ typed }) => typed)).toEqual(["\n", "kvwipadword"]);
      expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates")).toEqual([]);
      await d.replica.close();
      const relaunched = new AccountRecovery(d.manager, identity, journal);
      await relaunched.finish();
      const reopened = await d.manager.open(identity);
      expect(await reopened.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = 'p'")).toEqual([{ operation_id: RECOVERED_TEXT }]);
      expect(await exported(relaunched)).toEqual(offered);
      await reopened.close();
    });
  });

  it("tells an open editing session once, when its page stops being readable in its session and generation", async () => {
    const d = await device([page("p"), page("q")]);
    const ended = vi.fn();
    const other = vi.fn();
    const stop = d.drafts.watchAccess("p", { session: "session", generation }, ended);
    const stopOther = d.drafts.watchAccess("q", { session: "session", generation }, other);
    await d.publish([page("p"), page("q")]);
    await vi.waitFor(() => expect(d.replica.read("SELECT 1 FROM sync_catalog")).resolves.toHaveLength(1));
    expect(ended).not.toHaveBeenCalled();
    await d.publish([page("q")]);
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    await d.publish([page("q")], { generation: RESTORED });
    await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(1));
    await d.publish([page("p"), page("q")]);
    expect(ended).toHaveBeenCalledTimes(1);
    stop();
    stopOther();
  });

  it("Discard removes recovered text, and the page leaves the recovery list", async () => {
    const d = await device();
    await d.type(author().append("x"), "typed");
    await d.publish([]);
    expect(await d.sidebarRecovery()).toEqual(["p"]);
    await d.drafts.discard("p");
    expect(await d.recovered()).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
    expect(await d.drafts.read("p")).toBeUndefined();
  });
});

describe("the recovery export of a damaged replica", () => {
  /** A replica with an unsent draft row, opened with `migrations`, then damaged so that opening it fails. */
  async function damaged(migrations: typeof replicaMigrations, change?: (directory: string) => Promise<void>) {
    const root = makeTestTempDir("nibloft-salvage-");
    cleanup.push(() => removeTestTempDir(root));
    let broken = false;
    const driver: typeof nodeSql = {
      ...nodeSql,
      async open(directory) {
        const connection = await nodeSql.open(directory);
        return {
          ...connection,
          all: (sql, args) =>
            broken && sql === "PRAGMA quick_check(1)" ? Promise.reject(new Error("SQLITE_CORRUPT: damaged page")) : connection.all(sql, args),
        };
      },
    };
    const manager = new ReplicaManager(driver, nodeFiles(root), migrations);
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replica = await manager.open(identity);
    await replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "draft-row", bytes: author().append("typed"), origin: "local" }));
    await replica.close();
    const [key] = readdirSync(join(root, "accounts"));
    await change?.(join(root, "accounts", key!));
    broken = true;
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "corrupt" });
    let content = "";
    await new AccountRecovery(manager, identity, { load: async () => null, save: async () => undefined, remove: async () => undefined }).exportBeforeDeletion(
      async (value) => {
        content = value;
        return false;
      },
      String,
    );
    return JSON.parse(content.slice(content.indexOf("{"))) as { unreadable?: string[]; documentUpdates: { operationId: string }[] };
  }
  const journal = replicaMigrations.findIndex(({ id }) => id === 602);

  it("does not count the journal as unreadable when the replica's schema never had it", async () => {
    const data = await damaged(replicaMigrations.slice(0, journal));
    expect(data.unreadable ?? []).not.toContain("document_edits");
    expect(data.documentUpdates.map(({ operationId }) => operationId)).toEqual(["draft-row"]);
  });

  it("counts the journal as unreadable when the replica applied its migration and the table cannot be read", async () => {
    const data = await damaged(replicaMigrations, async (directory) => {
      const db = await nodeSql.open(directory);
      await db.exec("DROP TABLE document_edits");
      await db.close();
    });
    expect(data.unreadable).toContain("document_edits");
  });
});

describe("access ends: search", () => {
  /** Two pages whose downloaded bodies hold text only the server-side author wrote, both indexed for search. */
  async function indexedPages() {
    const d = await device([page("p"), page("q")]);
    for (const id of ["p", "q"]) {
      await withServerText(d, id);
      const body = d.server.snapshot(id).update;
      await d.replica.write((tx) => saveBody(tx, id, body));
    }
    expect((await searchReplica(d.replica, "qzxserverword")).map(({ locator }) => locator.pageId).sort()).toEqual(["p", "q"]);
    return d;
  }
  const entries = (d: Device) =>
    d.replica.read<{ page_id: string; source: string }>("SELECT page_id, source FROM replica_search_entries WHERE page_id IN ('p', 'q') ORDER BY page_id");

  it("deletes a revoked page's search entries in the write that ends access, and its words from the index right after", async () => {
    const d = await indexedPages();
    await d.publish([page("q")]);
    expect(await d.recovered("p")).toBe("\nkvwipadword");
    expect((await entries(d)).map(({ page_id }) => page_id)).toEqual(["q", "q"]);
    expect((await searchReplica(d.replica, "qzxserverword")).map(({ locator }) => locator.pageId)).toEqual(["q"]);
    await d.publish([]);
    // The index holds no secure-delete: the write removed the page's indexed row and left a delete marker, and its words
    // stay in older index segments until the removal worker rewrites the index (src/search/README.md).
    expect(await entries(d)).toEqual([]);
    expect(await searchReplica(d.replica, "qzxserverword")).toEqual([]);
    expect(await scanReplica(d.replica, ["qzxserverword"])).toEqual(["replica_search_data.block"]);
    // The sync engine runs it right after each catalog write (`finishFilePurges`), and at its start.
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["qzxserverword"])).toEqual([]);
  });

  it("when several pages are revoked at once, retires their entries in that write, finds none of them, and deletes them right after", async () => {
    const d = await indexedPages();
    await d.publish([]);
    expect(await d.recovered("p")).toBe("\nkvwipadword");
    expect(await d.recovered("q")).toBe("\nkvwipadword");
    // The write that ended access has committed. The entries' text is still there, retired, and so are the words in
    // older index segments: the write removed the pages' indexed rows, no query matches a retired entry, and a hit
    // needs the page in the catalog.
    const retired = await entries(d);
    expect(retired.length).toBeGreaterThan(0);
    expect(retired.every(({ source }) => source === "retired")).toBe(true);
    expect(await searchReplica(d.replica, "qzxserverword")).toEqual([]);
    expect((await scanReplica(d.replica, ["qzxserverword"])).sort()).toEqual([
      "replica_search_data.block",
      "replica_search_entries.original",
      "replica_search_entries.passage_text",
      "replica_search_entries.text",
    ]);
    // The sync engine runs this right after each catalog write (`finishFilePurges`), and at its start.
    await finishSearchPurges(d.replica);
    expect(await entries(d)).toEqual([]);
    expect(await scanReplica(d.replica, ["qzxserverword"])).toEqual([]);
  });
});

describe("trash", () => {
  it("keeps a trashed page's rows with their IDs, blocked as gone, and sends them with the same IDs once it is restored", async () => {
    const d = await device();
    const ipad = author();
    d.server.web("p", ipad.append("base"));
    const first = await d.type(ipad.append("one"), "one");
    const second = await d.type(ipad.append("two"), "two");
    await d.publish([], { trash: ["p"] });
    expect((await d.rows()).map(({ operationId }) => operationId)).toEqual([first, second]);
    expect(await d.head()).toBe("gone");
    expect(await d.recovered()).toBeUndefined();
    expect(await d.sidebarRecovery()).toEqual([]);
    d.server.access.set("p", "hidden");
    await d.flush();
    expect(d.requests).toEqual([]);
    d.server.access.delete("p");
    await d.publish([page("p")]);
    expect((await journalState(d.replica)).trash).toEqual([]);
    await d.flush();
    // The two rows were merged before their first request: the IDs sent are the journal's, and nothing was recovered.
    const sent = d.requests.flatMap(({ ids }) => ids);
    expect(sent).toHaveLength(1);
    expect(d.server.accepted.map(({ id }) => id)).toEqual(sent);
    expect(d.server.text("p")).toBe("<paragraph>base</paragraph><paragraph>one</paragraph><paragraph>two</paragraph>");
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
  });

  it("resends dispatched rows with the same IDs after a restore from the trash", async () => {
    const d = await device();
    const ipad = author();
    d.server.web("p", ipad.append("base"));
    const id = await d.type(ipad.append("one"), "one");
    d.loseReplies();
    await d.flush();
    await d.publish([], { trash: ["p"] });
    await d.publish([page("p")]);
    await d.flush();
    expect(d.requests.map(({ ids }) => ids)).toEqual([[id], [id]]);
    expect(d.server.accepted.map(({ id: value }) => value)).toEqual([id]);
    expect(await d.rows()).toEqual([]);
  });

  it("holds a child trashed with its parent, and ends access once the parent is deleted for good", async () => {
    const parent = page("t");
    const child = { ...page("c"), parentId: "t" };
    const d = await device([parent, child]);
    const { split, typed } = await withServerText(d, "c");
    await d.publish([], { trash: ["t"] });
    expect((await journalState(d.replica)).trash).toEqual([{ page_id: "c", root: "t" }]);
    expect(await d.head("c")).toBe("gone");
    expect(await d.recovered("c")).toBeUndefined();
    // Another page leaves the trash: the hold stays.
    await d.publish([], { trash: ["t", "other"] });
    expect((await d.rows("c")).length).toBe(2);
    await d.publish([], { trash: ["other"] });
    expect(await d.recovered("c")).toBe("\nkvwipadword");
    expect(await journalState(d.replica)).toMatchObject({ updates: [], edits: [], heads: [], trash: [] });
    expect(await scanReplica(d.replica, ["qzxserverword", split, typed])).toEqual([]);
  });

  it("treats a page the trash list does not show as removed", async () => {
    const d = await device();
    await d.type(author().append("x"), "typed");
    await d.publish([], { trash: ["someone-else"], more: true });
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe("typed");
  });

  it("keeps a trashed draft's rows in place and sends them when it is restored", async () => {
    const d = await device([]);
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.drafts.save(id, "Typed in Note");
    await d.publish([page(id)]);
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    const rows = (await d.rows(id)).map(({ operationId }) => operationId);
    expect(rows).toHaveLength(1);
    await d.publish([], { trash: [id] });
    expect((await d.rows(id)).map(({ operationId }) => operationId)).toEqual(rows);
    expect(await d.replica.read("SELECT 1 FROM sync_detached_updates")).toEqual([]);
    // While it is in the trash, its unsent text is offered in the recovery list, as a removed draft's always was.
    expect(await d.sidebarRecovery()).toEqual([id]);
    expect(await d.drafts.read(id)).toEqual({ text: "Typed in Note", issue: "forbidden" });
    await d.publish([page(id)]);
    expect(await d.sidebarRecovery()).toEqual([]);
    await d.flush();
    expect(d.server.accepted.map(({ id: value }) => value)).toEqual(rows);
    expect(d.server.text(id)).toContain("Typed in Note");
  });

  it("sends a page restored from the trash to another parent with the same IDs", async () => {
    const d = await device([page("t"), { ...page("p"), parentId: "t" }]);
    const ipad = author();
    d.server.web("p", ipad.append("base"));
    const id = await d.type(ipad.append("one"), "one");
    await d.publish([page("t")], { trash: ["p"] });
    expect((await d.rows()).map(({ operationId }) => operationId)).toEqual([id]);
    await d.publish([page("t"), { ...page("p"), parentId: null }]);
    await d.flush();
    expect(d.server.accepted.map(({ id: value }) => value)).toEqual([id]);
  });

  it("ends access for a page that returns from the trash no longer a Document, in the write that lists it", async () => {
    const d = await device();
    const ipad = author();
    d.server.web("p", ipad.append("base"));
    await d.type(ipad.append("one"), "one");
    await d.drafts.journal.settled();
    await d.publish([], { trash: ["p"] });
    expect(await d.head()).toBe("gone");
    // A restore from a backup in which the page is a whiteboard and not in the trash.
    d.server.restoreGeneration(RESTORED);
    await d.publish([{ ...page("p"), pageType: "whiteboard" }], { generation: RESTORED });
    expect(await d.recovered()).toBe("one");
    expect(await journalState(d.replica)).toMatchObject({ updates: [], edits: [], heads: [], trash: [] });
    expect(await d.sidebarRecovery()).toEqual(["p"]);
    await d.flush();
    expect(d.requests).toEqual([]);
  });
});
