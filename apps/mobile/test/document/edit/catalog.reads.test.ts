import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { appendDocumentEdit } from "../../../src/document/edit/journal";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { untold } from "./record-fixture";
import { author, RESTORED, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * A read whose group is written as the catalog changes (the edit README, "Storing a read", step 5): signed in again,
 * restored, or the server losing what the read brought, and what the browser does after it. After a sign-in a repair
 * is stored only together with the read it was made against, so a later change to the same text, or the server losing
 * it, still finds the repair's source. Then the rows are reconciled: an earlier row waiting, a second sign-in, a restore
 * right after, a kill right after the write. At the end every word is on the page or in the recovery text once, no
 * word of the browser is in the recovery text, and no row is left. From the second review's probes. A restore to
 * before a join the browser made too, while the settle it called for is unsent, loses the joined paragraph, with or
 * without a sign-in: pinned as `FAULT:` tests.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph } = content;
const p = (value: string) => paragraph(null, value);

function seed(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser that reads the server before each save. */
function browser(w: World) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const save = (change: (fragment: Y.XmlFragment) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => change(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  const textOf = (fragment: Y.XmlFragment, i: number) => (fragment.get(i) as Y.XmlElement).get(0) as Y.XmlText;
  return {
    extend: (i: number, value: string) => save((fragment) => textOf(fragment, i).insert(textOf(fragment, i).length, value)),
    join: (i: number) =>
      save((fragment) => {
        textOf(fragment, i - 1).insert(textOf(fragment, i - 1).length, textOf(fragment, i).toString());
        fragment.delete(i, 1);
      }),
  };
}
type Web = ReturnType<typeof browser>;

const join = (a: TestPane, index: number): Edit => ({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });

/** Every text block, depth first. */
function blocks(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return out;
}
const count = (value: string, piece: string) => value.split(piece).length - 1;

async function opened(w: World) {
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  return { d, a };
}

/**
 * Calls `before` as the session asks the journal to write a read's group, and `after` once it has asked: a catalog
 * change published in `before` is queued on the replica's writer ahead of the group's write.
 */
function atTheRead(d: Launch, before: () => void, after: () => void = () => {}) {
  const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
  const queueRead = journal.queueRead.bind(journal);
  let armed = true;
  journal.queueRead = (...args: unknown[]) => {
    if (!armed) return queueRead(...args);
    armed = false;
    before();
    const done = queueRead(...args);
    after();
    return done;
  };
  cleanup.push(async () => void (journal.queueRead = queueRead));
  return () => !armed;
}

/** Sends and reads until nothing is left to send. */
async function drain(w: World, d: Launch, rounds = 5) {
  d.setOnline(() => true);
  d.sendContext.online = () => true;
  for (let i = 0; i < rounds; i++) {
    await d.send();
    await w.time.advance(30_000);
    await d.settle();
  }
}

/** The words that are not once on the page or in the recovery text, a browser's word recovered, and rows left. */
async function wrong(w: World, d: Launch, words: readonly string[], options: { browserWord?: string; lostWithRestore?: boolean } = {}) {
  const page = blocks(w.server.doc("p")).join("|");
  const recovered = (await d.recovered()) ?? "";
  const out: string[] = [];
  for (const word of words) {
    const total = count(page, word) + count(recovered, word);
    // A restore to before the browser's change takes that change with it.
    if (word === options.browserWord && options.lostWithRestore && total === 0) continue;
    if (total !== 1) out.push(`${word} x${total}`);
  }
  if (options.browserWord && count(recovered, options.browserWord)) out.push(`${options.browserWord} recovered`);
  const left = (await d.rows()).length;
  if (left) out.push(`${left} rows left`);
  return { out, page, recovered };
}

describe("signed in again as a read is written, then the browser changes the page once more before the rows are reconciled", () => {
  const repairs: Record<string, { act: (a: TestPane, web: Web) => void; words: string[] }> = {
    "typing the browser's join follows": {
      act: (a, web) => {
        expect(a.type(" qtyped", 2).status).toBe("applied");
        web.join(2);
      },
      words: ["Beta", "qtyped"],
    },
    "a join the browser made too settles": {
      act: (a, web) => {
        expect(a.edit(join(a, 2)).status).toBe("applied");
        web.join(2);
      },
      words: ["Beta"],
    },
    "the browser's typing in a paragraph the iPad joined is rescued": {
      act: (a, web) => {
        expect(a.edit(join(a, 2)).status).toBe("applied");
        web.extend(2, " wbrowser");
      },
      words: ["Beta", "wbrowser"],
    },
  };
  const thens: Record<string, (web: Web) => void> = {
    "does nothing more": () => {},
    "joins the paragraph once more": (web) => web.join(1),
    "types on": (web) => web.extend(1, " wmore"),
  };
  for (const strict of [false, true])
    for (const [name, { act, words }] of Object.entries(repairs))
      for (const [then, more] of Object.entries(thens))
        for (const signedIn of [false, true])
          it(`${name}; ${signedIn ? "signed in again" : "no sign-in"}; the browser ${then}${strict ? " (strict)" : ""}`, async () => {
            const w = await world(cleanup, undefined, { strict });
            seed(w, [p("Zero line"), p("Alpha line"), p("Beta line"), p("Gamma line")]);
            const { d, a } = await opened(w);
            d.setOnline(() => false);
            d.sendContext.online = () => false;
            const web = browser(w);
            act(a, web);
            await d.settle();
            let changing: Promise<unknown> | undefined;
            const hit = atTheRead(d, () => {
              if (signedIn) changing = d.publish({ session: "session-2" });
            });
            d.setOnline(() => true);
            await w.time.advance(30_000);
            await changing;
            await d.settle();
            expect(hit()).toBe(true);
            d.setOnline(() => false);
            more(web);
            await drain(w, d);
            const all = ["Zero", "Alpha", "Gamma", ...words, ...(then === "types on" ? ["wmore"] : [])];
            const result = await wrong(w, d, all, { browserWord: "wbrowser" });
            expect(result.out, JSON.stringify(result)).toEqual([]);
          });
});

/** The iPad's change and the browser's, with what the person typed and every word that must stay once. */
const repairs: Record<string, { act: (a: TestPane, web: Web) => void; words: string[] }> = {
  "the browser's typing rescued": {
    act: (a, web) => {
      expect(a.edit(join(a, 1)).status).toBe("applied");
      web.extend(1, " wbrowser");
    },
    words: ["Alpha", "Beta", "wbrowser", "Gamma"],
  },
  "typing that follows the browser's join": {
    act: (a, web) => {
      expect(a.type(" qtyped", 1).status).toBe("applied");
      web.join(1);
    },
    words: ["Alpha", "Beta", "qtyped", "Gamma"],
  },
  "a join the browser made too": {
    act: (a, web) => {
      expect(a.edit(join(a, 1)).status).toBe("applied");
      web.join(1);
    },
    words: ["Alpha", "Beta", "Gamma"],
  },
  "a join the browser made too, with the browser's typing rescued": {
    act: (a, web) => {
      expect(a.edit(join(a, 1)).status).toBe("applied");
      web.extend(1, " wbrowser");
      web.join(1);
    },
    words: ["Alpha", "Beta", "wbrowser", "Gamma"],
  },
};

/**
 * The page as `repair` leaves it with the iPad offline, then a read whose group is written after `change` ran (from
 * `atTheRead`); the person types " qlate" as the group is asked for.
 */
async function aroundTheRead(
  strict: boolean,
  repair: (typeof repairs)[string],
  change: (w: World, d: Launch, backup: Uint8Array) => Promise<unknown> | undefined,
  options: { kill?: boolean } = {},
) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, [p("Alpha line"), p("Beta line"), p("Gamma line")]);
  const opening = await opened(w);
  let d = opening.d;
  const a = opening.a;
  const backup = w.server.snapshot("p").update;
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  repair.act(a, browser(w));
  await d.settle();
  let changing: Promise<unknown> | undefined;
  let typed = "";
  const hit = atTheRead(
    d,
    () => {
      changing = change(w, d, backup);
    },
    () => {
      typed = a.type(" qlate", (a.view?.blocks.length ?? 1) - 1).status;
    },
  );
  d.setOnline(() => true);
  await w.time.advance(30_000);
  await changing;
  if (options.kill) {
    // Killed as soon as the group's write is done, before the session rebuilds; the relaunch builds the page again.
    await d.drafts.journal.settled();
    d.kill();
    d = await w.launch();
    d.setOnline(() => true);
    d.open();
  }
  await d.settle();
  expect(hit()).toBe(true);
  return { w, d, a, backup, words: [...repair.words, ...(typed === "applied" ? ["qlate"] : [])] };
}

