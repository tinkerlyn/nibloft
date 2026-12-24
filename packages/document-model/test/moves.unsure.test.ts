import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { apply, blocks, field, ipad, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * `repair` without a `moment`: the server's state says what it has deleted, and not who did. Such a repair takes no copy
 * away, and must leave the next one, which has a moment, what it decides with: the text of other replicas that no line
 * shows here (`candidates`), also while the server has lost it. A line is lost when the later repair takes the copy
 * without knowing that text; it shows twice when the text returns and the copy stays.
 */
const lines = (doc: Y.Doc) => doc.getXmlFragment(field);
const cut = (doc: Y.Doc, at: number) => lines(doc).delete(at, 1);

function page(...texts: string[]) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  lines(seed).insert(
    0,
    texts.map((text) => {
      const line = new Y.XmlElement("paragraph");
      const value = new Y.XmlText();
      if (text) value.insert(0, text);
      line.insert(0, [value]);
      return line;
    }),
  );
  const origin = Y.encodeStateAsUpdate(seed);
  const device = ipad(origin);
  const held = Y.snapshot(device.doc);
  device.tracker.serverHolds(held.sv, held.ds);
  let server = replica(origin);
  const saved: Uint8Array[] = [origin];
  return {
    device,
    shows: () => blocks(server),
    /** The person joins a line to the one before. */
    join: (at: number) => expect(apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, at) }).ok).toBe(true),
    tab: () => replica(Y.encodeStateAsUpdate(server)),
    /** One change of a browser, which shows what the server does unless it is a tab opened before. */
    browser(change: (doc: Y.Doc) => void, web = replica(Y.encodeStateAsUpdate(server))) {
      const before = Y.encodeStateVector(web);
      web.transact(() => change(web));
      saved.push(Y.encodeStateAsUpdate(web, before));
      Y.applyUpdate(server, saved.at(-1)!);
    },
    /** The iPad takes what the server holds, and repairs with that as the moment, or without one. */
    read(moment: boolean) {
      const state = Y.snapshot(server);
      device.tracker.serverHolds(state.sv);
      send(server, device.doc);
      device.tracker.repair(state, moment ? state : null);
    },
    /** What browsers saved last leaves the server, and is back later. */
    loses(act: () => void) {
      const whole = server;
      server = new Y.Doc();
      for (const update of saved.slice(0, -1)) Y.applyUpdate(server, update);
      act();
      server = whole;
    },
    /** Read and sent until nothing is left to do: the lines of the server and of the iPad. */
    ends() {
      for (let round = 0; round < 3; round++) {
        this.read(true);
        for (const update of device.written) Y.applyUpdate(server, update);
      }
      this.read(true);
      expect(blocks(device.doc)).toEqual(blocks(server));
      return blocks(server);
    },
  };
}

/** The person deletes "gone" and joins the line after it to "alpha", unsent; a browser joins that line to "gone". */
function outOfView() {
  const scene = page("alpha", "gone", "second", "omega");
  expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 1) }).ok).toBe(true);
  scene.join(1);
  scene.browser((doc) => {
    typeAt(doc, 1, 4, " second");
    cut(doc, 2);
  });
  return scene;
}

describe("a repair without a moment", () => {
  test.each([1, 2])("leaves the text no line shows for the next one: the joined line stays, once (%i before it)", (times) => {
    const scene = outOfView();
    for (let i = 0; i < times; i++) scene.read(false);
    expect(blocks(scene.device.doc)).toEqual(["alphasecond", "omega"]);
    expect(scene.ends()).toEqual(["alphasecond", "omega"]);
  });

  test("keeps it while the server has lost it, and settles the line when it is back", () => {
    const scene = outOfView();
    scene.read(false);
    scene.loses(() => scene.read(false));
    expect(scene.ends()).toEqual(["alphasecond", "omega"]);
  });

  test("a repair with a moment keeps it as well while the server has lost it", () => {
    const scene = outOfView();
    scene.read(false);
    scene.loses(() => scene.read(true));
    expect(scene.ends()).toEqual(["alphasecond", "omega"]);
  });

  test("leaves what arrived with it to the next one: a copy a browser wrote where nobody can see it keeps the line", () => {
    const scene = page("alpha", "second", "gone", "omega");
    scene.join(1);
    // A tab still shows "gone" and moves the line into it. The server has deleted "gone", so it collects that copy at once.
    const tab = scene.tab();
    scene.browser((doc) => cut(doc, 2));
    scene.browser((doc) => {
      typeAt(doc, 2, 0, "second");
      cut(doc, 1);
    }, tab);
    expect(scene.shows()).toEqual(["alpha", "omega"]);
    scene.read(false);
    expect(scene.ends()).toEqual(["alphasecond", "omega"]);
  });

  test("takes no copy away, and the next one does: a line both joined shows once", () => {
    const scene = page("alpha", "second", "omega");
    scene.join(1);
    scene.browser((doc) => {
      typeAt(doc, 0, 5, "second");
      cut(doc, 1);
    });
    scene.read(false);
    expect(blocks(scene.device.doc)).toEqual(["alphasecondsecond", "omega"]);
    expect(scene.ends()).toEqual(["alphasecond", "omega"]);
  });

  test("still says which text the server had deleted: typing into a line a browser emptied stays when the line goes", () => {
    const scene = page("alpha", "second", "omega");
    scene.browser((doc) => ((lines(doc).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 6));
    scene.read(false);
    const at = { block: ref(scene.device, 1), offset: 0 };
    expect(apply(scene.device.model, { type: "replaceText", range: { from: at, to: at }, text: "mine" }).ok).toBe(true);
    scene.browser((doc) => cut(doc, 1));
    expect(scene.ends()).toEqual(["alpha", "mine", "omega"]);
  });
});
