import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import {
  acknowledgeDocumentEdits,
  appendDocumentEdit,
  deleteOrphanedEdits,
  markDispatched,
  mergeUndispatched,
  prependDocumentEdit,
  readPendingRows,
  renumberDocumentEdit,
} from "../../../src/document/edit/journal";
import { DocumentJournal } from "../../../src/document/edit/journal";
import { DocumentSender, type DraftPolicy, type DraftState, type SendContext } from "../../../src/document/edit/send";
import { appendDocumentUpdate, replaceLocalDocumentUpdates, type Replica, type Task } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { uuid7 } from "../../../src/sync/outbox";
import { catalog, generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";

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

async function setup() {
  const root = makeTestTempDir("nibloft-journal-");
  cleanup.push(() => removeTestTempDir(root));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  cleanup.push(() => replica.close());
  await catalog(replica, [space(), page("p"), page("q")]);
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
  };
}

const entry = (update: Uint8Array, typed = "", other: Partial<{ pageId: string; session: string; generation: string }> = {}) => ({
  pageId: "p",
  session: "session",
  generation,
  update,
  typed,
  ...other,
});

const rows = (replica: Replica, pageId = "p") => replica.readSnapshot((tx) => readPendingRows(tx, pageId));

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

  it("sends 2 seconds after the last edit, and at most 10 seconds after the oldest unsent edit", async () => {
    const replica = await setup();
    let now = 0;
    const journal = new DocumentJournal(replica, { newId, written: (pages) => sender.edited(pages) });
    const sender = new DocumentSender(replica, { available: () => true, supported: () => true, newId, policy: noDrafts, now: () => now });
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

  it("refuses to replace rows that are no longer adjacent pending rows", async () => {
    const replica = await setup();
    const e = editor();
    const [a, b, c] = await append(replica, entry(e.edit("a")), entry(e.edit("b")), entry(e.edit("c")));
    const replace = (ids: string[]) =>
      replica.write((tx) => replaceLocalDocumentUpdates(tx, "p", ids, { operationId: newId(), bytes: Uint8Array.of(0, 0) }));
    await expect(replace([a!, c!])).rejects.toThrow("no longer adjacent");
    await replica.write((tx) => acknowledgeDocumentEdits(tx, "p", [a!]));
    await expect(replace([a!, b!])).rejects.toThrow("no longer adjacent");
    expect((await rows(replica)).map(({ operationId }) => operationId)).toEqual([b, c]);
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

  it("deletes journal rows whose update another feature removed, with their typed text", async () => {
    const replica = await setup();
    const e = editor();
    await append(replica, entry(e.edit("a"), "secret"), entry(e.edit("b"), "kept", { pageId: "q" }));
    const { storageTransaction } = await import("../../../src/storage/transaction");
    await replica.write((tx) => storageTransaction(tx).runInternal({ table: "document_updates", key: "p" }, "DELETE FROM document_updates WHERE page_id = 'p'"));
    await replica.write((tx) => deleteOrphanedEdits(tx));
    expect(await replica.read("SELECT page_id, typed FROM document_edits")).toEqual([{ page_id: "q", typed: "kept" }]);
  });
});

describe("sender", () => {
  async function sender(options: { unitsPerMinute?: number } = {}) {
    const replica = await setup();
    let now = clock;
    const sender = new DocumentSender(replica, {
      available: () => true,
      supported: () => true,
      newId,
      policy: noDrafts,
      now: () => now,
      unitsPerMinute: options.unitsPerMinute,
    });
    const journal = new DocumentJournal(replica, { newId });
    const requests: { pageId: string; ids: string[] }[] = [];
    let reply: (updates: readonly { id: string }[]) => void = () => {};
    const context: SendContext = {
      wire: {
        send: async (pageId, _generation, updates, beforeSend) => {
          const guard = await beforeSend();
          const start = async () => {
            requests.push({ pageId, ids: updates.map(({ id }) => id) });
            reply(updates);
          };
          await (guard ? guard(start) : start());
        },
      },
      online: () => true,
    };
    return {
      replica,
      journal,
      sender,
      requests,
      flush: (mode?: "now" | "scheduled") => sender.flush(context, mode),
      reply: (value: typeof reply) => {
        reply = value;
      },
      advance: (ms: number) => {
        now += ms;
      },
      head: async (pageId = "p") => (await replica.read<{ blocked: string | null }>("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]))[0]?.blocked ?? null,
    };
  }

  it("sends pages in order of their oldest row and leaves rows of another restore generation waiting", async () => {
    const s = await sender();
    const e = editor();
    const f = editor();
    await s.journal.queue(entry(f.edit("q first"), "", { pageId: "q" }));
    await s.journal.queue(entry(e.edit("p second")));
    await s.journal.queue(entry(e.edit("old generation"), "", { generation: "c".repeat(32) }));
    await s.flush();
    expect(s.requests.map(({ pageId, ids }) => [pageId, ids.length])).toEqual([
      ["q", 1],
      ["p", 1],
    ]);
    expect((await rows(s.replica)).map(({ generation: value }) => value)).toEqual(["c".repeat(32)]);
  });

  it("splits a backlog into requests of at most 16 rows", async () => {
    const s = await sender();
    const e = editor();
    // Dispatched rows are never merged, so a relaunch can leave many of them.
    const ids = await append(s.replica, ...Array.from({ length: 20 }, (_, i) => entry(e.edit(`row ${i}`))));
    await s.replica.write((tx) => markDispatched(tx, "p", ids));
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([16, 4]);
    expect(s.requests.flatMap(({ ids }) => ids)).toEqual(ids);
  });

  it("splits a backlog into requests of at most 256 KiB of updates", async () => {
    const s = await sender();
    const e = editor();
    const ids = await append(s.replica, ...Array.from({ length: 6 }, (_, i) => entry(e.edit(`row ${i} ${randomBytes(30_000).toString("hex")}`))));
    await s.replica.write((tx) => markDispatched(tx, "p", ids));
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([4, 2]);
    expect(s.requests.flatMap(({ ids }) => ids)).toEqual(ids);
  });

  it("isolates rows after invalid_document_update and blocks from the refused row on", async () => {
    const s = await sender();
    const e = editor();
    const ids = await append(s.replica, entry(e.edit("good")), entry(e.edit("bad")), entry(e.edit("after")));
    await s.replica.write((tx) => markDispatched(tx, "p", ids));
    s.reply((updates) => {
      if (updates.some(({ id }) => id === ids[1])) throw apiError(400, { error: "invalid_document_update" });
    });
    await s.flush();
    expect(s.requests.map(({ ids }) => ids.length)).toEqual([3, 1, 1]);
    expect(await s.head()).toBe("rejected");
    expect((await rows(s.replica)).map(({ operationId }) => operationId)).toEqual(ids.slice(1));
  });

  it("blocks on clock skew and renumbers the rows once the iPad's clock has moved back", async () => {
    const s = await sender();
    const e = editor();
    const [id] = await append(s.replica, entry(e.edit("future")));
    s.reply(() => {
      throw apiError(409, { error: "document_clock_skew" });
    });
    await s.flush();
    expect(await s.head()).toBe("clock");
    s.reply(() => {});
    s.advance(60_000);
    await s.flush();
    expect(s.requests).toHaveLength(1);
    s.advance(-120_000);
    await s.flush();
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1]!.ids[0]).not.toBe(id);
    expect(await rows(s.replica)).toEqual([]);
  });

  it("stops without touching the rows when the session ends", async () => {
    const s = await sender();
    const e = editor();
    await s.journal.queue(entry(e.edit("kept")));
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

  it("retries after a transient failure on an explicit send, but a scheduled send waits for the backoff", async () => {
    const s = await sender();
    const e = editor();
    await s.journal.queue(entry(e.edit("a")));
    s.reply(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    await s.flush();
    s.reply(() => {});
    await s.flush("scheduled");
    expect(s.requests).toHaveLength(1);
    await s.flush();
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1]!.ids).toEqual(s.requests[0]!.ids);
  });
});

it("keeps the merged update equivalent to its rows", () => {
  const e = editor();
  const updates = ["a", "b", "c"].map((name) => e.edit(name));
  expect(text(...updates)).toBe(text(encodeStateAsUpdate(e.doc)));
});
