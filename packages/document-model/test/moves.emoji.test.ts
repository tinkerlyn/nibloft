import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { agree, apply, base, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * Text with emoji in the `MoveTracker`. An emoji is two UTF-16 code units, which is how Yjs and the tracker count, and
 * two emoji often share one of the two. So what is matched already has to be marked by the unit (`masked` in moves.ts),
 * and half of an emoji must match nothing by itself. Each scene runs a second time with two ordinary letters of its own
 * for each emoji, and has to end the same.
 */

const LETTERS: Record<string, string> = {
  "\u{1F600}": "Aa",
  "\u{1F603}": "Bb",
  "\u{1F389}": "Cc",
  "\u{1F789}": "Dd",
  "\u{1F1ED}": "Ee",
  "\u{1F1FA}": "Ff",
  "\u{1F468}": "Gg",
  "\u{1F469}": "Hh",
  "\u{1F467}": "Ii",
  "\u{1F44D}": "Jj",
  "\u{1F3FD}": "Kk",
};
const inLetters = (text: string) => text.replace(/[\u{10000}-\u{10FFFF}]/gu, (emoji) => LETTERS[emoji]!);
/** What a scene ends as, once it is checked that it ends the same with letters for the emoji. */
function alike<T extends string | string[]>(run: (text: (value: string) => string) => T): T {
  const [emoji, letters] = [run((text) => text), run(inLetters)];
  expect(letters).toEqual(Array.isArray(emoji) ? emoji.map(inLetters) : inLetters(emoji));
  return emoji;
}

function page(...lines: string[]) {
  const origin = base(...lines);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  return { server, web, device };
}
type Page = ReturnType<typeof page>;
const line = (text: string) => {
  const node = new Y.XmlElement("paragraph");
  const child = new Y.XmlText();
  child.insert(0, text);
  node.insert(0, [child]);
  return node;
};
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
const joinUp = ({ device }: Page, block: number) =>
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, block - 1), next: ref(device, block) })).toMatchObject({ ok: true });
/** The iPad reads, sends and reads; everyone then shows the same. */
function finish({ server, web, device }: Page) {
  send(web, server);
  pull(device, server);
  send(device.doc, server);
  pull(device, server);
  send(server, web);
  return agree(server, web, device.doc)!;
}

/** The iPad types " iPad" into `before`, unsent, `at` units in; the browser deletes that line and writes others in one save. */
const typing = (before: string, at: number, ...written: string[]) =>
  alike((text) => {
    const scene = page("Alpha", text(before), "Omega");
    typeAt(scene.device.doc, 1, at, " iPad");
    scene.web.transact(() => {
      scene.web.getXmlFragment(field).delete(1, 1);
      scene.web.getXmlFragment(field).insert(
        1,
        written.map((value) => line(text(value))),
      );
    });
    return finish(scene).slice(1, -1);
  });

/**
 * The iPad joined `hidden` into "Alpha"; the browser moves it into a line gone already, moves `other` as well and writes
 * `written`. What the page keeps of the hidden line, which the server shows nowhere else.
 */
const kept = (hidden: string, written: string, other = "one more") =>
  alike((text) => {
    const scene = page("Alpha", "ab", text(hidden), "Omega", text(other));
    const { server, web, device } = scene;
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    joinUp(scene, 1);
    web.transact(() => {
      textAt(web, 3).insert(5, text(other));
      web.getXmlFragment(field).delete(4, 1);
    });
    web.getXmlFragment(field).insert(4, [line(text(written))]);
    web.transact(() => {
      textAt(web, 1).insert(2, text(hidden));
      web.getXmlFragment(field).delete(2, 1);
    });
    const [first, ...rest] = finish(scene);
    expect([first!.slice(0, 5), ...rest]).toEqual(["Alpha", `Omega${text(other)}`, text(written)]);
    return first!.slice(5);
  });