describe("the server loses what a read brought, without a new restore generation, as the read is written", () => {
  for (const strict of [false, true])
    for (const [name, repair] of Object.entries(repairs))
      for (const signedIn of [false, true])
        it(`${name}; ${signedIn ? "signed in again" : "no sign-in"}${strict ? " (strict)" : ""}`, async () => {
          const { w, d, words } = await aroundTheRead(strict, repair, (w, d, backup) => {
            const changing = signedIn ? d.publish({ session: "session-2" }) : undefined;
            w.server.restore("p", backup);
            return changing;
          });
          await drain(w, d);
          const result = await wrong(w, d, words, { browserWord: "wbrowser", lostWithRestore: true });
          expect(result.out, JSON.stringify(result)).toEqual([]);
        });
});

describe("a read stored with its repair after a sign-in, then the reconciliation", () => {
  for (const strict of [false, true])
    for (const [name, repair] of Object.entries(repairs)) {
      for (const [waiting, row] of [
        ["an earlier session", { session: "an earlier session", generation: undefined }],
        ["an earlier generation", { session: "session", generation: "an earlier generation" }],
      ] as const)
        it(`${name}; an editor row of ${waiting} waits${strict ? " (strict)" : ""}`, async () => {
          const { w, d, words } = await aroundTheRead(strict, repair, (w, d) => {
            const other = author();
            cleanup.push(async () => other.destroy());
            const update = other.append("qearlier");
            void d.replica.write((tx) =>
              appendDocumentEdit(tx, {
                pageId: "p",
                operationId: w.newId(),
                session: row.session,
                generation: row.generation ?? w.catalog.generation,
                update,
                typed: "qearlier",
                record: untold("qearlier"),
              }),
            );
            return d.publish({ session: "session-2" });
          });
          await drain(w, d);
          const result = await wrong(w, d, [...words, "qearlier"], { browserWord: "wbrowser" });
          expect(result.out, JSON.stringify(result)).toEqual([]);
        });

      // The read and its repair are left out for the earlier generation's row; the server then loses the browser's change.
      it(`${name}; an editor row of an earlier generation waits, and the server loses what the read brought${strict ? " (strict)" : ""}`, async () => {
        const { w, d, words } = await aroundTheRead(strict, repair, (w, d, backup) => {
          const other = author();
          cleanup.push(async () => other.destroy());
          const update = other.append("qearlier");
          void d.replica.write((tx) =>
            appendDocumentEdit(tx, {
              pageId: "p",
              operationId: w.newId(),
              session: "session",
              generation: "an earlier generation",
              update,
              typed: "qearlier",
              record: untold("qearlier"),
            }),
          );
          const changing = d.publish({ session: "session-2" });
          w.server.restore("p", backup);
          return changing;
        });
        await drain(w, d);
        const result = await wrong(w, d, [...words, "qearlier"], { browserWord: "wbrowser", lostWithRestore: true });
        expect(result.out, JSON.stringify(result)).toEqual([]);
      });

      it(`${name}; signed in twice${strict ? " (strict)" : ""}`, async () => {
        const { w, d, words } = await aroundTheRead(strict, repair, (_w, d) => d.publish({ session: "session-2" }));
        await d.publish({ session: "session-3" });
        await d.settle();
        await drain(w, d);
        const result = await wrong(w, d, words, { browserWord: "wbrowser" });
        expect(result.out, JSON.stringify(result)).toEqual([]);
      });

      // The settle a join the browser made too calls for is a row of this iPad, stored after the sign-in with the read
      // and kept since it is unsent; the restore takes the read and the browser's copy away, and the settle, sent with
      // the iPad's join, deletes the iPad's copy too: "Beta line" is on no device (the README, "Not yet supported",
      // "Repair rows across a restore lose text"). `main` drops a read whose catalog moved on and makes no repair, so
      // it keeps "Beta line" in this order, and loses it as here without the sign-in (below).
      for (const signedIn of [true, false]) {
        const loses = name.startsWith("a join the browser made too");
        (loses ? it.fails : it)(
          `${loses ? "FAULT: " : ""}${name}; the server restored to before the browser's change ${signedIn ? "right after the sign-in" : "with the rows unsent, no sign-in"}${strict ? " (strict)" : ""}`,
          async () => {
            const { w, d, backup, words } = await aroundTheRead(strict, repair, (_w, d) => {
              if (signedIn) return d.publish({ session: "session-2" });
              // The rows stay unsent until the restore.
              d.setOnline(() => false);
              d.sendContext.online = () => false;
              return undefined;
            });
            w.server.restoreGeneration(RESTORED, new Map([["p", backup]]));
            await d.publish({ generation: RESTORED });
            await d.download();
            await d.settle();
            await drain(w, d);
            const result = await wrong(w, d, words, { browserWord: "wbrowser", lostWithRestore: true });
            expect(result.out, JSON.stringify(result)).toEqual([]);
          },
        );
      }

      it(`${name}; killed right after the read's write, and the build after the relaunch${strict ? " (strict)" : ""}`, async () => {
        const { w, d, words } = await aroundTheRead(strict, repair, (_w, d) => d.publish({ session: "session-2" }), { kill: true });
        await drain(w, d);
        const result = await wrong(w, d, words, { browserWord: "wbrowser" });
        expect(result.out, JSON.stringify(result)).toEqual([]);
      });
    }
});

