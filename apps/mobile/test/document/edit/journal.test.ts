import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, ContentString, decodeUpdate, Doc, encodeStateAsUpdate, encodeStateVector, Item, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import {
  acknowledgeDocumentEdits,
  appendDocumentEdit,
  deleteOrphanedEdits,
  discardDocumentEdits,
  markDispatched,
  mergeUndispatched,
  prependDocumentEdit,
  readPendingRows,
  readRecords,
  renumberDocumentEdit,
} from "../../../src/document/edit/journal";
import { DocumentJournal } from "../../../src/document/edit/journal";
import { moveTypedToRecovery, readRecoveredText, recoverEditorRows, serverColumn } from "../../../src/document/edit/access";
import { namingUpdate } from "../../../src/document/edit/strict";
import {
  documentDraftBodyMigration,
  documentRecordMigration,
  documentRowSourceMigration,
  documentServerStateMigration,
} from "../../../src/document/edit/migration";
import { logScrubMigration } from "../../../src/storage/base/migrations";
import { searchLinkTitlesMigration } from "../../../src/search/migration";
import { databaseCopyMigration } from "../../../src/database/model/copyState";
import { rowKeysMigration } from "../../../src/database/model/rowKeys";
import { sectionFoldsMigration } from "../../../src/database/presentation/folds";
import { commentFilesMigration, commentUploadsMigration } from "../../../src/discussion/migration";
import { pageFilesMigration } from "../../../src/database/files/page/store";
import { pageLinkListsMigration } from "../../../src/pageLinks/store";
import { manyRowsMigration } from "../../../src/database/manyRows/command";
import { pageWatchingMigration } from "../../../src/notices/watching/store";
import { watchedViewsMigration } from "../../../src/notices/watching/views/store";
import { lastTabMigration } from "../../../src/database/presentation/lastTab";
import { rowActivityMigration } from "../../../src/database/model/rowActivityStore";
import { sectionViewsMigration } from "../../../src/database/model/sectionViewsStore";
import { relatedGroupsMigration } from "../../../src/database/model/relatedGroupsStore";
import { holdDocumentEdits } from "../../../src/policy/document-access";
import { DocumentSender, SESSION_REQUESTS, UPDATE_REFUSALS, type DraftPolicy, type DraftState, type SendContext } from "../../../src/document/edit/send";
import { DownloadFenced } from "../../../src/downloads/store";
import { appendDocumentUpdate, replaceLocalDocumentUpdates, type Replica, type Task, type WriteTransaction } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { replicaMigrations } from "../../../src/storage/migrations";
import { readCatalogState } from "../../../src/sync/catalog";
import { documentEditHoldMigration } from "../../../src/sync/migrations";
import { uuid7 } from "../../../src/sync/outbox";
import { teamDocumentDraftMigration, teamInkDraftMigration } from "../../../src/teams/recovery/migration";
import { catalog, generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer } from "./fake-server";
import { legacyDevice } from "./legacy-device";
import { untold } from "./record-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const cleanup: (() => Promise<unknown>)[] = [];
/** Editor pages only: no page here was created on the iPad. */
const noDrafts: DraftPolicy = {
  *read(tx, pageId): Task<DraftState | undefined> {
    // No row matches: the page has no draft.
    yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND 0", [pageId]);
    return undefined;
  },
  *block() {},
};
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const clock = 1_800_000_000_000;
const newId = () => uuid7(randomBytes(16), clock);

async function setup(pages = ["p", "q"]) {
  const root = makeTestTempDir("nibloft-journal-");
  cleanup.push(() => removeTestTempDir(root));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  cleanup.push(() => replica.close());
  await catalog(replica, [space(), ...pages.map((id) => page(id))]);
  return replica;
}

/** An editing document that hands out the update of each paragraph it appends. */
function editor() {
  const doc = new Doc();
  cleanup.push(async () => doc.destroy());
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  return {
    doc,
    edit(text: string) {
      const paragraph = new XmlElement("paragraph");
      paragraph.insert(0, [new XmlText(text)]);
      doc.getXmlFragment("default").push([paragraph]);
      return updates.pop()!;
    },
    /** The update of the last change made to `doc` directly. */
    take() {
      return updates.pop()!;
    },
  };
}

const entry = (update: Uint8Array, typed = "", other: Partial<{ pageId: string; session: string; generation: string }> = {}) => ({
  pageId: "p",
  session: "session",
  generation,
  update,
  typed,
  record: untold(typed),
  ...other,
});

const rows = (replica: Replica, pageId = "p") => replica.readSnapshot((tx) => readPendingRows(tx, pageId));

const originalRows = (replica: Replica) =>
  replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = 'p' AND origin = 'local' AND acknowledged = 0");

