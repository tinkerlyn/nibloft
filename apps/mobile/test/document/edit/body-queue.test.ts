import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { setHeadBlock } from "../../../src/document/edit/journal";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { DownloadFenced } from "../../../src/downloads/store";
import type { EditingHold, FetchedBody } from "../../../src/downloads/queue";
import type { Task, WriteTransaction } from "../../../src/storage";
import { page } from "../../downloads/fixtures";
import { breakBodyWrite } from "./body-fault";
import { author, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * The real download queue and the open page's session, which stores a newer body in one write with what it calls for (the
 * edit README, "A body stored under an open page"): what the queue makes of a write that failed, of a page that takes no
 * edits and of one whose build failed. The iPad has unsent typing in "Mid line", which a browser joins into "Alpha line":
 * the repair carries it along.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const BEFORE = ["Alpha line", "Mine Mid line"];
const AFTER = ["Alpha line Mine Mid line"];

async function start(pages = [page("p")]) {
  const w = await world(cleanup, pages);
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (edit: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(edit);
    for (const { id } of pages) w.server.web(id!, Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha line", "Mid line"].map((line) => content.paragraph(null, line)),
    ),
  );
  const d = await w.launch({ realQueue: true });
  // The page reads nothing itself, and nothing is sent: only the queue brings the browser's change.
  w.fault.changes = w.fault.snapshot = () => new ConnectionError("offline", { delivery: "unsent" });
  d.sendContext.online = () => false;
  const a = d.open();
  await d.settle();
  expect(a.insert(1, 0, "Mine ").status).toBe("applied");
  await d.settle();
  return {
    w,
    d,
    a,
    join: () =>
      save(() => {
        const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
        first.insert(first.length, " Mid line");
        lines.delete(1, 1);
      }),
    /** The browser types behind the joined text. */
    more: () =>
      save(() => {
        const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
        first.insert(first.length, " more");
      }),
  };
}

/** The queue knows of the pages' newer bodies, and fetches them as the catalog changes. */
async function bring(w: World, d: Launch, ids = ["p"]) {
  await d.replica.write(function* (tx) {
    for (const id of ids)
      yield* tx.run({ table: "download_pages", key: id }, "UPDATE download_pages SET wanted_version = ? WHERE page_id = ?", [w.server.sequence(id), id]);
  });
  await d.publish();
  await d.settle();
}

const states = async (d: Launch) =>
  Object.fromEntries(
    (
      await d.replica.read<{ page_id: string; version: string; wanted: string | null; reason: string | null }>(
        "SELECT page_id, version, wanted_version AS wanted, reason FROM download_pages",
      )
    ).map(({ page_id, ...state }) => [page_id, state]),
  );