const [SMILE, GRIN, PARTY, OTHER, H, U] = ["\u{1F600}", "\u{1F603}", "\u{1F389}", "\u{1F789}", "\u{1F1ED}", "\u{1F1FA}"];

test("the emoji here share the halves the scenes need", () => {
  expect([GRIN[0], H[0], OTHER[1]]).toEqual([SMILE[0], U[0], PARTY[1]]);
  expect([GRIN[1] === SMILE[1], H[1] === U[1], OTHER[0] === PARTY[0]]).toEqual([false, false, false]);
});

describe("what is matched already is marked by the code unit, not by the character", () => {
  test("unsent typing stays with a line the browser wrote again as two", () => {
    expect(typing(`Milk ${SMILE} 5`, 9, "Milk", `Milk 5 ${SMILE}`)).toEqual(["Milk", `Milk 5 iPad ${SMILE}`]);
  });

  test("a character of a hidden line stays that shows nowhere else", () => {
    expect(kept(`Call the dentist${SMILE}5${SMILE}`, `${SMILE} Call the dentist ${SMILE}${SMILE} 5`)).toBe("5");
  });

  test("a hidden line goes whole when the server shows all of it", () => {
    expect(kept(`${SMILE} Milk ${SMILE}`, `${SMILE}${SMILE} Milk 5`, "Milk")).toBe("");
    // Several emoji before the mark, each of which put it a unit further off.
    expect(kept(`Milk${SMILE}${SMILE} ${SMILE}`, `${SMILE}Milk${SMILE}${SMILE}`)).toBe(" ");
  });

  test("where runs are compared pair by pair", () => {
    expect(kept(`MilkMilk 5${GRIN}`, `${GRIN}MilkMilk5${GRIN}`)).toBe(" ");
  });

  test("where the rest is compared with what one insertion wrote", () => {
    expect(typing(`${GRIN}${GRIN} ${SMILE}`, 7, `${SMILE} ${GRIN}${GRIN}`)).toEqual([`${SMILE} iPad ${GRIN}${GRIN}`]);
  });

  test("where text the iPad had moved already is compared: the line it joined up stays", () => {
    const joined = alike((text) => {
      const scene = page("Alpha", text(GRIN), text(`${GRIN}Milk`), "Omega");
      joinUp(scene, 2);
      scene.web.transact(() => {
        scene.web.getXmlFragment(field).delete(1, 1);
        scene.web.getXmlFragment(field).insert(1, [line(text(`${GRIN}${GRIN}`))]);
      });
      return finish(scene);
    });
    expect(joined).toEqual(["Alpha", `${GRIN}${GRIN}Milk${GRIN}`, "Omega"]);
  });
});

