import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { world } from "./session-fixture";

/**
 * The naming row a body write journals (`recoverPlaceless`) passes the strict round's guard (`namingGuard`), or nothing
 * of the recovery is written: no naming row, no recovery text, the typed text as it was. What the body write names
 * passes the guard by construction, so the guard is made to refuse here.
 */

const refuse = vi.hoisted(() => ({ on: false, asked: 0 }));
vi.mock("../../../src/document/edit/strict", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/document/edit/strict")>();
  return {
    ...original,
    namingGuard: (input: Parameters<typeof original.namingGuard>[0]) => {
      refuse.asked++;
      return refuse.on ? "live" : original.namingGuard(input);
    },
  };
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  refuse.on = false;
  refuse.asked = 0;
  for (const release of cleanup.splice(0).reverse()) await release();
});

/** Typing in "Beta line", unsent, the page closed; then the browser deletes the paragraph and the newer body is stored. */
async function typedThenDeleted() {
  const w = await world(cleanup);
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [content.paragraph(null, "Alpha line"), content.paragraph(null, "Beta line")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.sendContext.online = () => false;
  expect(a.type(" ipadtyped").status).toBe("applied");
  await d.settle();
  a.close();
  await d.settle();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(peer)));
  const before = Y.encodeStateVector(peer);
  peer.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
  w.server.web("p", Y.encodeStateAsUpdate(peer, before));
  peer.destroy();
  return d;
}

for (const refused of [false, true]) {
  it(`the guard ${refused ? "refuses the naming row: nothing of the recovery is written" : "passes the naming row: the typing becomes recovery text"}`, async () => {
    const d = await typedThenDeleted();
    const rows = await d.allRows();
    refuse.on = refused;
    await d.download();
    expect(refuse.asked).toBe(1);
    if (refused) {
      expect((await d.allRows()).map(({ operation_id }) => operation_id)).toEqual(rows.map(({ operation_id }) => operation_id));
      expect(await d.recovered()).toBeUndefined();
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped"]);
    } else {
      expect((await d.allRows()).length).toBe(rows.length + 1);
      expect(await d.recovered()).toBe(" ipadtyped");
      expect((await d.edits()).map(({ typed }) => typed)).toEqual(["", ""]);
    }
  });
}