describe("the download queue and the open page", { timeout: 30_000 }, () => {
  it("a body is stored with its repair, in one write", async () => {
    const { w, d, a, join } = await start();
    join();
    const commits: string[] = [];
    d.replica.subscribe(({ changes }) => {
      const tables = ["download_pages", "document_edits"].filter((name) => changes.some(({ table }) => table === name));
      if (tables.length) commits.push(tables.join("+"));
    });
    await bring(w, d);
    expect(commits.filter((tables) => tables.includes("document_edits"))).toEqual(["download_pages+document_edits"]);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(a.text()).toEqual(AFTER);
    expect(await d.rows()).toHaveLength(2);
  });

  it("the page can ask the replica for something as it hears of the body: a card's preview, say", async () => {
    const { w, d, a, join } = await start();
    join();
    const { context } = d.sessions.session("p") as unknown as { context: { onUpdate(listener: () => void): () => void } };
    const asked: Promise<unknown>[] = [];
    context.onUpdate(() => void asked.push(d.replica.read("SELECT count(*) AS rows FROM document_edits")));
    await bring(w, d);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(a.text()).toEqual(AFTER);
    // What was committed by then: the typing alone.
    expect(asked.length).toBeGreaterThan(0);
    expect(await Promise.all(asked)).toContainEqual([{ rows: 1 }]);
  });

  it.each([
    ["the pages open only", false],
    ["both kept offline", true],
  ])(
    "a write that fails twice leaves the page as it was, another page's body is stored, and the queue tries again after its backoff (%s)",
    async (_, pinned) => {
      const { w, d, a, join } = await start([page("p"), page("q")]);
      if (pinned) for (const id of ["p", "q"]) await d.queue!.pin({ kind: "page", id }, true);
      const close = d.queue!.viewPage("q");
      await d.settle();
      join();
      const before = await states(d);
      const seen = breakBodyWrite(d, { at: "commit", times: 2 });
      await bring(w, d, ["p", "q"]);
      expect(seen).toMatchObject({ broken: 2, applied: true });
      const failed = await states(d);
      expect(failed.p).toEqual({ version: before.p!.version, wanted: w.server.sequence("p"), reason: "network" });
      expect(failed.q).toEqual({ version: w.server.sequence("q"), wanted: null, reason: null });
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      expect(a.text()).toEqual(BEFORE);
      expect(await d.rows()).toHaveLength(1);
      // Editable meanwhile, and in its backoff the queue leaves the page alone.
      expect(a.insert(0, 0, "Now ").status).toBe("applied");
      await d.publish();
      await d.settle();
      expect((await states(d)).p).toEqual(failed.p);
      await w.time.advance(6 * 60_000);
      await d.publish();
      await d.settle();
      expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
      expect(a.text()).toEqual(["Now Alpha line Mine Mid line"]);
      close();
    },
  );

  it("under a page the sender stopped, the queue stores the body with what it calls for, and the page shows both, read-only", async () => {
    const { w, d, a, join } = await start();
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
    await d.settle();
    join();
    const seen = breakBodyWrite(d, { at: "commit", times: 0 });
    await bring(w, d);
    expect(seen.applied).toBe(false);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "rejected" });
    expect(a.text()).toEqual(AFTER);
    expect(await d.rows()).toHaveLength(2);
  });

  it("under a page whose build failed, the queue stores the body with what it calls for, and the next build shows both", async () => {
    const { w, d, a, join } = await start();
    const session = d.sessions.session("p")! as unknown as { build: () => void; retry: () => void };
    const build = session.build;
    // It read the page, and shows nothing.
    session.build = () => {};
    session.retry();
    await d.settle();
    join();
    await bring(w, d);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(await d.rows()).toHaveLength(2);
    session.build = build;
    session.retry();
    await d.settle();
    expect(a.text()).toEqual(AFTER);
  });

  it("a page that closes before its session applied the body has it stored by the queue, with what it calls for", async () => {
    const { w, d, a, join } = await start();
    // A reader keeps the page selected once the editor is closed.
    const close = d.queue!.viewPage("p");
    join();
    const { journal } = d.drafts;
    const queueBody = journal.queueBody.bind(journal);
    let closed = 0;
    journal.queueBody = (...args) => {
      const stored = queueBody(...args);
      closed++;
      a.close();
      return stored;
    };
    await bring(w, d);
    expect(closed).toBe(1);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(await d.rows()).toHaveLength(2);
    const b = d.open();
    await d.settle();
    expect(b.text()).toEqual(AFTER);
    close();
  });

  it("a page that opens while the queue waits to store its body applies the body itself, with what is typed meanwhile", async () => {
    const { w, d, a, join } = await start();
    a.close();
    await d.settle();
    const close = d.queue!.viewPage("p");
    await d.settle();
    join();
    let typed = 0;
    const type = () => {
      if (!typed++) expect(b.type(" late", 1).status).toBe("applied");
    };
    const go = holdUp(d, "liveSelection", 1, type);
    const brought = bring(w, d);
    await turns();
    const b = d.open();
    await turns();
    expect(b.text()).toEqual(BEFORE);
    go();
    await brought;
    expect(typed).toBeGreaterThan(0);
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(b.text()).toEqual(["Alpha line Mine Mid line late"]);
    expect(await d.recovered()).toBeUndefined();
    close();
  });

  /** What the queue asks the session, without the queue: `write` is its part, which refuses the body by default. */
  const asks = (d: Launch, body: FetchedBody = { bytes: Uint8Array.of(0, 0), version: "9" }, write: (asked: number) => boolean = () => false) => {
    const seen: { asked: number; answer?: boolean | string } = { asked: 0 };
    const { storeBody } = d.sessions.session("p") as unknown as { storeBody: EditingHold["store"] };
    void storeBody(body, function* (tx) {
      yield* tx.all("SELECT 1");
      return write(++seen.asked);
    }).then(
      (stored) => (seen.answer = stored ?? "again"),
      (error: Error) => (seen.answer = error.message),
    );
    return seen;
  };
  /** Holds up every write that `matches` from its `nth` on, as a database that answers later does, until `go`; then `during` runs as it begins. */
  const holdUp = (d: Launch, matches: string, nth = 1, during?: () => void) => {
    const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
    const write = replica.write.bind(replica);
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    let count = 0;
    replica.write = async (...args) => {
      if (!String(args[0]).includes(matches) || ++count < nth) return write(...args);
      await gate;
      const work = args[0] as (tx: WriteTransaction) => Task<unknown>;
      return write(function* (tx: WriteTransaction) {
        if (during) queueMicrotask(during);
        yield* tx.all("SELECT 1");
        return yield* work(tx);
      });
    };
    return () => go();
  };
  const turns = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  it("a body that comes while the page is built waits for the build: the queue is not told to ask again meanwhile", async () => {
    const { d, a } = await start();
    a.close();
    await d.settle();
    const go = holdUp(d, "readSession");
    d.open();
    const seen = asks(d);
    await turns();
    expect(seen).toEqual({ asked: 0 });
    go();
    await turns();
    expect(seen).toEqual({ asked: 1, answer: false });
  });

  it("a body under a page that takes no edits waits for the rows on their way before the queue asks again", async () => {
    const { w, d, a } = await start();
    const go = holdUp(d, "recoveryLocked");
    expect(a.type(" more", 1).status).toBe("applied");
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
    await turns();
    const seen = asks(d);
    await turns();
    expect(d.drafts.journal.pending("p")).toBe(true);
    expect(seen).toEqual({ asked: 0 });
    go();
    await turns();
    expect(d.drafts.journal.pending("p")).toBe(false);
    expect(seen).toEqual({ asked: 0, answer: "again" });
  });

  it("under a page the sender stopped, typing still on its way is stored first, and the body's repair carries all of it along", async () => {
    const { w, d, a, join } = await start();
    // The first of two rows is being written, the second waits in the journal.
    const go = holdUp(d, "recoveryLocked");
    for (const text of [" one", " two"]) expect(a.type(text, 1).status).toBe("applied");
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
    join();
    const brought = bring(w, d);
    await turns();
    go();
    await brought;
    expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
    expect(a.text()).toEqual(["Alpha line Mine Mid line one two"]);
    expect(await d.recovered()).toBeUndefined();
  });

  it("that refuses the body on its second try, once the page has applied it, leaves the page as it was", async () => {
    const { w, d, a, join } = await start();
    join();
    const seen = breakBodyWrite(d, { at: "commit" });
    const ask = asks(d, { bytes: w.server.snapshot("p").update, version: w.server.sequence("p") }, (asked) => asked === 1);
    await d.settle();
    expect(seen).toMatchObject({ broken: 1, applied: true });
    expect(ask).toEqual({ asked: 2, answer: false });
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(BEFORE);
    expect(await d.rows()).toHaveLength(1);
  });

  it("a read that comes while the body is on its way is not stored without it", async () => {
    const { w, d, a, join, more } = await start();
    join();
    const body = { bytes: w.server.snapshot("p").update, version: w.server.sequence("p") };
    more();
    const session = d.sessions.session("p") as unknown as { pull: (snapshot: boolean) => Promise<unknown> };
    let read: Promise<unknown> | undefined;
    breakBodyWrite(d, {
      at: "commit",
      broken: () => {
        w.fault.changes = w.fault.snapshot = undefined;
        read = session.pull(true);
      },
    });
    // Its second try, refused by the queue, leaves nothing of the body the read builds on.
    const go = holdUp(d, "recoveryLocked", 2);
    const ask = asks(d, body, (asked) => asked === 1);
    await turns();
    w.fault.changes = w.fault.snapshot = () => new ConnectionError("offline", { delivery: "unsent" });
    go();
    await read;
    await d.settle();
    expect(ask).toEqual({ asked: 2, answer: false });
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(BEFORE);
  });

  /** The page applies the body in the first try, and the person types on it before the second try has ended. */
  const typesOnIt = async (refused: boolean) => {
    const opened = await start([page("p"), page("q")]);
    const { w, d, a, join } = opened;
    const q = d.open("q");
    await d.settle();
    join();
    const seen = breakBodyWrite(d, { at: "commit", times: refused ? 1 : 2 });
    // The two tries, then the write of the other page's row, held up.
    const go = holdUp(d, "recoveryLocked", 3);
    const { journal } = d.drafts;
    const queueBody = journal.queueBody.bind(journal);
    journal.queueBody = (...args) => {
      const stored = queueBody(...args);
      void stored.catch(() => q.type(" other", 0));
      return stored;
    };
    const ask = asks(d, { bytes: w.server.snapshot("p").update, version: w.server.sequence("p") }, (asked) => {
      if (refused && asked > 1) throw new DownloadFenced();
      return true;
    });
    await turns();
    expect(seen).toMatchObject({ broken: refused ? 1 : 2, applied: true });
    expect(a.text()).toEqual(AFTER);
    expect(a.insert(0, 0, "Late ").status).toBe("applied");
    go();
    await d.settle();
    expect(ask.asked).toBe(2);
    return opened;
  };

  it("typing on a body whose write failed twice is not stored without it, however long the journal is busy with other pages", async () => {
    const { d } = await typesOnIt(false);
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
    expect((await d.rows()).map(({ typed }) => typed)).toEqual(["Mine "]);
  });

  it.each(["throws", "answers no"])(
    "typing on a body the queue refuses on its second try (it %s) is kept, and the page takes edits again, once the queue has stored the body",
    async (how) => {
      const { w, d, a, join } = await start();
      join();
      const queue = d.queue as unknown as { session: (pageId: string) => EditingHold | undefined };
      const session = queue.session.bind(queue);
      let asked = 0;
      queue.session = (pageId) => {
        const hold = session(pageId);
        return (
          hold && {
            applies: hold.applies,
            store: (body, write) =>
              hold.store(body, function* (tx) {
                if (++asked !== 2) return yield* write(tx);
                if (how === "throws") throw new DownloadFenced();
                return false;
              }),
          }
        );
      };
      const seen = breakBodyWrite(d, { at: "commit", broken: () => queueMicrotask(() => expect(a.insert(0, 0, "Late ").status).toBe("applied")) });
      await bring(w, d);
      expect(seen).toMatchObject({ broken: 1, applied: true });
      // The queue asked again at once, and the body is stored. No newer one comes.
      expect(asked).toBe(3);
      expect((await states(d)).p).toEqual({ version: w.server.sequence("p"), wanted: null, reason: null });
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
      w.fault.changes = w.fault.snapshot = undefined;
      d.sendContext.online = () => d.alive();
      for (let i = 0; i < 4; i++) {
        d.drafts.sender.resume();
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      expect(a.text()).toEqual(["Alpha line Mid line"]);
      expect(await d.recovered()).toBe("Mine Late ");
      expect(await d.rows()).toHaveLength(0);
    },
  );

  /** The queue refused the body on its second try with "Late " typed on it, and a read brings the body again. */
  const readAgain = async () => {
    const opened = await typesOnIt(true);
    const { w, d } = opened;
    // It builds on the repair, which went with the body: a stored page a row does not fit takes no edits.
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
    expect((await d.rows()).map(({ typed }) => typed)).toEqual(["Mine ", "Late "]);
    w.fault.changes = w.fault.snapshot = undefined;
    d.sendContext.online = () => d.alive();
    for (let i = 0; i < 4; i++) {
      d.drafts.sender.resume();
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
    expect(await d.rows()).toHaveLength(0);
    return opened;
  };

  it("typing on a body that was refused on its second try is kept: as recovery text, once a read brings the body again", async () => {
    const { d, a } = await readAgain();
    expect(a.text()).toEqual(["Alpha line Mid line"]);
    expect(await d.recovered()).toBe("Mine Late ");
  });

  // "Late " was typed in "Alpha line", which is on the page all the time. The message above the recovered text says that the
  // part of the page it was typed in is no longer there. Before the editor is switched on (README, Not yet supported).
  it.fails("FAULT: typing on a body that was refused on its second try goes back into its line, which is still there", async () => {
    const { a } = await readAgain();
    expect(a.text()[0]).toContain("Late ");
  });
});
