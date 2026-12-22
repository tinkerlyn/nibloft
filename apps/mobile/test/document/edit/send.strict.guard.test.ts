import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, world, type World } from "./session-fixture";

/**
 * The guard on the naming row (send.ts, `strictRound`): before the row is written, every range it names must belong to
 * one of this iPad's Yjs clients and every unit must be deleted in the server's state with the batch applied. The
 * planner checks both itself, so here it is made to name too much: the sender's own check must catch it, write nothing
 * and fall back, counted under `guard`.
 */

const wrong = vi.hoisted(() => ({ range: undefined as ((own: ReadonlySet<number>) => { client: number; clock: number; len: number }) | undefined }));
vi.mock("../../../src/document/edit/strict", async (original) => {
  const actual = await original<typeof import("../../../src/document/edit/strict")>();
  return {
    ...actual,
    planNames: (input: Parameters<typeof actual.planNames>[0]) => {
      const plan = actual.planNames(input);
      if (!plan || !wrong.range) return plan;
      const named = [...plan.named, wrong.range(input.own)];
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

/** The list case: "three" typed into a list the browser deletes, after " x" the server holds in "Intro". */
async function listDeleted(w: World) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("Intro"), node("bulletList", {}, li("one"), li("two"))]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch({ strict: true });
  await d.download();
  const a = d.open();
  await d.settle();
  a.type(" x", 0);
  await d.send();
  d.setOnline(() => false);
  a.enter();
  a.type("three");
  await d.settle();
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const before = Y.encodeStateVector(web.doc);
  web.doc.transact(() => web.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1));
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  d.setOnline(() => true);
  return { d, a };
}

describe("the guard on the naming row", () => {
  for (const [why, range] of [
    ["a unit the server still shows", (own: ReadonlySet<number>) => ({ client: [...own][0]!, clock: 0, len: 1 })],
    ["a client that is not this iPad's", () => ({ client: 4242, clock: 0, len: 1 })],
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
