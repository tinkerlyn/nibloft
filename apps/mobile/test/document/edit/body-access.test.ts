import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { setHeadBlock } from "../../../src/document/edit/journal";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { holdDocumentEdits, releaseDocumentEdits } from "../../../src/policy/document-access";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { finishSearchPurges } from "../../../src/search/indexing";
import { purgeHeldDocumentCaches } from "../../../src/sync/catalog";
import { breakBodyWrite } from "./body-fault";
import { scanReplica } from "./replica-scan";
import { author, occurrences, paragraphs, RESTORED, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Access that ends, another sign-in, a restore and Discard around the write that stores a newer body under the open page
 * (the edit README, "A body stored under an open page"): that write now carries the repair and the recovery text too, and
 * nothing of the page may stay on the iPad because of it but the person's own words. Bodies come from the real download
 * queue. The iPad has unsent typing in "Mid midword", which a browser joins into the line above or deletes: with the
 * body come a repair, or recovery text.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Act = "joins" | "deletes";
const WHEN = ["before the write", "as the page applies the body", "between its two tries", "after both tries failed", "after the write"] as const;
type When = (typeof WHEN)[number];
/** The browser's words, before and after its change. */
const others = ["oldword", "midword", "newword"];

async function start(act: Act) {
  const w = await world(cleanup, undefined, { strict: true });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (edit: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(edit);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha oldword", "Mid midword"].map((line) => content.paragraph(null, line)),
    ),
  );
  const d = await w.launch({ realQueue: true });
  // The page reads nothing itself, and nothing is sent, until `finish`.
  w.fault.changes = w.fault.snapshot = () => new ConnectionError("offline", { delivery: "unsent" });
  d.sendContext.online = () => false;
  const a = d.open();
  await d.settle();
  save(() => {
    const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    first.insert(first.length, act === "joins" ? " newword Mid midword" : " newword");
    lines.delete(1, 1);
  });
  expect(a.insert(1, 0, "mineword ").status).toBe("applied");
  await d.settle();
  return { w, d, a };
}

/** The download queue knows of the newer body, and fetches it as the catalog changes. */
async function bring(w: World, d: Launch) {
  await d.replica.write((tx) =>
    tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET wanted_version = ? WHERE page_id = 'p'", [w.server.sequence("p")]),
  );
  await d.publish();
  await d.settle();
}

/** Brings the body, and makes `change` once, at `when`. */
async function during(w: World, d: Launch, when: When, change: () => Promise<unknown>) {
  const changes: Promise<unknown>[] = [];
  let over = false;
  const now = () => void (over || changes.push(change()));
  if (when === "before the write") {
    // Fetched already: the queue's checks inside the write are what is left.
    const { journal } = d.drafts;
    const queueBody = journal.queueBody.bind(journal);
    journal.queueBody = (...args) => {
      if (!changes.length) now();
      return queueBody(...args);
    };
  }
  const tries = when === "between its two tries" ? 1 : when === "after both tries failed" ? 2 : 0;
  const seen = breakBodyWrite(d, {
    at: "commit",
    times: tries,
    // Outside the write's callback, and ahead of what the journal does next.
    broken: () => void (seen.broken === tries && queueMicrotask(now)),
    applied: when === "as the page applies the body" ? now : undefined,
  });
  await bring(w, d);
  if (when === "after the write") now();
  await Promise.all(changes);
  await d.settle();
  expect(changes.length).toBe(1);
  over = true;
  expect(seen.applied).toBe(when !== "before the write");
  await finishSearchPurges(d.replica);
}

