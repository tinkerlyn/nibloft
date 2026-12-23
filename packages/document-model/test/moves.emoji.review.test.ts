import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { agree, apply, base, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/** Review of pull request 84: places where half of an emoji still counts. Each scene has to end as with two letters for each emoji. */
const [SMILE, GRIN, PARTY, OTHER] = ["\u{1F600}", "\u{1F603}", "\u{1F389}", "\u{1F789}"]; // 😀😃 share the first half, 🎉🞉 the second
const LETTERS: Record<string, string> = { [SMILE]: "Vv", [GRIN]: "Ww", [PARTY]: "Xx", [OTHER]: "Yy" };
const inLetters = (text: string) => text.replace(/[\u{10000}-\u{10FFFF}]/gu, (emoji) => LETTERS[emoji]!);
type InText = (value: string) => string;
function ends(run: (text: InText) => string[], wanted: string[]) {
  expect(run(inLetters), "with letters").toEqual(wanted.map(inLetters));
  expect(run((text) => text), "with emoji").toEqual(wanted);
}
const line = (text: string) => {
  const node = new Y.XmlElement("paragraph");
  const child = new Y.XmlText();
  child.insert(0, text);
  node.insert(0, [child]);
  return node;
};
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
function page(...lines: string[]) {
  const origin = base(...lines);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  const ok = (intent: Parameters<typeof apply>[1]) => expect(apply(device.model, intent)).toMatchObject({ ok: true });
  const type = (block: number, at: number, text: string, to = at) =>
    ok({ type: "replaceText", range: { from: { block: ref(device, block), offset: at }, to: { block: ref(device, block), offset: to } }, text });
  const join = (block: number) => ok({ type: "joinBlocks", block: ref(device, block - 1), next: ref(device, block) });
  const finish = () => {
    send(web, server);
    for (let k = 0; k < 2; k++) {
      pull(device, server);
      send(device.doc, server);
    }
    send(server, web);
    send(server, device.doc);
    return agree(server, web, device.doc)!;
  };
  return { server, web, device, ok, type, join, finish };
}

/** The iPad types `own` into `before`+`after` (sent), undoes and redoes it, and types " iPad" beside it, unsent; the browser writes `written` in the line's place. */
const redone = (before: string, own: string, after: string, side: "after" | "before", written: string) => (text: InText) => {
  const { server, web, device, type, finish } = page("Alpha", text(before + after), "Omega");
  const history = new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const at = text(before).length;
  type(1, at, text(own));
  send(device.doc, server);
  pull(device, server);
  send(server, web);
  history.undo();
  history.redo();
  type(1, side === "after" ? at + text(own).length : at, " iPad");
  web.transact(() => {
    web.getXmlFragment(field).delete(1, 1);
    web.getXmlFragment(field).insert(1, [line(text(written))]);
  });
  const end = finish().slice(1, -1);
  history.destroy();
  return end;
};

describe("A1: typing beside an emoji the iPad undid and redid does not land inside another one", () => {
  test("after it, the first half shared", () => ends(redone("Milk", SMILE, "", "after", `Milk${GRIN}`), [`Milk iPad${GRIN}`]));
  test("before it, the second half shared", () => ends(redone("", PARTY, "Milk", "before", `${OTHER}Milk`), [`${OTHER} iPadMilk`]));
  test("a scene main leaves whole", () => ends(redone(`a${SMILE}`, `a${SMILE}`, "", "after", `${SMILE}a${GRIN}`), [`${SMILE}a iPad${GRIN}`]));
});

test("A2: hidden text is not taken for shown because an emoji typed elsewhere shares half of its own", () => {
  // The iPad removes "Ben" and joins the line into "Alpha" and "Zeta" into "Omega"; the browser joins the line into "Ben", keeps "Milk" of it, and types a 😃 after "Zeta".
  ends((text) => {
    const { web, device, ok, join, finish } = page("Alpha", "Ben", text(`Milk${SMILE}`), "Omega", "Zeta");
    ok({ type: "deleteBlock", block: ref(device, 1) });
    join(1);
    join(2);
    web.transact(() => {
      textAt(web, 1).insert(3, text(`Milk${SMILE}`));
      web.getXmlFragment(field).delete(2, 1);
    });
    textAt(web, 1).delete(3 + "Milk".length, 2);
    typeAt(web, 3, 4, text(GRIN));
    return finish();
  }, [`AlphaMilk${SMILE}`, `OmegaZeta${GRIN}`]);
});

test("A3: of two equal stretches the same one stands for hidden text as with letters", () => {
  ends((text) => {
    const hidden = text(`${PARTY}Call the dentist Ben`);
    const { server, web, device, ok, join, finish } = page("Alpha", "ab", hidden, "Omega");
    ok({ type: "deleteBlock", block: ref(device, 1) });
    send(device.doc, server);
    pull(device, server);
    join(1);
    web.transact(() => {
      textAt(web, 1).insert(2, hidden);
      web.getXmlFragment(field).delete(2, 1);
    });
    web.getXmlFragment(field).insert(3, [line("Call the dentist"), line(text(`${OTHER}Call the dentist, or Ben`))]);
    return finish();
  }, [`Alpha${PARTY} Ben`, "Omega", "Call the dentist", `${OTHER}Call the dentist, or Ben`]);
});

test("B1: half of an emoji the iPad took out does not make a new line the one that moved", () => {
  // The iPad takes the emoji out of the line and types in its place; the browser's new line shares one character and half an emoji with it.
  ends((text) => {
    const { web, type, finish } = page("Alpha", text(`${PARTY}a`), "Omega");
    type(1, 0, "", 2);
    type(1, 0, " iPad");
    web.transact(() => {
      web.getXmlFragment(field).delete(1, 1);
      web.getXmlFragment(field).insert(1, [line(text(`${OTHER}a`))]);
    });
    return finish().slice(1, -1);
  }, [`${OTHER}a`]);
});