/**
 * The page closes while a read's group is written, the read having found that the server lost text this iPad saw: the
 * closed build journals nothing of what the server lost (`restoreLost` runs only for a build that is still there), and
 * the build of the page opened again finds the loss from the stored read and sends the text back once.
 */
describe("the page closes while a read that found a loss is written", () => {
  for (const strict of [false, true])
    it(`nothing the server lost is journaled for the closed build; opened again, it is sent back once${strict ? " (strict)" : ""}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Alpha line"), p("Beta line")]);
      const { d, a } = await opened(w);
      const backup = w.server.snapshot("p").update;
      const web = browser(w);
      web.extend(0, " wbrowser");
      await w.time.advance(30_000);
      await d.settle();
      expect(a.text()).toEqual(["Alpha line wbrowser", "Beta line"]);
      // The server loses the browser's typing, in the same restore generation.
      w.server.restore("p", backup);
      let rows: Awaited<ReturnType<Launch["rows"]>> | undefined;
      const hit = atTheRead(
        d,
        () => a.close(),
        () => void d.drafts.journal.settled().then(async () => (rows = await d.rows())),
      );
      await w.time.advance(30_000);
      await d.settle();
      expect(hit()).toBe(true);
      expect(rows).toEqual([]);
      // Nothing journaled for the closed build (left open, it journals the lost typing here and sends it back at once).
      expect((await d.allRows()).filter(({ origin }) => origin === "local")).toEqual([]);
      expect(blocks(w.server.doc("p"))).toEqual(["Alpha line", "Beta line"]);
      const b = d.open();
      await drain(w, d);
      expect(blocks(w.server.doc("p"))).toEqual(["Alpha line wbrowser", "Beta line"]);
      expect(b.text()).toEqual(["Alpha line wbrowser", "Beta line"]);
      expect(await d.rows()).toEqual([]);
    });
});
