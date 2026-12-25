import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { readSearchedRows } from "../../../src/document/edit/shown";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { Row } from "../../../src/storage/driver";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

/**
 * The download queue's write of a newer Document body (the edit README, "A body stored under unsent rows"): for a page
 * without unsent editor rows of the catalog's session and generation it changes the replica exactly as the queue
 * without `followBody` does, which is the queue on `main`: two iPads on one server, one with the rebuild and one
 * without, store the same newer body, and every row the write adds, changes or deletes is compared byte for byte.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph } = content;

type Rows = Map<string, string[]>;

/** Every row of every table, as JSON with bytes in base64, by table. */
async function dump(d: Launch): Promise<Rows> {
  const tables = await d.replica.read<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const rows: Rows = new Map();
  for (const { name } of tables) {
    const all = await d.replica.read<Row>(`SELECT * FROM "${name}"`);
    rows.set(
      name,
      all.map((row) => JSON.stringify(row, (_key, value: unknown) => (value instanceof Uint8Array ? `bytes:${Buffer.from(value).toString("base64")}` : value))),
    );
  }
  return rows;
}

/** What changed between two dumps: rows that went and rows that came, by table, each sorted. */
function changes(before: Rows, after: Rows) {
  const out: Record<string, { gone: string[]; came: string[] }> = {};
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const was = [...(before.get(name) ?? [])];
    const now = [...(after.get(name) ?? [])];
    const came = now.filter((row) => {
      const at = was.indexOf(row);
      if (at < 0) return true;
      was.splice(at, 1);
      return false;
    });
    if (was.length || came.length) out[name] = { gone: was.sort(), came: came.sort() };
  }
  return out;
}

/**
 * The search index records which of the page's rows it holds as the body's version and a digest of the rows' IDs, which
 * are random on each iPad. When the record is exactly the one for this iPad's own rows and stored body, it is written as
 * "own rows", so that two iPads can be compared; any other record stays as it is, and the comparison fails.
 */
async function searchedRows(d: Launch, rows: string[]) {
  const [stored] = await d.replica.read<{ version: string }>("SELECT version FROM download_pages WHERE page_id = 'p'");
  const held = await d.replica.readSnapshot(function* (tx) {
    return (yield* readSearchedRows(tx, "p"))?.rows;
  });
  const own = held && JSON.stringify({ page_id: "p", entry_key: "searched", target_id: `${stored!.version}+${held}` });
  return rows.map((row) => (row === own ? "own rows" : row));
}

/** The changes the queue's write of the server's newer body makes on an iPad that has the page closed. */
async function bodyWrite(d: Launch) {
  const before = await dump(d);
  const close = d.queue!.viewPage("p");
  await d.settle();
  close();
  await d.settle();
  const changed = changes(before, await dump(d));
  if (changed.search_links) changed.search_links.came = await searchedRows(d, changed.search_links.came);
  return changed;
}

/** Two iPads on one server, the first with `followBody`, the second without, each with the page's first body. */
async function pair() {
  const w = await world(cleanup);
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [paragraph(null, "Alpha line"), paragraph(null, "Beta line")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const other = w.device();
  const ipads = [await w.launch({ realQueue: true }), await other.launch({ realQueue: true, followBodies: false })];
  for (const d of ipads) {
    const close = d.queue!.viewPage("p");
    await d.settle();
    close();
    await d.settle();
  }
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  return { w, ipads, web };
}

/** The browser joins "Beta line" into "Alpha line". */
function join(w: World, web: ReturnType<typeof author>) {
  const before = Y.encodeStateVector(web.doc);
  const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
  web.doc.transact(() => {
    const into = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    into.insert(into.length, ((fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText).toString());
    fragment.delete(1, 1);
  });
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
}

describe("the body write of a page without unsent editor rows is byte for byte the queue's without followBody", () => {
  const kinds = async (d: Launch) => (await d.allRows()).map(({ origin, acknowledged }) => `${origin}:${acknowledged}`);
  // `rows`: the kinds of row each iPad holds before the write, each at least once (`origin:acknowledged`); the iPads
  // act one after the other on one server, so the second can hold the first's rows as server state too.
  const cases: { what: string; before: (w: World, d: Launch, web: ReturnType<typeof author>) => Promise<void>; rows: string[] }[] = [
    { what: "no rows", before: async () => {}, rows: [] },
    {
      what: "only rows the server acknowledged",
      before: async (_w, d) => {
        const a = d.open();
        await d.settle();
        a.type(" sent");
        await d.settle();
        await d.send();
        a.close();
        await d.settle();
      },
      rows: ["local:1"],
    },
    {
      what: "only a row of server state a pull stored",
      before: async (w, d, web) => {
        const a = d.open();
        await d.settle();
        web.receive(w.server.snapshot("p").update);
        w.server.web("p", web.append("Gamma"));
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        a.close();
        await d.settle();
      },
      rows: ["remote:1"],
    },
    {
      what: "unsent editor rows of a catalog session that ended (they wait for the sender's reconciliation)",
      before: async (w, d) => {
        const a = d.open();
        await d.settle();
        d.sendContext.online = () => false;
        a.type(" waiting");
        await d.settle();
        a.close();
        await d.settle();
        await d.publish({ session: "session-2" });
        await d.settle();
        void w;
      },
      rows: ["local:0"],
    },
    {
      what: "unsent editor rows on a page whose draft has not retired (they keep the drafts' lifecycle)",
      before: async (w, d) => {
        const a = d.open();
        await d.settle();
        d.sendContext.online = () => false;
        a.type(" waiting");
        await d.settle();
        a.close();
        await d.settle();
        await d.replica.write(function* (tx) {
          yield* tx.run(
            { table: "document_drafts", key: "p" },
            "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('p', 'create-1', ?, ?, NULL)",
            [w.catalog.session, w.catalog.generation],
          );
        });
      },
      rows: ["local:0"],
    },
  ];

  for (const { what, before, rows } of cases) {
    it(`${what}: the browser's join stored the same, row by row`, async () => {
      const { w, ipads, web } = await pair();
      for (const d of ipads) {
        await before(w, d, web);
        expect([...new Set(await kinds(d))].filter((kind) => kind !== "remote:1" || rows.includes(kind)).sort()).toEqual([...rows].sort());
      }
      web.receive(w.server.snapshot("p").update);
      join(w, web);
      const [followed, plain] = [await bodyWrite(ipads[0]!), await bodyWrite(ipads[1]!)];
      expect(Object.keys(followed)).toContain("download_pages");
      expect(followed).toEqual(plain);
      for (const d of ipads) {
        const stored = await d.stored();
        expect(paragraphs(stored)).toEqual(paragraphs(w.server.doc("p")));
        stored.destroy();
      }
    });
  }

  it("unsent editor rows: the write with followBody adds the repair, the one without does not", async () => {
    const { w, ipads, web } = await pair();
    for (const d of ipads) {
      const a = d.open();
      await d.settle();
      d.sendContext.online = () => false;
      a.type(" ipadtyped");
      await d.settle();
      a.close();
      await d.settle();
    }
    join(w, web);
    const [followed, plain] = [await bodyWrite(ipads[0]!), await bodyWrite(ipads[1]!)];
    expect(followed.document_updates?.came).toHaveLength(1);
    expect(plain.document_updates).toBeUndefined();
    expect(followed).not.toEqual(plain);
  });
});