async function expectAccessHold(replica: Replica, original: Awaited<ReturnType<typeof originalRows>>) {
  expect(await replica.read("SELECT page_id, generation FROM document_edit_holds")).toEqual([{ page_id: "p", generation }]);
  expect(await rows(replica)).toEqual([]);
  expect(await replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBeUndefined();
  expect(await originalRows(replica)).toEqual(original);
}

async function append(replica: Replica, ...entries: ReturnType<typeof entry>[]) {
  const ids = entries.map(() => newId());
  await replica.write(function* (tx) {
    for (const [i, value] of entries.entries()) yield* appendDocumentEdit(tx, { ...value, operationId: ids[i]! });
  });
  return ids;
}

const text = (...updates: Uint8Array[]) => {
  const doc = new Doc();
  for (const update of updates) applyUpdate(doc, update);
  const result = doc.getXmlFragment("default").toString();
  doc.destroy();
  return result;
};

describe("journal queue", () => {
  it("makes a lowercase UUIDv7 at queue time, commits in call order and joins later calls into the next write", async () => {
    const replica = await setup();
    const drafts = new DocumentDrafts(replica, () => true, newId);
    const commits: string[][] = [];
    replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "document_edits")) commits.push(changes.map(({ table }) => table));
    });
    const e = editor();
    const queued = ["a", "b", "c"].map((name) => drafts.journal.queue(entry(e.edit(name), name)));
    const ids = await Promise.all(queued);
    expect(ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))).toBe(true);
    expect(commits).toHaveLength(2);
    expect((await rows(replica)).map(({ operationId, typed, dispatched, edit }) => [operationId, typed, dispatched, edit])).toEqual([
      [ids[0], "a", false, true],
      [ids[1], "b", false, true],
      [ids[2], "c", false, true],
    ]);
    await drafts.journal.settled();
  });

  it("rejects a failed write and every entry queued behind it, and settles", async () => {
    const replica = await setup();
    let available = true;
    const drafts = new DocumentDrafts(replica, () => available, newId);
    const e = editor();
    const first = drafts.journal.queue(entry(e.edit("kept")));
    available = false;
    const second = drafts.journal.queue(entry(e.edit("lost")));
    const third = drafts.journal.queue(entry(e.edit("lost too")));
    await expect(first).rejects.toBeInstanceOf(ConnectionError);
    await expect(second).rejects.toBeInstanceOf(ConnectionError);
    await expect(third).rejects.toBeInstanceOf(ConnectionError);
    await drafts.journal.settled();
    expect(await rows(replica)).toEqual([]);
  });

  describe("a read's group", () => {
    /** The journal with a read's group queued, typing of the page and of another page behind it, and writes that fail. */
    async function group(failures: (() => Error | undefined)[]) {
      const replica = await setup();
      const drafts = new DocumentDrafts(replica, () => true, newId);
      const e = editor();
      const [read, repair, typed, elsewhere] = [e.edit("read"), e.edit("repair"), e.edit("typed"), e.edit("elsewhere")];
      const writer = replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
      const write = writer.write.bind(writer);
      let writes = 0;
      writer.write = (...args: unknown[]) => {
        const failure = failures[writes++]?.();
        return failure ? Promise.reject(failure) : write(...args);
      };
      const queueRead = () =>
        drafts.journal.queueRead(
          "p",
          function* (tx) {
            yield* appendDocumentUpdate(tx, { pageId: "p", operationId: newId(), bytes: read, origin: "remote" });
            return true;
          },
          [entry(repair)],
          function* (tx) {
            // As the session admits it: while the page is in the catalog.
            return (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:p'")).length > 0;
          },
        );
      const stored = () =>
        replica.read<{ page_id: string; origin: string; bytes: Uint8Array }>("SELECT page_id, origin, bytes FROM document_updates ORDER BY sequence");
      return { drafts, queueRead, repair, read, typed, elsewhere, stored, writes: () => writes, e };
    }
    const disk = () => new Error("disk I/O error");
    const outcomes = async (...work: Promise<unknown>[]) => (await Promise.allSettled(work)).map(({ status }) => status);

    it("that fails is written once more, with every row queued behind it, in the same order", async () => {
      const { drafts, queueRead, repair, read, typed, elsewhere, stored, writes } = await group([disk]);
      const work = [queueRead(), drafts.journal.queue(entry(typed, "typed")), drafts.journal.queue(entry(elsewhere, "elsewhere", { pageId: "q" }))];
      expect(await outcomes(...work)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      expect(writes()).toBe(2);
      expect((await stored()).map(({ page_id, origin, bytes }) => [page_id, origin, Buffer.from(bytes)])).toEqual([
        ["p", "remote", Buffer.from(read)],
        ["p", "local", Buffer.from(repair)],
        ["p", "local", Buffer.from(typed)],
        ["q", "local", Buffer.from(elsewhere)],
      ]);
    });

    it("that fails twice is rejected with every row queued behind it, and the next group has its own second try", async () => {
      const { drafts, queueRead, typed, stored, writes } = await group([disk, disk, disk]);
      expect(await outcomes(queueRead(), drafts.journal.queue(entry(typed, "typed")))).toEqual(["rejected", "rejected"]);
      expect(writes()).toBe(2);
      expect(await stored()).toEqual([]);
      expect(await outcomes(queueRead())).toEqual(["fulfilled"]);
      expect(writes()).toBe(4);
    });

    it("queued behind typing whose write fails is written with it once more", async () => {
      // The typing's write leaves in the turn it is queued, before the read's group joins the queue.
      const { drafts, queueRead, read, repair, typed, stored, writes } = await group([disk]);
      const typing = drafts.journal.queue(entry(typed, "typed"));
      expect(await outcomes(typing, queueRead())).toEqual(["fulfilled", "fulfilled"]);
      expect(writes()).toBeGreaterThan(1);
      expect((await stored()).map(({ bytes }) => Buffer.from(bytes))).toEqual([typed, read, repair].map((bytes) => Buffer.from(bytes)));
    });

    it("has a second try of its own when the group before it needed one", async () => {
      let next: Promise<void> | undefined;
      // Queued as the second try of the first is written: the same run of the queue writes it next.
      const during = () => void (next = queueRead());
      const { queueRead, stored, writes } = await group([disk, () => during() as undefined, disk]);
      expect(await outcomes(queueRead())).toEqual(["fulfilled"]);
      expect(await outcomes(next!)).toEqual(["fulfilled"]);
      expect(writes()).toBe(4);
      expect(await stored()).toHaveLength(4);
    });

    it("is not written again when access ended, and typing alone never is", async () => {
      const ended = await group([() => new ConnectionError("cancelled")]);
      expect(await outcomes(ended.queueRead(), ended.drafts.journal.queue(entry(ended.typed, "typed")))).toEqual(["rejected", "rejected"]);
      expect(ended.writes()).toBe(1);
      const alone = await group([disk]);
      expect(await outcomes(alone.drafts.journal.queue(entry(alone.typed, "typed")))).toEqual(["rejected"]);
      expect(alone.writes()).toBe(1);
    });
  });

  describe("a newer body's group", () => {
    /**
     * The journal, and a body whose write stores a marker row (`body`), applies it, and stores the repair and what
     * follows it. `breaks`: per write, where it fails: before it begins, or as it commits. `during` runs in each write.
     */
    async function group(breaks: ("start" | "commit" | undefined)[] = [], during?: (write: number) => void) {
      const replica = await setup();
      let available = true;
      const drafts = new DocumentDrafts(replica, () => available, newId);
      const { journal } = drafts;
      const e = editor();
      const [body, repair, after] = [e.edit("body"), e.edit("repair"), e.edit("after")];
      const writer = replica as unknown as { write: <T>(work: (tx: WriteTransaction) => Task<T>) => Promise<T> };
      const write = writer.write.bind(writer);
      const seen = { writes: 0, applied: 0 };
      writer.write = async <T>(work: (tx: WriteTransaction) => Task<T>) => {
        const fails = breaks[seen.writes++];
        if (fails === "start") throw disk();
        return write(function* (tx) {
          during?.(seen.writes);
          const result = yield* work(tx);
          if (fails) throw disk();
          return result;
        });
      };
      const typing: Promise<unknown>[] = [];
      const type = (name: string) => {
        const queued = journal.queue(entry(e.edit(name), name));
        void queued.catch(() => undefined);
        typing.push(queued);
      };
      const row = function* (tx: WriteTransaction, bytes: Uint8Array): Task<void> {
        yield* appendDocumentUpdate(tx, { pageId: "p", operationId: newId(), bytes, origin: "remote" });
      };
      const queueBody = ({ store = () => true, apply, admits = true }: { store?: () => boolean; apply?: () => void; admits?: boolean } = {}) =>
        journal.queueBody(
          "p",
          {
            store: function* (tx) {
              if (!store()) return false;
              yield* row(tx, body);
              return true;
            },
            apply: () => {
              seen.applied++;
              apply?.();
              return [entry(repair)];
            },
            after: (tx) => row(tx, after),
          },
          function* (tx) {
            return (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:p'")).length > 0 && admits;
          },
        );
      /** The text of each row, in the order stored. */
      const stored = async () =>
        (await replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates ORDER BY sequence")).map(({ bytes }) =>
          decodeUpdate(bytes)
            .structs.flatMap((struct) => (struct instanceof Item && struct.content instanceof ContentString ? [struct.content.str] : []))
            .join(),
        );
      return { journal, seen, type, typing, queueBody, stored, close: () => void (available = false) };
    }
    const disk = () => new Error("disk I/O error");
    const outcomes = async (...work: Promise<unknown>[]) => (await Promise.allSettled(work)).map(({ status }) => status);

    it("is one write: the body, the rows released before it is applied, its repair and what follows; later rows come behind", async () => {
      const g = await group();
      g.type("waiting");
      expect(g.journal.pending("p")).toBe(true);
      expect(g.journal.pending("q")).toBe(false);
      expect(
        await outcomes(
          g.queueBody({
            store: () => {
              if (g.typing.length < 2) g.type("meanwhile");
              return true;
            },
            apply: () => g.type("typed on it"),
          }),
        ),
      ).toEqual(["fulfilled"]);
      expect(await outcomes(...g.typing)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      expect(await g.stored()).toEqual(["waiting", "body", "meanwhile", "repair", "after", "typed on it"]);
      expect(g.seen).toEqual({ writes: 3, applied: 1 });
      expect(g.journal.pending("p")).toBe(false);
    });

    it("is not kept out by typing that goes on: only the rows that waited first have a write ahead of it", async () => {
      const g = await group([], (write) => write < 5 && g.type(`during ${write}`));
      g.type("waiting");
      expect(await outcomes(g.queueBody())).toEqual(["fulfilled"]);
      expect(await outcomes(...g.typing)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      expect(await g.stored()).toEqual(["waiting", "during 1", "body", "during 2", "repair", "after"]);
    });

    it("lets rows that wait beside a second body go ahead in a write of their own", async () => {
      const g = await group();
      const second: Promise<unknown>[] = [];
      const first = g.queueBody({
        apply: () => {
          g.type("typed on it");
          second.push(g.queueBody());
        },
      });
      expect(await outcomes(first)).toEqual(["fulfilled"]);
      expect(await outcomes(...g.typing, ...second)).toEqual(["fulfilled", "fulfilled"]);
      expect(await g.stored()).toEqual(["body", "repair", "after", "typed on it", "body", "repair", "after"]);
      expect(g.seen).toEqual({ writes: 3, applied: 2 });
    });

    it("that fails before the page has applied it is refused alone, and the rows of its write are written again without it", async () => {
      const g = await group();
      const fails = g.queueBody({
        store: () => {
          g.type("meanwhile");
          return true;
        },
        apply: () => {
          throw disk();
        },
      });
      await expect(fails).rejects.toThrow("disk I/O error");
      expect(await outcomes(...g.typing)).toEqual(["fulfilled"]);
      expect(await g.stored()).toEqual(["meanwhile"]);
      // The next body has both of its tries.
      expect(await outcomes(g.queueBody())).toEqual(["fulfilled"]);
      expect(await g.stored()).toEqual(["meanwhile", "body", "repair", "after"]);
    });

    it("that fails after the page has applied it is written once more, applied once, with the rows released on top of it", async () => {
      const g = await group(["commit"]);
      expect(await outcomes(g.queueBody({ apply: () => g.type("typed on it") }))).toEqual(["fulfilled"]);
      expect(await outcomes(...g.typing)).toEqual(["fulfilled"]);
      expect(await g.stored()).toEqual(["body", "repair", "after", "typed on it"]);
      expect(g.seen).toEqual({ writes: 2, applied: 1 });
    });

    it("that fails twice is rejected with the rows on top of it, and the rows ahead of it are stored by a write of their own", async () => {
      const g = await group(["commit", undefined, "start"]);
      const work = g.queueBody({
        store: () => {
          if (!g.typing.length) g.type("meanwhile");
          return true;
        },
        apply: () => g.type("typed on it"),
      });
      expect(await outcomes(work)).toEqual(["rejected"]);
      expect(await outcomes(...g.typing)).toEqual(["fulfilled", "rejected"]);
      expect(await g.stored()).toEqual(["meanwhile"]);
      expect(g.seen).toEqual({ writes: 3, applied: 1 });
      expect(await outcomes(g.queueBody())).toEqual(["fulfilled"]);
    });

    it("that fails twice takes no row of another page with it: that row is stored by a write of its own", async () => {
      const g = await group(["commit", "commit"]);
      const other = editor();
      let typed: Promise<string> | undefined;
      const work = g.queueBody({
        apply: () => {
          typed = g.journal.queue({ ...entry(other.edit("on another page"), "on another page"), pageId: "q" });
          g.type("typed on it");
        },
      });
      expect(await outcomes(work)).toEqual(["rejected"]);
      expect(await outcomes(typed!, ...g.typing)).toEqual(["fulfilled", "rejected"]);
      expect(await g.stored()).toEqual(["on another page"]);
      expect(g.seen).toEqual({ writes: 3, applied: 1 });
    });

    it("that the queue leaves out, or refuses, concerns the body alone, before the page has applied it and after", async () => {
      const g = await group();
      expect(await outcomes(g.queueBody({ store: () => false }))).toEqual(["fulfilled"]);
      const refuse = () => {
        g.type("meanwhile");
        throw new DownloadFenced();
      };
      await expect(g.queueBody({ store: refuse })).rejects.toBeInstanceOf(DownloadFenced);
      expect(g.seen.applied).toBe(0);
      expect(await outcomes(...g.typing)).toEqual(["fulfilled"]);
      expect(await g.stored()).toEqual(["meanwhile"]);

      const again = await group(["commit"]);
      let tries = 0;
      const refused = again.queueBody({
        store: () => {
          if (tries++) throw new DownloadFenced();
          return true;
        },
        apply: () => again.type("typed on it"),
      });
      await expect(refused).rejects.toBeInstanceOf(DownloadFenced);
      expect(again.seen.applied).toBe(1);
      expect(await outcomes(...again.typing)).toEqual(["fulfilled"]);
      expect(await again.stored()).toEqual(["typed on it"]);
    });

    it("is refused where its rows are, and written no more once access ended", async () => {
      const g = await group();
      await expect(g.queueBody({ admits: false })).rejects.toMatchObject({ code: "forbidden" });
      expect(g.seen.applied).toBe(0);
      const ended = await group();
      const work = ended.queueBody({ apply: ended.close });
      ended.type("typed");
      await expect(work).rejects.toBeInstanceOf(ConnectionError);
      expect(await outcomes(...ended.typing)).toEqual(["rejected"]);
      expect(await ended.stored()).toEqual([]);
      expect(ended.seen.writes).toBe(1);
    });
  });

  it("sends 2 seconds after the last edit, and at most 10 seconds after the oldest unsent edit", async () => {
    const replica = await setup();
    let now = 0;
    const journal = new DocumentJournal(replica, { newId, written: (pages) => sender.edited(pages) });
    const sender = new DocumentSender(replica, { available: () => true, supported: () => true, newId, policy: noDrafts, now: () => now, monotonic: () => now });
    const sent: number[] = [];
    const context: SendContext = {
      wire: {
        send: async (_id, _generation, _updates, beforeSend) => {
          const guard = await beforeSend();
          const start = async () => void sent.push(now);
          await (guard ? guard(start) : start());
        },
      },
      online: () => true,
    };
    const timers = new Set<{ run: () => void; at: number }>();
    sender.attach(context, {
      setTimeout: (run, ms) => {
        const timer = { run, at: now + ms };
        timers.add(timer);
        return timer;
      },
      clearTimeout: (handle) => timers.delete(handle as never),
    });
    const advance = async (to: number) => {
      for (;;) {
        const [next] = [...timers].filter(({ at }) => at <= to).sort((a, b) => a.at - b.at);
        if (!next) break;
        timers.delete(next);
        now = Math.max(now, next.at);
        next.run();
        await sender.settled();
      }
      now = to;
    };
    const e = editor();
    for (let at = 0; at <= 9_500; at += 1_900) {
      await advance(at);
      await journal.queue(entry(e.edit(`at ${at}`)));
    }
    await advance(9_999);
    expect(sent).toEqual([]);
    await advance(10_000);
    expect(sent).toEqual([10_000]);
    await advance(12_000);
    await journal.queue(entry(e.edit("later")));
    await advance(13_999);
    expect(sent).toEqual([10_000]);
    await advance(14_000);
    expect(sent).toEqual([10_000, 14_000]);
    expect(await rows(replica)).toEqual([]);
  });
});

describe("merging", () => {
  it("merges the undispatched rows after the last dispatched row into one row at the first row's sequence", async () => {
    const replica = await setup();
    const e = editor();
    const [dispatched, ...later] = await append(replica, entry(e.edit("sent"), "s"), entry(e.edit("one"), "1"), entry(e.edit("two"), "2"));
    await replica.write((tx) => markDispatched(tx, "p", [dispatched!]));
    const before = await rows(replica);
    const id = newId();
    expect(await replica.write((tx) => mergeUndispatched(tx, "p", () => id))).toBe(1);
    const after = await rows(replica);
    expect(after.map(({ operationId, sequence, typed, dispatched }) => [operationId, sequence, typed, dispatched])).toEqual([
      [dispatched, before[0]!.sequence, "s", true],
      [id, before[1]!.sequence, "12", false],
    ]);
    expect(after[0]!.bytes).toEqual(before[0]!.bytes);
    expect(text(...after.map(({ bytes }) => bytes))).toBe(text(...before.map(({ bytes }) => bytes)));
    expect(await replica.read("SELECT operation_id FROM document_edits WHERE operation_id IN (?, ?)", later)).toEqual([]);
  });

  it("never merges a dispatched row, a draft row, a row before the last dispatched row, or rows of another session", async () => {
    const replica = await setup();
    const e = editor();
    const [early, sent] = await append(replica, entry(e.edit("repair")), entry(e.edit("sent")));
    await replica.write((tx) => markDispatched(tx, "p", [sent!]));
    // A draft row between editor rows ends a run.
    const [a] = await append(replica, entry(e.edit("a")));
    const draft = newId();
    await replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: draft, bytes: e.edit("draft"), origin: "local" }));
    const [b] = await append(replica, entry(e.edit("b")), entry(e.edit("old session"), "", { session: "previous" }));
    const before = (await rows(replica)).map(({ operationId }) => operationId);
    expect(await replica.write((tx) => mergeUndispatched(tx, "p", newId))).toBe(0);
    expect((await rows(replica)).map(({ operationId }) => operationId)).toEqual(before);
    expect(before.slice(0, 4)).toEqual([early, sent, a, draft]);
    expect(before[4]).toBe(b);
  });

  it("keeps each merged row within the limit", async () => {
    const replica = await setup();
    const e = editor();
    const big = (name: string) => e.edit(name + randomBytes(30_000).toString("hex"));
    await append(replica, entry(big("a")), entry(big("b")), entry(big("c")), entry(big("d")), entry(big("e")));
    expect(await replica.write((tx) => mergeUndispatched(tx, "p", newId, 128 * 1024))).toBe(2);
    const merged = await rows(replica);
    expect(merged).toHaveLength(3);
    expect(merged.every(({ bytes }) => bytes.length <= 128 * 1024)).toBe(true);
    expect(text(...merged.map(({ bytes }) => bytes))).toBe(e.doc.getXmlFragment("default").toString());
  });

  it("never merges a row it is told to keep, and merges the rows on either side of it only among themselves", async () => {
    const replica = await setup();
    const e = editor();
    // A row with deletions only between two rows of one client is merged with them, unless it is kept: the sender keeps
    // the naming row a round ends at, and the last row of a fallback.
    const naming = namingUpdate([{ client: e.doc.clientID, clock: 0, len: 1 }]);
    const [first, second, kept, third, fourth] = await append(
      replica,
      entry(e.edit("one"), "one"),
      entry(e.edit("two"), "two"),
      entry(naming),
      entry(e.edit("three"), "three"),
      entry(e.edit("four"), "four"),
    );
    const merged = [newId(), newId()];
    expect(await replica.write((tx) => mergeUndispatched(tx, "p", () => merged.shift()!, undefined, new Set([kept!])))).toBe(2);
    const after = await rows(replica);
    expect(after.map(({ typed }) => typed)).toEqual(["onetwo", "", "threefour"]);
    expect(after[1]!.operationId).toBe(kept);
    expect(after.map(({ operationId }) => operationId)).not.toContain(first);
    expect(after.map(({ operationId }) => operationId)).not.toContain(second);
    expect(after.map(({ operationId }) => operationId)).not.toContain(third);
    expect(after.map(({ operationId }) => operationId)).not.toContain(fourth);
    // Without it, all five are one row.
    const replica2 = await setup();
    const f = editor();
    await append(
      replica2,
      entry(f.edit("one")),
      entry(f.edit("two")),
      entry(namingUpdate([{ client: f.doc.clientID, clock: 0, len: 1 }])),
      entry(f.edit("three")),
    );
    expect(await replica2.write((tx) => mergeUndispatched(tx, "p", newId))).toBe(1);
    expect(await rows(replica2)).toHaveLength(1);
  });

  it("refuses to replace rows that are no longer adjacent pending rows", async () => {
    const replica = await setup();
    const e = editor();
    const [a, b, c] = await append(replica, entry(e.edit("a")), entry(e.edit("b")), entry(e.edit("c")));
    const replace = (ids: string[]) =>
      replica.write((tx) => replaceLocalDocumentUpdates(tx, "p", ids, { operationId: newId(), bytes: Uint8Array.of(0, 0), written: null }));
    await expect(replace([a!, c!])).rejects.toThrow("no longer adjacent");
    await replica.write((tx) => acknowledgeDocumentEdits(tx, "p", [a!]));
    await expect(replace([a!, b!])).rejects.toThrow("no longer adjacent");
    expect((await rows(replica)).map(({ operationId }) => operationId)).toEqual([b, c]);
  });
});

