import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument } from "../src/index";
import { body } from "./fixtures";

/*
 * An edit of a line with an equation or a chip plans the line's text anew and keeps what stays as it is stored
 * (`storedRuns` in edits.ts). For each formatted part it looks for the stored pieces that are in it, and a long line has
 * thousands of both.
 */
const href = "https://example.com/a";
const four = { href, target: "_blank", rel: "noopener noreferrer nofollow", class: null };
const full = { ...four, title: null, icon: null };
type Marks = Record<string, Record<string, unknown>>;
type Piece = [text: string, marks: Marks];
/** Text for the comparison: the order of a link's attributes counts, that of the marks does not. */
const told = (characters: [string, Marks][]) =>
  characters.map(
    ([each, marks]) =>
      `${each} ${Object.keys(marks)
        .sort()
        .map((name) => `${name} ${JSON.stringify(marks[name])}`)
        .join(", ")}`,
  );
const same = (one?: object, other?: object) => !!one && !!other && JSON.stringify({ ...full, ...one }) === JSON.stringify({ ...full, ...other });

function open(pieces: Piece[]) {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = 1;
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  body(doc).insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  for (const [content, marks] of pieces) text.insert(text.length, content, marks);
  const equation = new Y.XmlElement("mathInline");
  paragraph.insert(1, [equation, new Y.XmlText("rest")]);
  equation.setAttribute("latex", "x");
  doc.clientID = 2;
  const model = bindDocument(body(doc));
  const replace = (from: number, to: number, typed: string) => {
    const { blocks, revision } = model.project();
    const block = blocks[0]!.ref;
    const range = { from: { block, offset: from }, to: { block, offset: to } };
    expect(model.apply({ type: "replaceText", range, text: typed }, revision)).toMatchObject({ ok: true });
  };
  /** Every character in front of the equation with its marks as they are stored. */
  const characters = () =>
    (text.toDelta() as { insert: string; attributes?: Marks }[]).flatMap(({ insert, attributes = {} }) =>
      [...insert].map((each): [string, Marks] => [each, attributes]),
    );
  return { replace, characters };
}

test("text typed over a part of a line beside an equation leaves every other character with its marks as they are stored", () => {
  const pieces: Piece[] = [
    ["ab", {}],
    ["cd", { link: four }],
    ["ef", { link: full }],
    ["g", { bold: {} }],
    ["hi", { bold: {}, link: { href } }],
    ["jk", { link: { href } }],
    ["lm", { italic: {}, link: { href, title: "Title" } }],
    ["no", {}],
    ["pq", { link: { ...four, href: "https://example.com/b" } }],
    ["r", { link: four }],
  ];
  const { length } = pieces.map(([text]) => text).join("");
  for (const typed of ["", "T", "TU"])
    for (let from = 0; from < length; from++)
      for (let to = from + 1; to <= length; to++) {
        const { replace, characters } = open(pieces);
        const before = characters();
        replace(from, to, typed);
        const after = characters();
        // What is typed has the marks of the first character it replaces, its link in the form stored on its left.
        const marks = { ...before[from]![1] };
        const left = before[from - 1]?.[1].link;
        if (same(left, marks.link)) marks.link = left!;
        const expected = [...before.slice(0, from), ...[...typed].map((each): [string, Marks] => [each, marks]), ...before.slice(to)];
        expect(told(after), `${typed || "deleted"} over ${from} to ${to}`).toEqual(told(expected));
      }
});

// About a second here; 27 seconds when each part of the line looks at the marks of every piece.
test("typing over a letter of a line of 8,000 formatted pieces beside an equation takes less than 8 seconds", { timeout: 180_000 }, () => {
  const { replace, characters } = open(Array.from({ length: 8000 }, (_, n): Piece => [`w${n} `, n % 2 ? { bold: {} } : { link: four }]));
  // Three tries, as other work on the computer can make any of them slow.
  const took: number[] = [];
  while (took.length < 3 && !took.some((ms) => ms < 8000)) {
    const start = performance.now();
    replace(took.length, took.length + 1, "Z");
    took.push(performance.now() - start);
  }
  expect(Math.min(...took)).toBeLessThan(8000);
  expect(characters()[0]).toEqual(["Z", { link: four }]);
});