/** Everything works again, until nothing is left to send. */
async function finish(w: World, d: Launch) {
  w.fault.changes = w.fault.snapshot = undefined;
  d.sendContext.online = () => d.alive();
  for (let i = 0; i < 4; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  expect(await d.rows()).toEqual([]);
  expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  return { page: paragraphs(w.server.doc("p")).join("|"), recovered: (await d.recovered()) ?? "" };
}

describe.each(["joins", "deletes"] as const)("a browser %s the paragraph of unsent typing, and with the body", { timeout: 30_000 }, (act) => {
  describe.each(WHEN)("%s", (when) => {
    it("access ends: only the typing is left, once, in the recovery text", async () => {
      const { w, d } = await start(act);
      await during(w, d, when, () => d.publish({ frames: [] }));
      expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
      expect(await d.allRows()).toEqual([]);
      expect(await d.edits()).toEqual([]);
      expect(await d.head()).toBeUndefined();
      expect(await scanReplica(d.replica, others)).toEqual([]);
      expect(await d.recovered()).toBe("mineword ");
      expect(await scanReplica(d.replica, ["mineword"])).toEqual(["sync_detached_updates.bytes"]);
    });

    it("the page goes to the trash: nothing of other people's is left, and the typing is there once", async () => {
      const { w, d } = await start(act);
      await during(w, d, when, () => d.publish({ frames: [], trash: ["p"] }));
      expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
      // The person's rows wait for the page to come back, the repair among them.
      expect((await d.allRows()).filter(({ origin, acknowledged }) => origin !== "local" || acknowledged)).toEqual([]);
      expect(await scanReplica(d.replica, others)).toEqual([]);
      const typed = (await d.edits()).map(({ typed }) => typed).join("");
      expect([typed, (await d.recovered()) ?? ""].sort()).toEqual(["", "mineword "]);
    });

    it("the page's unsent edits are locked: its rows stay as they were stored, and released, the typing is kept once", async () => {
      const { w, d } = await start(act);
      const stored = () =>
        d.replica.read("SELECT operation_id, bytes, typed FROM document_updates JOIN document_edits USING (page_id, operation_id) ORDER BY sequence");
      let locked: Awaited<ReturnType<typeof stored>> = [];
      await during(w, d, when, async () => {
        await d.replica.write(function* (tx) {
          yield* holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation);
          yield* purgeHeldDocumentCaches(tx, ["p"], w.time.real());
        });
        locked = await stored();
      });
      expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
      // Nothing of the body that came, the repair it calls for or its recovery text joins them.
      expect(await stored()).toEqual(locked);
      expect(await d.replica.read("SELECT operation_id FROM document_updates")).toHaveLength(locked.length);
      // The page can still be read: what the server has is on the iPad, and the locked typing isn't in it.
      const shown = /^(download_pages|replica_search_entries)\./;
      expect((await scanReplica(d.replica, others)).filter((place) => !shown.test(place))).toEqual([]);
      expect((await scanReplica(d.replica, ["mineword"])).filter((place) => shown.test(place))).toEqual([]);
      await d.replica.write((tx) => releaseDocumentEdits(tx, "p"));
      await bring(w, d);
      const { page, recovered } = await finish(w, d);
      expect(occurrences(`${page} ${recovered}`, "mineword"), JSON.stringify({ page, recovered })).toBe(1);
      expect(occurrences(page, "newword")).toBe(1);
      for (const word of others) expect(occurrences(recovered, word)).toBe(0);
    });

    it.each([
      { what: "signed in again", change: { session: "session-2" } },
      { what: "the server is restored", change: { generation: RESTORED } },
    ])("$what: the typing is kept once", async ({ change }) => {
      const { w, d } = await start(act);
      await during(w, d, when, async () => {
        if (change.generation) w.server.restoreGeneration(change.generation);
        await d.publish(change);
      });
      const { page, recovered } = await finish(w, d);
      expect(occurrences(`${page} ${recovered}`, "mineword"), JSON.stringify({ page, recovered })).toBe(1);
      expect(occurrences(page, "newword")).toBe(1);
      for (const word of others) expect(occurrences(recovered, word)).toBe(0);
    });

    it("the sender's refusal and Discard: no row is left, and nothing of the typing is sent", async () => {
      const { w, d } = await start(act);
      await during(w, d, when, async () => {
        await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
        await d.drafts.discardEdits("p");
        d.sessions.session("p")!.retry();
      });
      expect(await d.allRows()).toEqual([]);
      const { page, recovered } = await finish(w, d);
      expect(page).toBe(act === "joins" ? "Alpha oldword newword Mid midword" : "Alpha oldword newword");
      expect(["", "mineword "]).toContain(recovered);
    });
  });

  it.each(["then Discard", "Discard first"])("the page is stopped by a refusal, %s: no row is left, and nothing of the typing is sent", async (order) => {
    const { w, d } = await start(act);
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
    await d.settle();
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "rejected" });
    const discard = async () => {
      await d.drafts.discardEdits("p");
      d.sessions.session("p")!.retry();
    };
    if (order === "then Discard") {
      const seen = breakBodyWrite(d, { at: "commit", times: 0 });
      await bring(w, d);
      // The page takes no edits: the queue stored the body with what it calls for, a repair or a naming row.
      expect(seen.applied).toBe(false);
      expect(await d.allRows()).toHaveLength(2);
      await discard();
    } else await Promise.all([discard(), bring(w, d)]);
    await d.settle();
    expect(await d.allRows()).toEqual([]);
    const { page, recovered } = await finish(w, d);
    expect(page).toBe(act === "joins" ? "Alpha oldword newword Mid midword" : "Alpha oldword newword");
    expect(recovered).toBe(act === "deletes" && order === "then Discard" ? "mineword " : "");
  });
});