describe("text a strict round moves into the recovery text", () => {
  it("is kept as it was, a line break at its start included, after the text recovered before", async () => {
    const replica = await setup();
    const [row] = await append(replica, entry(editor().edit("x"), "\nthree"));
    await replica.write((tx) => moveTypedToRecovery(tx, "p", new Map([[row!, { text: "", record: untold() }]]), "\nthree"));
    expect(await replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("\nthree");
    await replica.write((tx) => moveTypedToRecovery(tx, "p", new Map(), "\nfour"));
    expect(await replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("\nthree\n\nfour");
    expect((await rows(replica)).map(({ typed }) => typed)).toEqual([""]);
  });

  const personal = (replica: Replica) => replica.read("SELECT personal_recovery FROM sync_detached_updates WHERE page_id = 'p'");

  it("is personal only when the caller knows it, however exact it is, and never again once any of it was not", async () => {
    // A shared space: nothing in the catalog says it is the account's own.
    const replica = await setup();
    await replica.write((tx) => moveTypedToRecovery(tx, "p", new Map(), "\nunknown"));
    expect(await personal(replica)).toEqual([{ personal_recovery: 0 }]);
    await replica.write((tx) => moveTypedToRecovery(tx, "p", new Map(), "\nknown", { personal: true }));
    expect(await personal(replica)).toEqual([{ personal_recovery: 0 }]);
    const other = await setup();
    await other.write((tx) => moveTypedToRecovery(tx, "p", new Map(), "\nknown", { personal: true }));
    expect(await personal(other)).toEqual([{ personal_recovery: 1 }]);
    expect(await other.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("\nknown");
  });

  it("known to be personal does not make recovered rows exact: line breaks at their start are dropped", async () => {
    const replica = await setup();
    await append(replica, entry(editor().edit("x"), "\nthree"));
    await replica.write((tx) => recoverEditorRows(tx, "p", undefined, true));
    expect(await replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("three");
    expect(await personal(replica)).toEqual([{ personal_recovery: 1 }]);
  });

  it("is not moved under an access hold: the rows keep their typing and the text recovered before stays", async () => {
    const replica = await setup();
    const [row] = await append(replica, entry(editor().edit("x"), "three"));
    await replica.write((tx) => moveTypedToRecovery(tx, "p", new Map(), "earlier"));
    const stored = () =>
      replica.read(
        "SELECT e.typed, u.written, x.bytes FROM document_edits e JOIN document_updates u USING (page_id, operation_id) JOIN sync_detached_updates x USING (page_id)",
      );
    const before = await stored();
    await replica.write((tx) => holdDocumentEdits(tx, { pageId: "p" }, generation));
    await expect(
      replica.write((tx) => moveTypedToRecovery(tx, "p", new Map([[row!, { text: "", record: untold() }]]), "three", { personal: true })),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored()).toEqual(before);
    expect(before).toMatchObject([{ typed: "three", written: expect.any(Uint8Array) }]);
    expect(await replica.readSnapshot((tx) => readRecords(tx, "p"))).toEqual([]);
  });
});

describe("journal rows", () => {
  it("renumbers a pending row in both tables and refuses once it is acknowledged", async () => {
    const replica = await setup();
    const e = editor();
    const [id] = await append(replica, entry(e.edit("a"), "typed"));
    await replica.write((tx) => markDispatched(tx, "p", [id!]));
    const [before] = await rows(replica);
    const next = newId();
    await replica.write((tx) => renumberDocumentEdit(tx, "p", id!, next));
    expect(await rows(replica)).toEqual([{ ...before, operationId: next }]);
    await replica.write((tx) => acknowledgeDocumentEdits(tx, "p", [next]));
    await expect(replica.write((tx) => renumberDocumentEdit(tx, "p", next, newId()))).rejects.toThrow("no longer pending");
    expect(await replica.read("SELECT acknowledged FROM document_updates WHERE operation_id = ?", [next])).toEqual([{ acknowledged: 1 }]);
    expect(await replica.read("SELECT * FROM document_edits")).toEqual([]);
  });

  it("puts a repair row ahead of the pending rows, which keep their IDs, bytes and order", async () => {
    const replica = await setup();
    const e = editor();
    const repair = e.edit("repair");
    await append(replica, entry(e.edit("a")), entry(e.edit("b")));
    await replica.write((tx) => markDispatched(tx, "p", [newId()]));
    const before = await rows(replica);
    const id = newId();
    await replica.write((tx) => prependDocumentEdit(tx, { ...entry(repair, ""), operationId: id }));
    const after = await rows(replica);
    expect(after.map(({ operationId }) => operationId)).toEqual([id, ...before.map(({ operationId }) => operationId)]);
    expect(after.slice(1).map(({ bytes }) => bytes)).toEqual(before.map(({ bytes }) => bytes));
  });

  it("marks a repair row and a lost-state row as server state, keeps the mark across renumbering, and never merges such a row", async () => {
    const replica = await setup();
    const e = editor();
    const [typedFirst] = await append(replica, entry(e.edit("a"), "a"));
    // What the server lost, journaled by the session, between rows the person typed.
    const lost = newId();
    await replica.write((tx) => appendDocumentEdit(tx, { ...entry(e.edit("lost"), ""), server: true, operationId: lost }));
    await append(replica, entry(e.edit("b"), "b"), entry(e.edit("c"), "c"));
    const repair = newId();
    await replica.write((tx) => prependDocumentEdit(tx, { ...entry(e.edit("repair"), ""), operationId: repair }));
    const marks = async () => (await rows(replica)).map(({ operationId, server, typed }) => [operationId, server, typed]);
    expect((await marks()).filter(([, server]) => server).map(([id]) => id)).toEqual([repair, lost]);
    // The run before the lost-state row has one row; the two after it merge; the marked rows stay as they are.
    const merged = newId();
    expect(await replica.write((tx) => mergeUndispatched(tx, "p", () => merged))).toBe(1);
    expect(await marks()).toEqual([
      [repair, true, ""],
      [typedFirst, false, "a"],
      [lost, true, ""],
      [merged, false, "bc"],
    ]);
    const next = newId();
    await replica.write((tx) => renumberDocumentEdit(tx, "p", lost, next));
    expect((await rows(replica)).find(({ operationId }) => operationId === next)?.server).toBe(true);
    expect(await replica.read("SELECT operation_id, server FROM document_edits WHERE server = 1 ORDER BY operation_id")).toEqual(
      [repair, next].sort().map((operation_id) => ({ operation_id, server: 1 })),
    );
  });

  it("reads rows on a replica opened before the mark's migration, and they stay unmarked after it", async () => {
    const before = replicaMigrations.slice(0, replicaMigrations.indexOf(documentServerStateMigration));
    // The full ordered upgrade must preserve existing editor rows and leave their server marks unset.
    expect(replicaMigrations.slice(before.length)).toEqual([
      documentServerStateMigration,
      documentRowSourceMigration,
      logScrubMigration,
      documentDraftBodyMigration,
      teamInkDraftMigration,
      documentEditHoldMigration,
      teamDocumentDraftMigration,
      documentRecordMigration,
      searchLinkTitlesMigration,
      databaseCopyMigration,
      rowKeysMigration,
      sectionFoldsMigration,
      relatedGroupsMigration,
      lastTabMigration,
      rowActivityMigration,
      sectionViewsMigration,
      pageFilesMigration,
      pageWatchingMigration,
      watchedViewsMigration,
      commentFilesMigration,
      commentUploadsMigration,
      pageLinkListsMigration,
      manyRowsMigration,
    ]);
    const device = await legacyDevice(before);
    const e = editor();
    const [repair, lost, typed] = [newId(), newId(), newId()];
    await device.replica.write(function* (tx) {
      expect(yield* serverColumn(tx)).toBe(false);
      // As the build of that time wrote them: with neither the mark nor a record.
      for (const { operationId, update, typed: value } of [
        { ...entry(e.edit("repair"), ""), operationId: repair },
        { ...entry(e.edit("lost"), ""), operationId: lost },
        { ...entry(e.edit("a"), "a"), operationId: typed },
      ]) {
        yield* appendDocumentUpdate(tx, { pageId: "p", operationId, bytes: update, origin: "local" });
        yield* tx.run(
          { table: "document_edits", key: "p" },
          "INSERT INTO document_edits(operation_id, page_id, session, generation, typed) VALUES (?, 'p', 'session', ?, ?)",
          [operationId, generation, value],
        );
      }
    });
    const marks = async () => (await rows(device.replica)).map(({ operationId, server, typed }) => [operationId, server, typed]);
    const unmarked = [
      [repair, false, ""],
      [lost, false, ""],
      [typed, false, "a"],
    ];
    expect(await marks()).toEqual(unmarked);
    await device.upgrade();
    expect(await device.replica.read("SELECT operation_id FROM document_edits WHERE server = 1")).toEqual([]);
    expect(await marks()).toEqual(unmarked);
    expect((await device.replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record)).toEqual([undefined, undefined, undefined]);
    // After the upgrade a new row is marked and merging leaves it alone; the unmarked rows from before merge as typing.
    const next = newId();
    await device.replica.write((tx) => appendDocumentEdit(tx, { ...entry(e.edit("lost again"), ""), server: true, operationId: next }));
    expect(await device.replica.write((tx) => mergeUndispatched(tx, "p", newId))).toBe(1);
    expect((await marks()).filter(([, server]) => server).map(([id]) => id)).toEqual([next]);
  });

  it("deletes journal rows whose update another feature removed, with their typed text", async () => {
    const replica = await setup();
    const e = editor();
    await append(replica, entry(e.edit("a"), "secret"), entry(e.edit("b"), "kept", { pageId: "q" }));
    const { storageTransaction } = await import("../../../src/storage/transaction");
    await replica.write((tx) =>
      storageTransaction(tx).runInternal({ table: "document_updates", key: "p" }, "DELETE FROM document_updates WHERE page_id = 'p'"),
    );
    await replica.write((tx) => deleteOrphanedEdits(tx));
    expect(await replica.read("SELECT page_id, typed FROM document_edits")).toEqual([{ page_id: "q", typed: "kept" }]);
  });
});

// Each editing build is a Yjs client, and a row of one build can be placed without another's: rows of two clients are
// never merged. A row of deletions only (no items, so no client) between two rows of one client is that build's.
it("merges one client's rows with deletions, deletions of server items and formatting into one equivalent row, and keeps another client's apart", async () => {
  const replica = await setup(["p"]);
  // The server body: two paragraphs.
  const server = new Doc();
  for (const value of ["Alpha server text", "Beta server text"]) {
    const paragraph = new XmlElement("paragraph");
    paragraph.insert(0, [new XmlText(value)]);
    server.getXmlFragment("default").push([paragraph]);
  }
  const base = encodeStateAsUpdate(server);
  server.destroy();
  const updates: Uint8Array[] = [];
  const session = (doc: Doc) => doc.on("update", (update: Uint8Array, origin: unknown) => origin !== "load" && updates.push(update));
  const one = new Doc();
  applyUpdate(one, base, "load");
  session(one);
  const first = one.getXmlFragment("default");
  const fresh = new XmlElement("paragraph");
  fresh.insert(0, [new XmlText("inserted then partly deleted")]);
  first.push([fresh]);
  // Deletes items of the row before.
  (fresh.get(0) as XmlText).delete(0, 9);
  // Deletes server items.
  ((first.get(0) as XmlElement).get(0) as XmlText).delete(0, 6);
  // Formatting: on a paragraph the second session deletes, and on one that stays.
  ((first.get(1) as XmlElement).get(0) as XmlText).format(0, 4, { bold: true });
  ((first.get(0) as XmlElement).get(0) as XmlText).format(0, 6, { italic: true });
  // A relaunch: a second editing document with a new client ID, rebuilt from the body and the rows.
  const two = new Doc();
  applyUpdate(two, base, "load");
  for (const update of updates) applyUpdate(two, update, "load");
  session(two);
  const second = two.getXmlFragment("default");
  // Deletes a whole server paragraph, then types into the first session's paragraph.
  second.delete(1, 1);
  ((second.get(1) as XmlElement).get(0) as XmlText).insert(0, "again ");
  one.destroy();
  two.destroy();
  expect(updates).toHaveLength(7);
  await append(replica, ...updates.map((update, i) => entry(update, `r${i}`)));
  expect(await replica.write((tx) => mergeUndispatched(tx, "p", newId))).toBe(1);
  const merged = await rows(replica);
  // The first build's five rows, its deletions between them included; the second build's deletion, which could be
  // either build's, and its typing.
  expect(merged.map(({ typed }) => typed)).toEqual(["r0r1r2r3r4", "r5", "r6"]);
  const state = (list: Uint8Array[]) => {
    const doc = new Doc();
    applyUpdate(doc, base);
    for (const update of list) applyUpdate(doc, update);
    const result = {
      xml: doc.getXmlFragment("default").toString(),
      vector: encodeStateVector(doc),
      pending: !!(doc.store.pendingStructs || doc.store.pendingDs),
    };
    doc.destroy();
    return result;
  };
  const expected = state(updates);
  expect(state(merged.map(({ bytes }) => bytes))).toEqual(expected);
  expect(expected.pending).toBe(false);
  expect(expected.xml).toContain("<italic>");
  expect(expected.xml).not.toContain("Beta");
});

// Bytes that are not a Yjs update name no client, so nothing says they belong to one build: they are merged with
// nothing, and the merge does not fail on them inside the sender's write.
it("merges no row whose bytes it cannot read, and leaves those rows as they are", async () => {
  const replica = await setup(["p"]);
  const unreadable = () => new Uint8Array([0xff, 0xff, 0xff, 0xff]);
  await append(replica, entry(unreadable(), "x0"), entry(unreadable(), "x1"));
  expect(await replica.write((tx) => mergeUndispatched(tx, "p", newId))).toBe(0);
  expect((await rows(replica)).map(({ typed, bytes }) => [typed, [...bytes]])).toEqual([
    ["x0", [0xff, 0xff, 0xff, 0xff]],
    ["x1", [0xff, 0xff, 0xff, 0xff]],
  ]);
});

// Every order of up to four rows of three editing builds A, B and C, each row typing (`A`) or deleting only (`dA`),
// builds in sequence order, with up to two rows in between that are not merged: a remote row (`N`) or one whose bytes
// cannot be read (`U`). No merged row holds rows of two builds: a deletion-only row between rows of two builds could
// be either build's, and merged with one of them it would share its fate (the third review's R3 table).
it("never merges rows of two editing builds, whatever the order of their typing, deletions and other rows", async () => {
  const symbols = ["A", "dA", "B", "dB", "C", "dC", "N", "U"];
  const buildOf = (symbol: string) => (symbol === "N" || symbol === "U" ? undefined : symbol.slice(-1));
  const orders: string[][] = [];
  const visit = (order: string[]) => {
    const builds = order.map(buildOf).filter((build) => build !== undefined);
    if (builds.join("") !== [...builds].sort().join("") || order.filter((symbol) => !buildOf(symbol)).length > 2) return;
    if (order.length) orders.push(order);
    if (order.length < 4) for (const symbol of symbols) visit([...order, symbol]);
  };
  visit([]);
  expect(orders).toHaveLength(1_812);
  const pages = orders.map((_, i) => `p${i}`);
  const replica = await setup(pages);
  const builds = { A: editor(), B: editor(), C: editor() };
  const deletion = (build: keyof typeof builds) => {
    const e = builds[build];
    e.edit("gone");
    const fragment = e.doc.getXmlFragment("default");
    fragment.delete(fragment.length - 1, 1);
    return e.take();
  };
  await replica.write(function* (tx) {
    for (const [i, order] of orders.entries()) {
      for (const [j, symbol] of order.entries()) {
        const pageId = pages[i]!;
        if (symbol === "N") {
          yield* appendDocumentUpdate(tx, { pageId, operationId: newId(), bytes: builds.A.edit("remote"), origin: "remote" });
          continue;
        }
        const build = buildOf(symbol) as keyof typeof builds | undefined;
        const update = !build ? new Uint8Array([0xff, 0xff, 0xff, 0xff]) : symbol.startsWith("d") ? deletion(build) : builds[build].edit(`${symbol}${j}`);
        yield* appendDocumentEdit(tx, { ...entry(update, `${symbol}${j},`, { pageId }), operationId: newId() });
      }
    }
  });
  const merges = await replica.write(function* (tx) {
    let count = 0;
    for (const pageId of pages) count += yield* mergeUndispatched(tx, pageId, newId);
    return count;
  });
  expect(merges).toBeGreaterThan(0);
  const merged = await Promise.all(pages.map((pageId) => rows(replica, pageId)));
  const across: string[] = [];
  for (const [i, order] of orders.entries()) {
    const typed = merged[i]!.map((row) => row.typed);
    // Nothing lost or reordered: the rows the iPad journaled, in order.
    expect(typed.join("")).toBe(order.flatMap((symbol, j) => (symbol === "N" ? [] : [`${symbol}${j},`])).join(""));
    for (const value of typed) {
      const labels = value.split(",").filter(Boolean);
      if (new Set(labels.map((label) => buildOf(label.replace(/\d+$/, "")))).size > 1) across.push(`${order.join(" ")}: ${value}`);
    }
  }
  expect(across).toEqual([]);
  const of = (order: string[]) => merged[orders.findIndex((candidate) => candidate.join(" ") === order.join(" "))]!.map((row) => row.typed);
  // A deletion between two rows of its build is that build's, and merged with them.
  expect(of(["A", "dA", "A"])).toEqual(["A0,dA1,A2,"]);
  // Deletion-only rows between two builds merge with nothing, also with each other.
  expect(of(["A", "dA", "dB", "B"])).toEqual(["A0,", "dA1,", "dB2,", "B3,"]);
});

describe("sender", () => {
  const MINUTE = 60_000;
  type Reply = (updates: readonly { id: string; update: string }[], pageId: string) => void;

  /**
   * A sender with a wall clock (`real` plus this iPad's skew) and a monotonic clock. `advance` lets time pass on both;
   * `skew` changes only the wall clock, as a clock correction does.
   */
  async function sender(options: { unitsPerMinute?: number; pages?: string[]; supported?: () => boolean; strict?: boolean } = {}) {
    const replica = await setup(options.pages);
    // Counts the sender's replica reads. The snapshot hook runs after the transaction ends, before the sender resumes.
    let reads = 0;
    let afterSnapshot: (() => Promise<void>) | undefined;
    const read = replica.read.bind(replica);
    const readSnapshot = replica.readSnapshot.bind(replica);
    replica.read = (async (sql: string, ...rest: unknown[]) => {
      reads++;
      return (read as (sql: string, ...rest: unknown[]) => Promise<unknown>)(sql, ...rest);
    }) as typeof replica.read;
    replica.readSnapshot = (async (...args: Parameters<typeof readSnapshot>) => {
      reads++;
      const result = await readSnapshot(...args);
      await afterSnapshot?.();
      return result;
    }) as typeof replica.readSnapshot;
    let real = clock;
    let offset = 0;
    let mono = 1_000;
    const wall = () => real + offset;
    const ids = () => uuid7(randomBytes(16), wall());
    const sender = new DocumentSender(replica, {
      available: () => true,
      supported: options.supported ?? (() => true),
      newId: ids,
      policy: noDrafts,
      now: wall,
      monotonic: () => mono,
      unitsPerMinute: options.unitsPerMinute,
    });
    const journal = new DocumentJournal(replica, { newId: ids });
    const requests: { pageId: string; ids: string[]; strict?: boolean }[] = [];
    let reply: Reply = () => {};
    const context: SendContext = {
      wire: {
        send: async (pageId, _generation, updates, beforeSend, strict) => {
          const guard = await beforeSend();
          const start = async () => {
            requests.push({ pageId, ids: updates.map(({ id }) => id), ...(strict ? { strict } : {}) });
            reply(updates, pageId);
          };
          await (guard ? guard(start) : start());
        },
      },
      online: () => true,
      ...(options.strict ? { strict: () => true } : {}),
    };
    const timers = new Set<{ run: () => void; at: number }>();
    let fired = 0;
    const advance = (ms: number) => {
      real += ms;
      mono += ms;
    };
    return {
      replica,
      journal,
      sender,
      requests,
      context,
      newId: ids,
      flush: (mode?: "now" | "scheduled") => sender.flush(context, mode),
      reply: (value: Reply) => {
        reply = value;
      },
      /** Answers through a fake update route whose clock is the real time plus `serverSkew()`. */
      serve(server: FakeServer) {
        reply = (updates, pageId) => server.handle(pageId, generation, updates);
        context.wire.snapshot = async (pageId) => server.snapshot(pageId);
      },
      advance,
      /** Timers that fired, replica reads and timers still set, for tests that a wait starts no pass. */
      fired: () => fired,
      reads: () => reads,
      timers: () => timers.size,
      /** When the next timer fires, or Infinity. */
      nextTimer: () => Math.min(...[...timers].map(({ at }) => at)),
      mono: () => mono,
      afterSnapshot: (hook: typeof afterSnapshot) => {
        afterSnapshot = hook;
      },
      skew: (ms: number) => {
        offset = ms;
      },
      real: () => real,
      wall,
      sent: (pageId = "p") => requests.filter((request) => request.pageId === pageId).length,
      head: async (pageId = "p") =>
        (await replica.read<{ blocked: string | null }>("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]))[0]?.blocked ?? null,
      /** Attaches the sender with timers on the monotonic clock. */
      attach: () =>
        sender.attach(context, {
          setTimeout: (run, ms) => {
            const timer = { run, at: mono + ms };
            timers.add(timer);
            return timer;
          },
          clearTimeout: (handle) => timers.delete(handle as never),
        }),
      /** Lets `ms` pass, running each timer when it is due. A timer that keeps firing without time passing fails. */
      async run(ms: number) {
        const end = mono + ms;
        let same = 0;
        for (;;) {
          const [next] = [...timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
          if (!next) break;
          same = next.at <= mono ? same + 1 : 0;
          if (same > 100) throw new Error(`The sender's timer fires again and again at ${mono}`);
          fired++;
          timers.delete(next);
          advance(Math.max(0, next.at - mono));
          next.run();
          await sender.settled();
        }
        advance(end - mono);
      },
    };
  }

  async function dispatched(s: Awaited<ReturnType<typeof sender>>, count: number, size = 0, pageId = "p") {
    const e = editor();
    const ids: string[] = [];
    await s.replica.write(function* (tx) {
      for (let i = 0; i < count; i++) {
        const operationId = s.newId();
        ids.push(operationId);
        yield* appendDocumentEdit(tx, { ...entry(e.edit(`row ${i} ${randomBytes(size).toString("hex")}`), "", { pageId }), operationId });
      }
    });
    // Dispatched rows are never merged.
    await s.replica.write((tx) => markDispatched(tx, pageId, ids));
    return ids;
  }

  it("sends pages in order of their oldest row and holds back a page with rows of another restore generation", async () => {
    const s = await sender();
    const e = editor();
    const f = editor();
    await s.journal.queue(entry(f.edit("q first"), "", { pageId: "q" }));
    await s.journal.queue(entry(e.edit("p second")));
    await s.journal.queue(entry(e.edit("old generation"), "", { generation: "c".repeat(32) }));
    await s.flush();
    // Without the page's body in the catalog's generation the rows cannot be reconciled, so none of them is sent or merged.
    expect(s.requests.map(({ pageId, ids }) => [pageId, ids.length])).toEqual([["q", 1]]);
    expect((await rows(s.replica)).map(({ generation: value }) => value)).toEqual([generation, "c".repeat(32)]);
  });

  it("splits a backlog into requests of at most 16 rows", async () => {
    const s = await sender();
    const ids = await dispatched(s, 20);
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([16, 4]);
    expect(s.requests.flatMap(({ ids }) => ids)).toEqual(ids);
  });

  it("splits a backlog into strict requests of at most 14 rows, so that a round's repair and naming rows fit beside them", async () => {
    const s = await sender({ strict: true });
    const ids = await dispatched(s, 20);
    await s.flush();
    expect(s.requests.map(({ ids, strict }) => [ids.length, strict])).toEqual([
      [14, true],
      [6, true],
    ]);
    expect(s.requests.flatMap(({ ids }) => ids)).toEqual(ids);
  });

  it("splits a backlog into requests of at most 256 KiB of updates", async () => {
    const s = await sender();
    const ids = await dispatched(s, 6, 30_000);
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([4, 2]);
    expect(s.requests.flatMap(({ ids }) => ids)).toEqual(ids);
  });

  it("isolates rows after invalid_document_update and blocks from the refused row on", async () => {
    const s = await sender();
    const ids = await dispatched(s, 3);
    s.reply((updates) => {
      if (updates.some(({ id }) => id === ids[1])) throw apiError(400, { error: "invalid_document_update" });
    });
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([3, 1, 1]);
    expect(await s.head()).toBe("rejected");
    expect((await rows(s.replica)).map(({ operationId }) => operationId)).toEqual(ids.slice(1));
  });

  it("stops without touching the rows when the session ends", async () => {
    const s = await sender();
    await s.journal.queue(entry(editor().edit("kept")));
    s.reply(() => {
      throw apiError(401, { error: "session_revoked" });
    });
    await s.flush();
    const [row] = await rows(s.replica);
    expect(row).toMatchObject({ dispatched: true });
    expect(await s.head()).toBeNull();
  });

  it("waits when the write budget is spent and honours it in explicit sends", async () => {
    const s = await sender({ unitsPerMinute: 2 });
    const e = editor();
    for (const name of ["a", "b", "c"]) {
      await s.journal.queue(entry(e.edit(name)));
      await s.flush();
    }
    expect(s.requests).toHaveLength(2);
    s.advance(60_001);
    await s.flush();
    expect(s.requests).toHaveLength(3);
  });

  it("retries a transient failure at once, then after 2, 4 … 60 seconds, in explicit and scheduled sends alike", async () => {
    const s = await sender();
    const [id] = await dispatched(s, 1);
    s.reply(() => {
      throw apiError(500, { error: "internal" });
    });
    await s.flush();
    await s.flush("scheduled");
    expect(s.sent()).toBe(2);
    for (const wait of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      const before = s.sent();
      s.advance(wait - 1);
      await s.flush();
      await s.flush("scheduled");
      expect(s.sent()).toBe(before);
      s.advance(1);
      await s.flush("scheduled");
      expect(s.sent()).toBe(before + 1);
    }
    s.reply(() => {});
    s.advance(60_000);
    await s.flush();
    expect(new Set(s.requests.flatMap(({ ids }) => ids))).toEqual(new Set([id]));
    expect(await rows(s.replica)).toEqual([]);
  });

  describe("a page that keeps failing", () => {
    it.each([
      ["500", () => apiError(500, { error: "internal" })],
      ["502 without the server's code", () => apiError(502, "<html>Bad Gateway</html>")],
      ["a timeout", () => new ConnectionError("timeout", { delivery: "unknown" })],
      ["a lost reply", () => new Error("Invalid Document receipt.")],
      ["408 from a proxy", () => apiError(408, "<html>Request Timeout</html>")],
    ])("never holds back the next page when it fails with %s, after a relaunch and in scheduled sends", async (_name, failure) => {
      const s = await sender();
      const e = editor();
      const f = editor();
      // Written in an earlier launch: p's row is older than q's, and this sender has scheduled nothing.
      const failing = await s.journal.queue(entry(e.edit("p, failing"), "", { pageId: "p" }));
      await s.journal.queue(entry(f.edit("q, healthy"), "", { pageId: "q" }));
      s.reply((_updates, pageId) => {
        if (pageId === "p") throw failure();
      });
      await s.flush("scheduled");
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q"]);
      expect(await rows(s.replica, "q")).toEqual([]);
      for (let round = 0; round < 6; round++) {
        await s.journal.queue(entry(f.edit(`q ${round}`), "", { pageId: "q" }));
        s.sender.edited(["q"]);
        s.advance(61_000);
        await s.flush(round % 2 ? "now" : "scheduled");
        expect(await rows(s.replica, "q")).toEqual([]);
      }
      expect(s.sent("q")).toBe(7);
      expect(s.sent("p")).toBeGreaterThanOrEqual(6);
      // The failing page keeps its row, its ID and no block.
      expect((await rows(s.replica)).map(({ operationId }) => operationId)).toEqual([failing]);
      expect(new Set(s.requests.filter(({ pageId }) => pageId === "p").flatMap(({ ids }) => ids))).toEqual(new Set([failing]));
      expect(await s.head()).toBeNull();
    });

    it("ends a pass after two pages in a row fail in transport, and starts the next pass after them", async () => {
      const s = await sender({ pages: ["p", "q", "r"] });
      for (const pageId of ["p", "q", "r"]) await s.journal.queue(entry(editor().edit(pageId), "", { pageId }));
      s.reply((_updates, pageId) => {
        if (pageId !== "r") throw apiError(500, { error: "internal" });
      });
      await s.flush();
      // Two failures in a row suggest the server is down for every page: r waits for the next pass.
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q"]);
      await s.flush();
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q", "r", "p", "q"]);
      expect(await rows(s.replica, "r")).toEqual([]);
    });

    it("starts the next pass after the page whose refusal ended a pass for every page", async () => {
      const s = await sender();
      await s.journal.queue(entry(editor().edit("p"), "", { pageId: "p" }));
      await s.journal.queue(entry(editor().edit("q"), "", { pageId: "q" }));
      let throttled = false;
      s.reply((_updates, pageId) => {
        if (pageId === "p" && !throttled) {
          throttled = true;
          throw apiError(429, { error: "too_many_requests" }, 5_000);
        }
      });
      await s.flush();
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p"]);
      s.advance(4_999);
      await s.flush();
      expect(s.requests).toHaveLength(1);
      s.advance(1);
      await s.flush();
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q", "p"]);
    });

    it("ends work on a page quietly when its rows change while a refusal is handled, and goes on with the next pages", async () => {
      const s = await sender({ pages: ["p", "q", "r"] });
      for (const pageId of ["p", "q", "r"]) await s.journal.queue(entry(editor().edit(pageId), "", { pageId }));
      s.reply((_updates, pageId) => {
        if (pageId === "p") {
          // A Discard of p lands before the sender renumbers the refused row.
          void s.replica.write((tx) => discardDocumentEdits(tx, "p"));
          throw apiError(409, { error: "document_update_id_reused" });
        }
        if (pageId === "q") throw apiError(500, { error: "internal" });
      });
      await s.flush();
      // The changed page is not a transport failure: q's failure alone does not end the pass, so r is sent.
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q", "r"]);
      expect(await rows(s.replica, "p")).toEqual([]);
      expect(await rows(s.replica, "r")).toEqual([]);
      expect(await s.head()).toBeNull();
    });

    it("makes every page wait for the Retry-After of a throttled snapshot", async () => {
      const s = await sender({ pages: ["p", "q"] });
      const server = new FakeServer(() => s.real());
      cleanup.push(async () => server.destroy());
      s.serve(server);
      const [expired] = await dispatched(s, 1);
      s.advance(31 * 86_400_000);
      await s.journal.queue(entry(editor().edit("q"), "", { pageId: "q" }));
      const snapshot = s.context.wire.snapshot!;
      let throttled = false;
      s.context.wire.snapshot = async (pageId, generation) => {
        if (!throttled) {
          throttled = true;
          throw apiError(429, { error: "too_many_requests" }, 30_000);
        }
        return snapshot(pageId, generation);
      };
      await s.flush();
      // The snapshot route shares the update route's limit: q waits too.
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p"]);
      s.advance(29_999);
      await s.flush();
      expect(s.requests).toHaveLength(1);
      s.advance(1);
      await s.flush();
      expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q", "p", "p"]);
      // The expired row was compared with the snapshot and sent again under a new ID.
      expect(s.requests.at(-1)!.ids).not.toContain(expired);
      expect(server.accepted.map((row) => row.id)).not.toContain(expired);
      expect(await rows(s.replica)).toEqual([]);
      expect(await rows(s.replica, "q")).toEqual([]);
      expect(await s.head()).toBeNull();
    });
  });

  it("looks for rows an earlier launch left as soon as it is attached, and sends a scheduled edit without a flush", async () => {
    const s = await sender();
    await s.journal.queue(entry(editor().edit("left"), "", { pageId: "p" }));
    s.attach();
    await s.run(0);
    expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p"]);
    await s.journal.queue(entry(editor().edit("typed"), "", { pageId: "q" }));
    s.sender.edited(["q"]);
    await s.run(1_999);
    expect(s.requests).toHaveLength(1);
    await s.run(1);
    expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q"]);
  });

  it("never throws from attach, the journal or resume while the capability check fails, and sends once it passes", async () => {
    // Before the account's discovery arrives, as with a profile that has no descriptor yet.
    let discovery: { updates: boolean } | undefined = undefined;
    const s = await sender({ supported: () => discovery!.updates });
    const journal = new DocumentJournal(s.replica, { newId: s.newId, written: (pages) => s.sender.edited(pages) });
    expect(() => s.attach()).not.toThrow();
    // One editing build: rows of two builds are never merged.
    const typing = editor();
    await expect(journal.queue(entry(typing.edit("typed"), "", { pageId: "p" }))).resolves.toBeTypeOf("string");
    // The journal still writes: a check that threw inside its write callback would have stopped it.
    await expect(journal.queue(entry(typing.edit("more"), "", { pageId: "p" }))).resolves.toBeTypeOf("string");
    expect(() => s.sender.resume()).not.toThrow();
    await s.run(10_000);
    await expect(s.flush()).resolves.toBeUndefined();
    expect(s.requests).toEqual([]);
    discovery = { updates: true };
    s.sender.edited(["p"]);
    await s.run(2_000);
    // Both rows were never dispatched, so they went as one merged row.
    expect(s.requests.map(({ pageId, ids }) => [pageId, ids.length])).toEqual([["p", 1]]);
    expect(await rows(s.replica)).toEqual([]);
  });

  describe("timeouts", () => {
    const timeout = () => new ConnectionError("timeout", { delivery: "unknown" });

    it("halves the rows of a page's requests after each timeout until one goes through, and keeps them small", async () => {
      const s = await sender();
      const ids = await dispatched(s, 20);
      // The link carries at most three rows in time.
      s.reply((updates) => {
        if (updates.length > 3) throw timeout();
      });
      for (let round = 0; round < 6; round++) {
        await s.flush();
        s.advance(61_000);
      }
      expect(s.requests.map(({ ids }) => ids.length)).toEqual([16, 8, 4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
      expect(s.requests.slice(3).flatMap(({ ids }) => ids)).toEqual(ids);
      expect(await rows(s.replica)).toEqual([]);
    });

    it("halves the bytes too, down to one row, and merges later rows only up to the smaller size", async () => {
      const s = await sender();
      await dispatched(s, 6, 20_000);
      // About 40 KB a row; the link carries at most 60 KB in time.
      const bytes = (updates: readonly { update: string }[]) => updates.reduce((sum, { update }) => sum + Buffer.from(update, "base64url").length, 0);
      s.reply((updates) => {
        if (bytes(updates) > 60_000) throw timeout();
      });
      await s.flush();
      s.advance(61_000);
      await s.flush();
      s.advance(61_000);
      await s.flush();
      expect(s.requests.map(({ ids }) => ids.length)).toEqual([6, 3, 1, 1, 1, 1, 1, 1]);
      // Typing after the timeouts: twelve small undispatched rows merge into rows of at most 60 KB.
      const e = editor();
      for (let i = 0; i < 12; i++) await s.journal.queue(entry(e.edit(randomBytes(5_000).toString("hex"))));
      const before = s.requests.length;
      await s.flush();
      const later = s.requests.slice(before);
      expect(later.length).toBeGreaterThan(1);
      expect(await rows(s.replica)).toEqual([]);
    });

    it("sends a single row that keeps timing out again as it is, with backoff, and never blocks it", async () => {
      const s = await sender();
      const [id] = await dispatched(s, 1);
      s.reply(() => {
        throw timeout();
      });
      for (let round = 0; round < 6; round++) {
        await s.flush();
        s.advance(61_000);
      }
      expect(s.requests.map(({ ids }) => ids)).toEqual(Array.from({ length: 6 }, () => [id]));
      expect(await s.head()).toBeNull();
      expect((await rows(s.replica)).map(({ operationId }) => operationId)).toEqual([id]);
    });
  });

  describe("clock skew", () => {
    it.each([
      ["this iPad's clock ran 10 minutes fast and was corrected 15 minutes later", 10 * MINUTE, 0],
      ["the server's clock ran 10 minutes slow and was fixed 15 minutes later", 0, -10 * MINUTE],
    ])("waits when %s, and the server accepts the row under its first ID", async (_name, deviceSkew, serverSkew) => {
      const s = await sender({ pages: ["p"] });
      let serverOffset = serverSkew;
      const server = new FakeServer(() => s.real() + serverOffset);
      cleanup.push(async () => server.destroy());
      s.serve(server);
      s.skew(deviceSkew);
      const id = await s.journal.queue(entry(editor().edit("typed"), "typed"));
      await s.flush();
      expect(await s.head()).toBe("clock");
      // A wait, not a block: explicit sends leave the row until 30 seconds have passed.
      s.advance(29_999);
      await s.flush();
      expect(s.requests).toHaveLength(1);
      s.advance(1);
      await s.flush();
      expect(s.requests).toHaveLength(2);
      // Fifteen minutes after the first refusal the clocks agree again.
      s.advance(15 * MINUTE - 30_000);
      s.skew(0);
      serverOffset = 0;
      await s.flush();
      expect(server.accepted.map((row) => row.id)).toEqual([id]);
      expect(s.requests.every(({ ids }) => ids.length === 1 && ids[0] === id)).toBe(true);
      expect(await rows(s.replica)).toEqual([]);
      expect(await s.head()).toBeNull();
    });

    it("ends a clock wait early when the wall clock changes or the app resumes, and doubles it otherwise", async () => {
      const s = await sender({ pages: ["p"] });
      const server = new FakeServer(() => s.real() - 10 * MINUTE);
      cleanup.push(async () => server.destroy());
      s.serve(server);
      await s.journal.queue(entry(editor().edit("typed"), "typed"));
      await s.flush();
      expect(s.requests).toHaveLength(1);
      s.sender.resume();
      await s.flush();
      expect(s.requests).toHaveLength(2);
      // Refused again: the wait is now a minute, and a wall clock that moves by a second is no change.
      s.skew(1_000);
      s.advance(59_000);
      await s.flush();
      expect(s.requests).toHaveLength(2);
      s.skew(4_000);
      await s.flush();
      expect(s.requests).toHaveLength(3);
      expect(await s.head()).toBe("clock");
      expect(new Set(s.requests.flatMap(({ ids }) => ids)).size).toBe(1);
    });

    it("gives a refused row a new ID once this iPad's clock reads earlier than its ID, and only rows that prove it", async () => {
      const s = await sender({ pages: ["p"] });
      const server = new FakeServer(() => s.real());
      cleanup.push(async () => server.destroy());
      s.serve(server);
      // This iPad runs a day fast. Two rows were dispatched earlier; a third was typed and never sent.
      s.skew(86_400_000);
      const [first, second] = await dispatched(s, 2);
      await s.flush();
      expect(await s.head()).toBe("clock");
      const third = await s.journal.queue(entry(editor().edit("typed later"), "typed later"));
      // The clock is corrected.
      s.skew(0);
      await s.flush();
      const sent = s.requests.map(({ ids }) => ids);
      // Each dispatched row got a new ID only after the server refused it alone; the undispatched row was renumbered
      // with the first and never sent under its ID.
      expect(sent.slice(0, 3)).toEqual([[first, second], [first], [first]]);
      expect(sent.flat()).not.toContain(third);
      expect(sent[3]).toHaveLength(1);
      expect(sent[3]![0]).not.toBe(first);
      expect(sent[4]).toEqual([second]);
      expect(sent[5]).toHaveLength(1);
      expect(sent[5]![0]).not.toBe(second);
      expect(server.accepted).toHaveLength(3);
      expect(await rows(s.replica)).toEqual([]);
      expect(await s.head()).toBeNull();
    });

    it("never sends a row the server may hold under a second ID, when a repair row ahead of it is refused for clock skew", async () => {
      const s = await sender({ pages: ["p"] });
      const server = new FakeServer(() => s.real());
      cleanup.push(async () => server.destroy());
      s.serve(server);
      const handle = (updates: readonly { id: string; update: string }[], pageId: string) => server.handle(pageId, generation, updates);
      const e = editor();
      const r1 = e.edit("r1 independent");
      // A paragraph the journal never got, lost between display and commit, and typing inside it that depends on it.
      const paragraph = new XmlElement("paragraph");
      paragraph.insert(0, [new XmlText("lost")]);
      e.doc.getXmlFragment("default").push([paragraph]);
      const lost = e.take();
      (paragraph.get(0) as XmlText).insert(4, " r2");
      const r2 = e.take();
      const id1 = await s.journal.queue(entry(r1, "r1"));
      // r1 is applied, but its reply is lost.
      s.reply((updates, pageId) => {
        handle(updates, pageId);
        throw new Error("Invalid Document receipt.");
      });
      await s.flush();
      expect(server.receipt("p", id1)).toBeDefined();
      s.reply(handle);
      await s.journal.queue(entry(r2, "r2"));
      // The session supplies the paragraph the server lacks. This iPad's clock runs ten minutes fast when the repair
      // row gets its ID, so once the round's wait has passed the server refuses [repair, r1, r2] and then the repair
      // row alone.
      s.sender.setRepair("p", () => lost);
      s.skew(10 * MINUTE);
      await s.flush();
      expect(await s.head()).toBeNull();
      s.advance(5_000);
      await s.flush();
      expect(await s.head()).toBe("clock");
      expect((await rows(s.replica)).map(({ operationId }) => operationId)).toContain(id1);
      // The clock is corrected: only the repair row, which the server refused alone, gets a new ID.
      s.skew(0);
      await s.flush();
      expect(server.acceptedTimes(r1)).toBe(1);
      expect(server.accepted.find(({ update }) => update === Buffer.from(r1).toString("base64url"))?.id).toBe(id1);
      expect(server.text("p")).toBe(e.doc.getXmlFragment("default").toString());
      expect(await rows(s.replica)).toEqual([]);
      expect(await s.head()).toBeNull();
    });
  });

  describe("refusals", () => {
    it("can block a page only for the responses in the server's table, in its order", () => {
      const readme = readFileSync(new URL("../../../../server/src/mobile/documents/README.md", import.meta.url), "utf8");
      const table = readme.slice(readme.indexOf("## Refusals and limits"), readme.indexOf("## Shared save effects"));
      const listed = [...table.matchAll(/^\| `(\d{3} [a-z_]+)` \|/gm)].map(([, key]) => key);
      expect(listed).toHaveLength(16);
      expect(Object.keys(UPDATE_REFUSALS)).toEqual(listed);
    });

    it.each([
      ["404 not_found", () => apiError(404, { error: "not_found" }), "gone"],
      ["423 locked", () => apiError(423, { error: "locked" }), "locked"],
      ["403 from the connection layer", () => apiError(403, { error: "forbidden" }), "forbidden"],
      ["400 invalid_input", () => apiError(400, { error: "invalid_input" }), "rejected"],
      ["400 invalid_document_update", () => apiError(400, { error: "invalid_document_update" }), "rejected"],
      ["413 document_too_large", () => apiError(413, { error: "document_too_large" }), "too-large"],
      ["413 payload_too_large on one row", () => apiError(413, { error: "payload_too_large" }), "too-large"],
    ])("blocks a page on %s", async (_name, failure, block) => {
      const s = await sender();
      await dispatched(s, 1);
      const original = await originalRows(s.replica);
      s.reply(() => {
        throw failure();
      });
      await s.flush();
      if (block === "gone" || block === "forbidden") {
        expect(await s.head()).toBeNull();
        await expectAccessHold(s.replica, original);
      } else expect(await s.head()).toBe(block);
      s.advance(61_000);
      await s.flush();
      expect(s.requests).toHaveLength(1);
    });

    it.each([
      ["408 from a proxy", () => apiError(408, "<html>Request Timeout</html>")],
      ["418", () => apiError(418, { error: "teapot" })],
      ["400 with a code the table does not list", () => apiError(400, { error: "something_new" })],
      ["409 with a code the table does not list", () => apiError(409, { error: "something_new" })],
      ["404 without the server's code", () => apiError(404, "<html>Not Found</html>")],
      ["410", () => apiError(410, { error: "gone" })],
      ["413 without the server's code, on one row", () => apiError(413, "<html>Too Large</html>")],
      ["503 without the server's code", () => apiError(503, "<html>Service Unavailable</html>")],
      ["500", () => apiError(500, { error: "internal" })],
    ])("retries %s with the same ID and never blocks", async (_name, failure) => {
      const s = await sender();
      const [id] = await dispatched(s, 1);
      s.reply(() => {
        throw failure();
      });
      await s.flush();
      expect(await s.head()).toBeNull();
      s.reply(() => {});
      await s.flush();
      expect(s.requests.map(({ ids }) => ids)).toEqual([[id], [id]]);
      expect(await rows(s.replica)).toEqual([]);
    });

    it("does not retry after a resource refusal until access is verified for that Document", async () => {
      const s = await sender();
      const [id] = await dispatched(s, 1);
      const original = await originalRows(s.replica);
      s.reply(() => {
        throw apiError(404, { error: "not_found" });
      });
      await s.flush();
      await expectAccessHold(s.replica, original);
      await s.flush();
      expect(s.requests).toHaveLength(1);
      await catalog(s.replica, [space(), page("p"), page("q")], "2");
      await s.flush();
      await catalog(s.replica, [space(), page("p"), page("q")], "3");
      s.reply(() => {});
      await s.sender.retry("p");
      await s.flush();
      expect(s.requests.map(({ ids }) => ids)).toEqual([[id]]);
      await expectAccessHold(s.replica, original);
    });

    it("on unsupported_page_type ends access for editor rows: they become recovery text and nothing is sent again", async () => {
      const s = await sender();
      const e = editor();
      await s.journal.queue(entry(e.edit("typed"), "typed"));
      s.reply(() => {
        throw apiError(409, { error: "unsupported_page_type" });
      });
      await s.flush();
      expect(await rows(s.replica)).toEqual([]);
      expect(await s.head()).toBeNull();
      expect(await s.replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("typed");
      await catalog(s.replica, [space(), page("p"), page("q")], "2");
      s.advance(61_000);
      await s.flush();
      expect(s.requests).toHaveLength(1);
    });
  });

  it("measures waits on a clock that never moves back, so correcting the wall clock does not stretch them", async () => {
    const s = await sender();
    await dispatched(s, 1);
    let failures = [apiError(429, { error: "too_many_requests" }, 30_000), apiError(500, { error: "internal" }), apiError(500, { error: "internal" })];
    s.reply(() => {
      const failure = failures.shift();
      if (failure) throw failure;
    });
    await s.flush();
    // The wall clock moves back an hour during the Retry-After wait.
    s.skew(-3_600_000);
    s.advance(29_999);
    await s.flush();
    expect(s.requests).toHaveLength(1);
    s.advance(1);
    await s.flush();
    await s.flush();
    expect(s.requests).toHaveLength(3);
    // Now a 2-second backoff; the wall clock moves back another hour.
    s.skew(-7_200_000);
    s.advance(2_000);
    await s.flush();
    expect(s.requests).toHaveLength(4);
    expect(await rows(s.replica)).toEqual([]);
    failures = [];
  });

  it("sends only while fewer than 20 of the account's Document requests were made in the last minute", async () => {
    const s = await sender({ pages: ["p", "q", "r"] });
    for (const pageId of ["p", "q", "r"]) await s.journal.queue(entry(editor().edit(pageId), "", { pageId }));
    const take = vi.spyOn(s.sender.requests, "take");
    // The editing session made 18 requests in this minute.
    for (let i = 0; i < 18; i++) s.sender.requests.take();
    await s.flush();
    expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q"]);
    // The session keeps 10 of the 30: its requests still fit.
    for (let i = 0; i < 10; i++) {
      expect(s.sender.requests.next()).toBe(0);
      s.sender.requests.take();
    }
    expect(s.sender.requests.next()).toBeGreaterThan(0);
    s.advance(60_000);
    await s.flush();
    expect(s.requests.map(({ pageId }) => pageId)).toEqual(["p", "q", "r"]);
    expect(take).toHaveBeenCalledTimes(18 + 2 + 10 + 1);
  });

  describe("waits", () => {
    type S = Awaited<ReturnType<typeof sender>>;
    /** Refuses the first `times` requests with `error`, then accepts. */
    const refuseFirst = (s: S, times: number, error: () => Error) => {
      let left = times;
      s.reply(() => {
        if (left-- > 0) throw error();
      });
    };
    /** Journals one edit of page p, as the journal does: the row commits, then the sender hears of it. */
    const edit = async (s: S, e: ReturnType<typeof editor>, name: string) => {
      await s.journal.queue(entry(e.edit(name), name));
      s.sender.edited(["p"]);
    };

    // Each case brings page p into a wait the sender knows the end of, after `requests` requests.
    const cases: [string, number, (s: S, e: ReturnType<typeof editor>) => Promise<void>][] = [
      [
        "the request budget before a snapshot",
        1,
        async (s, e) => {
          // The server's copy holds none of the rows; the request that finds a row expired is the 20th of the minute.
          const empty = new Doc();
          cleanup.push(async () => empty.destroy());
          s.context.wire.snapshot = async () => ({ update: encodeStateAsUpdate(empty), stateVector: encodeStateVector(empty) });
          for (let i = 0; i < 19; i++) s.sender.requests.take();
          refuseFirst(s, 1, () => apiError(409, { error: "document_update_expired" }));
          await edit(s, e, "first");
          await s.run(2_000);
        },
      ],
      [
        "a clock refusal",
        1,
        async (s, e) => {
          refuseFirst(s, 1, () => apiError(409, { error: "document_clock_skew" }));
          await edit(s, e, "first");
          await s.run(2_000);
          expect(await s.head()).toBe("clock");
        },
      ],
      [
        "the soft back-off after transient failures",
        4,
        async (s, e) => {
          refuseFirst(s, 4, () => apiError(500, { error: "internal" }));
          await edit(s, e, "first");
          // Retried at once, then 2 and 4 seconds later: the fourth failure waits 8 seconds.
          for (let second = 0; second < 30 && s.requests.length < 4; second++) await s.run(1_000);
        },
      ],
      [
        "the hard wait after a restore generation",
        1,
        async (s, e) => {
          refuseFirst(s, 1, () => apiError(409, { error: "mobile_generation_changed" }));
          await edit(s, e, "first");
          await s.run(2_000);
        },
      ],
      [
        "the write budget",
        2,
        async (s, e) => {
          for (const name of ["first", "second", "third"]) {
            await edit(s, e, name);
            await s.flush();
          }
          s.sender.edited(["p"]);
          await s.run(2_000);
        },
      ],
    ];

    it.each(cases)("starts no pass during %s, however often the page is edited, and sends when it ends", async (name, requests, wait) => {
      const s = await sender({ unitsPerMinute: name === "the write budget" ? 2 : undefined });
      const e = editor();
      s.attach();
      await s.run(0);
      await wait(s, e);
      expect(s.requests).toHaveLength(requests);
      const until = s.nextTimer();
      expect(until - s.mono()).toBeGreaterThan(3_000);
      // A wait the sender knows the end of: a timer at most minutes away (with none, `nextTimer` is Infinity and the
      // typing below would never end).
      expect(until - s.mono()).toBeLessThan(10 * MINUTE);
      const fired = s.fired();
      const reads = s.reads();
      // Typing goes on, an edit a second, until a second before the wait ends.
      let typed = 0;
      while (s.mono() + 1_000 < until) {
        await edit(s, e, `typed ${++typed}`);
        await s.run(Math.min(1_000, until - 1_000 - s.mono()));
      }
      expect(typed).toBeGreaterThan(1);
      expect(s.fired() - fired).toBe(0);
      expect(s.reads() - reads).toBe(0);
      expect(s.requests).toHaveLength(requests);
      // The wait ends: everything typed is sent, in one request (after a clock refusal, the head row goes alone first).
      await s.run(until - s.mono() + 2_000);
      expect(await rows(s.replica)).toEqual([]);
      expect(s.requests.length - requests).toBe(name === "a clock refusal" ? 2 : 1);
      // Then the sender is idle.
      const idle = s.fired();
      await s.run(10 * MINUTE);
      expect(s.fired()).toBe(idle);
      expect(s.timers()).toBe(0);
    });

    it("makes one pass for an edit on a locked page, which reads whether a newer catalog lifted the block, and no more", async () => {
      const s = await sender();
      const e = editor();
      s.attach();
      await s.run(0);
      refuseFirst(s, 1, () => apiError(423, { error: "locked" }));
      await edit(s, e, "first");
      await s.run(2_000);
      expect(await s.head()).toBe("locked");
      expect(s.timers()).toBe(0);
      const fired = s.fired();
      await edit(s, e, "second");
      await s.run(10 * MINUTE);
      expect(s.fired() - fired).toBe(1);
      expect(s.requests).toHaveLength(1);
      await s.sender.retry("p");
      await s.flush();
      expect(s.requests).toHaveLength(2);
      expect(await rows(s.replica)).toEqual([]);
    });
  });

  describe("the request budget", () => {
    it("keeps 20 requests a minute for the sender, however many the editing session made, within the account's 30", async () => {
      const s = await sender();
      const e = editor();
      // The editing session made its 10 of the minute; the downloads made 19.
      for (let i = 0; i < 10; i++) s.sender.requests.take(SESSION_REQUESTS);
      for (let i = 0; i < 19; i++) s.sender.requests.take();
      await s.journal.queue(entry(e.edit("first"), "first"));
      await s.flush();
      // The sender's 20th request of the minute, and the account's 30th.
      expect(s.requests).toHaveLength(1);
      await s.journal.queue(entry(e.edit("second"), "second"));
      await s.flush();
      expect(s.requests).toHaveLength(1);
      // A minute later the sender has its 20 again, with the session's 10 still counted against the account.
      s.advance(MINUTE);
      for (let i = 0; i < 10; i++) s.sender.requests.take(SESSION_REQUESTS);
      for (let i = 0; i < 20; i++) {
        await s.journal.queue(entry(e.edit(`row ${i}`), `row ${i}`));
        await s.flush();
      }
      // "second" went with the first of them.
      expect(s.requests).toHaveLength(21);
      expect(await rows(s.replica)).toEqual([]);
      // The sender has made its 20 of this minute, and with the session's 10 the minute's 30 are used: the next row waits.
      await s.journal.queue(entry(e.edit("last"), "last"));
      await s.flush();
      expect(s.requests).toHaveLength(21);
      expect(await rows(s.replica)).toHaveLength(1);
    });
  });

  describe("late replies", () => {
    it("writes no head for a refusal that arrives after access to the page was locked", async () => {
      const s = await sender();
      await s.journal.queue(entry(editor().edit("typed"), "typed"));
      const original = await originalRows(s.replica);
      s.reply(() => {
        throw apiError(404, { error: "not_found" });
      });
      // Access ends while the request is out: the catalog drops the page and locks its row, then the
      // refusal arrives.
      const send = s.context.wire.send;
      s.context.wire.send = async (...args) => {
        try {
          await send(...args);
        } catch (error) {
          await catalog(s.replica, [space(), page("q")], "2");
          throw error;
        }
      };
      await s.flush();
      expect(s.requests).toHaveLength(1);
      expect(await s.replica.read("SELECT * FROM document_heads WHERE page_id = 'p'")).toEqual([]);
      await expectAccessHold(s.replica, original);
    });

    it("locks the page while the refused rows are still its first to send", async () => {
      const s = await sender();
      await s.journal.queue(entry(editor().edit("typed"), "typed"));
      const original = await originalRows(s.replica);
      s.reply(() => {
        throw apiError(404, { error: "not_found" });
      });
      await s.flush();
      await expectAccessHold(s.replica, original);
    });

    it("names the catalog in which the server refused the page as no Document", async () => {
      const s = await sender();
      await s.journal.queue(entry(editor().edit("typed"), "typed"));
      s.reply(() => {
        throw apiError(409, { error: "unsupported_page_type" });
      });
      expect(s.sender.unsupportedIn("p")).toBeUndefined();
      const stamp = await s.replica.readSnapshot(function* (tx) {
        return JSON.stringify((yield* readCatalogState(tx))!.watermark);
      });
      await s.flush();
      expect(s.sender.unsupportedIn("p")).toBe(stamp);
      expect(await s.replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("typed");
    });
  });

  describe("a page whose rows are gone", () => {
    it("goes idle when access ends while a send is scheduled and no session holds the page, and sends nothing", async () => {
      const s = await sender();
      s.attach();
      await s.run(0);
      await s.journal.queue(entry(editor().edit("typed"), "typed"));
      s.sender.edited(["p"]);
      const original = await originalRows(s.replica);
      // The catalog drops the page before the scheduled send and locks its row.
      await catalog(s.replica, [space(), page("q")], "2");
      await expectAccessHold(s.replica, original);
      const fired = s.fired();
      await s.run(10 * MINUTE);
      // The scheduled pass finds no rows and forgets the page; no timer is left.
      expect(s.fired() - fired).toBe(1);
      expect(s.timers()).toBe(0);
      expect(s.requests).toEqual([]);
    });

    it("keeps the schedule of a journal write that commits after a pass read the pages, and sends it", async () => {
      const s = await sender();
      s.attach();
      await s.run(0);
      // Page p was scheduled, but its rows are gone (sent elsewhere, or discarded).
      s.sender.edited(["p"]);
      let injected = false;
      s.afterSnapshot(async () => {
        if (injected) return;
        injected = true;
        // A row commits after the pass's read found none, and the journal tells the sender, before the pass goes on.
        await s.journal.queue(entry(editor().edit("late"), "late"));
        s.sender.edited(["p"]);
      });
      await s.run(2_000);
      expect(injected).toBe(true);
      await s.run(10_000);
      expect(s.requests).toHaveLength(1);
      expect(await rows(s.replica)).toEqual([]);
      const idle = s.fired();
      await s.run(10 * MINUTE);
      expect(s.fired()).toBe(idle);
    });
  });

  it("counts the snapshot it takes for an expired row as a request", async () => {
    const s = await sender({ pages: ["p"] });
    const server = new FakeServer(() => s.real());
    cleanup.push(async () => server.destroy());
    s.serve(server);
    const [id] = await dispatched(s, 1);
    s.advance(31 * 86_400_000);
    const take = vi.spyOn(s.sender.requests, "take");
    await s.flush();
    // The expired request, the snapshot, and the row again under a new ID.
    expect(take).toHaveBeenCalledTimes(3);
    expect(s.requests).toHaveLength(2);
    expect(server.accepted.map((row) => row.id)).not.toContain(id);
    expect(await rows(s.replica)).toEqual([]);
  });
});
