import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, world, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * The guard on the naming row (send.ts, `strictRound`): before the row is written, every unit it names must have been
 * inserted by one of the batch's own rows (editor rows that carry no server state) and must be deleted in the server's
 * state with the batch applied. The planner checks both itself, so here it is made to name too much: the sender's own
 * check must catch it, write nothing and fall back, counted under `guard`.
 */

type Range = { client: number; clock: number; len: number };
type Rows = Parameters<typeof import("../../../src/document/edit/strict").planNames>[0]["rows"];
const wrong = vi.hoisted(() => ({ range: undefined as ((rows: Rows) => Range) | undefined }));
vi.mock("../../../src/document/edit/strict", async (original) => {
  const actual = await original<typeof import("../../../src/document/edit/strict")>();
  return {
    ...actual,
    planNames: (input: Parameters<typeof actual.planNames>[0]) => {
      const plan = actual.planNames(input);
      if (!plan || !wrong.range) return plan;
      const named = [...plan.named, wrong.range(input.rows)];
      return { ...plan, named, names: actual.namingUpdate(named), guard: undefined };
    },
  };
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  wrong.range = undefined;
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const li = (value: string) => node("listItem", {}, p(value));

/**
 * The list case: "three" typed into a list the browser deletes, " y" typed into "Intro" in the same rows, and " x"
 * typed into "Other" and sent before, which the browser deletes with the list.
 */
async function listDeleted(w: World) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("Intro"), p("Other"), node("bulletList", {}, li("one"), li("two"))]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch({ strict: true });
  await d.download();
  const a = d.open();
  await d.settle();
  a.type(" x", 1);
  await d.send();
  d.setOnline(() => false);
  a.type(" y", 0);
  a.enter();
  a.type("three");
  await d.settle();
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const before = Y.encodeStateVector(web.doc);
  web.doc.transact(() => web.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 2));
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  d.setOnline(() => true);
  return { d, a };
}

/** The first unit of the batch's own rows whose text is `piece`. */
function unitOf(rows: Rows, piece: string): Range {
  for (const row of rows) {
    if (!row.own) continue;
    for (const struct of Y.decodeUpdate(row.bytes).structs) {
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentString && struct.content.str.includes(piece))
        return { client: struct.id.client, clock: struct.id.clock + struct.content.str.indexOf(piece), len: 1 };
    }
  }
  throw new Error(`No own unit holds ${piece}`);
}

describe("the guard on the naming row", () => {
  for (const [why, range] of [
    ["a unit the server still shows", (rows: Rows) => unitOf(rows, "y")],
    ["a client that is not this iPad's", () => ({ client: 4242, clock: 0, len: 1 })],
    // " x" was typed by this iPad's client and sent earlier; the browser deleted it. No row of the batch inserted it.
    ["a unit of this iPad's client no row of the batch inserted, deleted on the server", (rows: Rows) => ({ ...unitOf(rows, "y"), clock: 0 })],
  ] as const) {
    it(`a plan naming ${why}: nothing is written, the rows go without strict, counted as guard`, async () => {
      const w = await world(cleanup, undefined, { strict: true });
      const { d } = await listDeleted(w);
      wrong.range = range;
      await d.send();
      await d.settle();
      expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 0, recovered: 0, fallbacks: { guard: 1 } });
      // Nothing written: no naming row, no recovery text; the rows went as they were and were taken.
      expect(await d.recovered()).toBeUndefined();
      expect(await d.rows()).toEqual([]);
      // A naming row holds deletions only: no update the server took is one.
      expect(w.server.accepted.filter(({ update }) => !Y.decodeUpdate(Buffer.from(update, "base64url")).structs.length)).toEqual([]);
      // The fallback loses what nothing accounted for, as before strict mode: the typing went with the list.
      expect(w.server.strictChecks.map(({ refused }) => refused?.reason)).toEqual([undefined, "arrives_deleted"]);
    });
  }
});