describe("half of an emoji matches nothing by itself", () => {
  test("typing never lands inside an emoji the browser put in the place of another", () => {
    expect(typing(`5${GRIN}`, 3, `5${SMILE}`)).toEqual([`5${SMILE}`]);
    expect(typing(`${H}Milk 5${H}${U}`, 8, `5${H}${U} ${H}Milk`)).toEqual([`5 iPad${H}${U} ${H}Milk`]);
  });

  test("a hidden line keeps no half of an emoji: a first half they share, at a stretch's end", () => {
    expect(kept(`${H}${U}${H}${U} 5Milk${H}`, `${H}${U}${H}${U}Milk${U}`)).toBe(` 5${H}`);
    expect(kept(`Milk and bread${GRIN}${SMILE}`, `${SMILE}Milk and bread${SMILE}`)).toBe(GRIN);
  });

  test("a hidden line keeps no half of an emoji: a second half they share, at a stretch's start", () => {
    expect(kept(`TomatoMilk${PARTY}${PARTY}Milk`, `TomatoMilk${OTHER}Milk`)).toBe(`${PARTY}${PARTY}`);
    expect(kept(`${OTHER}Tomato${OTHER} `, `${PARTY}Tomato${OTHER}e`)).toBe(`${OTHER} `);
  });

  // Else each stretch of the row is looked at again from each emoji in it, and the search has no work left for the rest.
  test("a long row of one emoji costs the search no more than a row of letters, and what comes after it is found", () => {
    expect(kept("Buy milk and bread today", "Meat and bread today", SMILE.repeat(300))).toBe("Buy milk");
  });

  test("an undone step whose text is matched unit by unit leaves whole emoji", () => {
    const undone = alike((text) => {
      const scene = page("Alpha", "5", text(`${H}${U}`), "Omega");
      const { web, device } = scene;
      const history = new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 1e9 });
      const block = ref(device, 2);
      expect(apply(device.model, { type: "replaceText", range: { from: { block, offset: 0 }, to: { block, offset: 2 } }, text: "5" })).toMatchObject({
        ok: true,
      });
      joinUp(scene, 2);
      history.undo();
      web.transact(() => {
        web.getXmlFragment(field).delete(2, 1);
        web.getXmlFragment(field).insert(3, [line(text(`${H}${U}`))]);
      });
      const end = finish(scene);
      history.destroy();
      return end;
    });
    // The letter the undo brought back shows twice, as any text would.
    expect(undone).toEqual(["Alpha", "5", H, "Omega", `${H}${U}`]);
  });

  /** The 5 and half of an emoji are not the two characters in common that a move takes at least. */
  test("a line that shares one character with the new one is not that line, and the typing in it goes with it", () => {
    expect(typing(`5${SMILE}`, 1, `5${GRIN}`)).toEqual([`5${GRIN}`]);
    expect(typing(`Tea ${SMILE}`, 3, `Tea ${GRIN}`)).toEqual([`Tea iPad ${GRIN}`]);
  });
});

describe("characters of several code points are ordinary text", () => {
  const FAMILY = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  const COUPLE = "\u{1F468}\u200d\u{1F469}";
  test.each([
    ["a joined emoji", FAMILY],
    ["a flag", `${H}${U}`],
    ["a skin tone", "\u{1F44D}\u{1F3FD}"],
    ["an emoji with a variation selector", "\u2764\ufe0f"],
    ["an emoji with a combining mark", `${SMILE}\u0301`],
    ["a letter with a combining mark", "e\u0301"],
  ])("%s", (_name, sign) => {
    const end = `Milk ${sign} 5`.length;
    expect(typing(`Milk ${sign} 5`, end, "Milk", `Milk 5 ${sign}`)).toEqual(["Milk", `Milk 5 iPad ${sign}`]);
    expect(kept(`Call the dentist${sign}5`, `${sign} Call the dentist ${sign}${sign}`)).toBe("5");
    expect(kept(`Call the dentist ${sign}`, `Call the dentist ${sign}`)).toBe("");
  });

  // LIMIT: such a sign is several characters, and typing can land between them, as it can within a word.
  test("typing after a joined emoji the browser put another in the place of lands after what the two share", () => {
    expect(typing(`Milk ${FAMILY}`, `Milk ${FAMILY}`.length, `Milk ${COUPLE}\u200d${SMILE}`)).toEqual([`Milk ${COUPLE}\u200d iPad${SMILE}`]);
  });

  test("a joined emoji that starts like another one keeps what only it has", () => {
    expect(kept(`Call the dentist ${FAMILY}`, `Call the dentist ${COUPLE}`)).toBe(FAMILY.slice(COUPLE.length));
  });
});

test("made-up lines with emoji end as the same lines with letters", () => {
  const words = ["Milk", " ", "5", "Call the dentist", SMILE, SMILE, GRIN, PARTY, OTHER, H + U, U + H, `${SMILE} `];
  let state = 7;
  const next = (max: number) => (state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff) % max;
  const some = (most: number) => Array.from({ length: 1 + next(most) }, () => words[next(words.length)]!).join("");
  for (let k = 0; k < 300; k++) {
    const before = some(5);
    typing(before, before.length, ...Array.from({ length: 1 + next(2) }, () => some(5)));
    kept(some(5), some(6), some(2));
  }
});
