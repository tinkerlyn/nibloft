import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { seeded, table, type End } from "./runs";
import { Browser, copyOf, current, HREF, inFull, IPad, OLD, pageOf, read, settle, show, storedLinks, type Device, type Link, type Part } from "./world";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

/** Every form a link is stored in: old ones, a browser's before 0.2.0 (no icon), and in full, in two orders of the attributes. */
const { icon: _icon, ...beforeIcons } = inFull({ href: HREF });
const { href, ...rest } = inFull({ href: HREF });
const FORMS: Record<string, Link> = {
  ...OLD,
  "a browser's before 0.2.0": beforeIcons,
  "in full": inFull({ href: HREF }),
  "in full, the address last": { ...rest, href },
};
const line = (link: Link): Part[] => ["start ", ["one two", { link }], " end"];
const setUp = (link: Link, lines: Part[][] = [line(link), ["below"]]) => {
  const page = pageOf(lines);
  return { page, server: copyOf(page, 9), pad: new IPad(page, 20), web: new Browser(page, 30) };
};
const typeAfter = (device: Device, needle: string, text: string) => {
  for (let n = 0; n < device.lines(); n++) {
    const at = device.text(n).indexOf(needle);
    if (at >= 0) return device.type(n, at + needle.length, text);
  }
  throw new Error(`No "${needle}"`);
};
const both = Object.entries(FORMS);

describe("a word the iPad types in a link while the browser moves the line, the browser's edit first", () => {
  const MOVES: [string, (web: Browser) => unknown, string[]][] = [
    ["makes it a heading", (web) => web.heading(0), ["# start [oneT two] end", "below"]],
    ["joins the next line to it", (web) => web.join(0), ["start [oneT two] endbelow"]],
    // The word stays in front of the browser's Enter (iPad editor's README, Known faults), beside text without a link.
    ["presses Enter in front of the link", (web) => web.enter(0, 5), ["startT", " [one two] end", "below"]],
    ["presses Enter in the link, in front of the word", (web) => web.enter(0, 7), ["start [oT]", "[ne two] end", "below"]],
  ];
  test.each(MOVES)(
    "%s: however the link is stored, the word is linked where the text beside it is, and the link can then be taken off",
    (_what, move, expected) => {
      for (const [form, link] of both) {
        const { server, pad, web } = setUp(link);
        typeAfter(pad, "one", "T");
        move(web);
        settle(server, [web, pad]);
        expect(show(read(server)), form).toEqual(expected);
        // Then the browser takes it off while the iPad types in it: nothing stays linked.
        for (let n = 0; n < web.lines(); n++) if (web.link(n)) web.unlink(n, web.link(n)!);
        typeAfter(pad, "two", "U");
        settle(server, [web, pad]);
        expect(show(read(server)), form).toEqual(expected.map((text) => text.replaceAll(/[[\]]/g, "").replace("two", "twoU")));
      }
    },
  );
});

// Found in review with the generator (compare.test.ts): the word stood plain in the middle of the link.
test.each([
  [674, ["# xyz\u25a1hijkl[ABCD一丁丂EFG]mnopqrstuv"]],
  [1049, ["# hijkl[ABCDE一FG]mnopq\u25a1xyzrstuv"]],
  [73, ["# hijkl[AB一CDEFG]mnopq\u25a1xyz", "rstu\u25a1v"]],
  [215, ["# [AB一FG]", "rst丁丂uv[w]"]],
])("seed %i of the random edits: a typed word keeps its link where the other side made the line a heading, however the link is stored", (seed, expected) => {
  const run = seeded("letters", seed)!;
  for (const link of [run.old, inFull(run.old)]) expect(show(run.play(link, current).seen), run.name).toEqual(expected);
});

test("in 500 random runs no word typed in a link ends as a hole in it", () => {
  const holes = [];
  for (let seed = 0; seed < 500; seed++) {
    const run = seeded("letters", seed);
    for (const link of run ? [run.old, inFull(run.old)] : []) {
      const { hole, seen } = run!.play(link, current);
      if (hole) holes.push([run!.name, show(seen)]);
    }
  }
  expect(holes).toEqual([]);
});

test("every edit on the iPad with every one in the browser: an old link ends as a full one, unless the browser writes in its line", { timeout: 60_000 }, () => {
  const unlike = new Set<string>();
  const holes = [];
  for (const run of table(["text", "equation after"], ["four"])) {
    const [old, full] = [run.old, inFull(run.old)].map((link) => run.play(link, current)) as [End, End];
    if (JSON.stringify(old.seen) !== JSON.stringify(full.seen)) unlike.add(run.name.split("; ")[1]!);
    for (const { hole, seen } of [old, full]) if (hole) holes.push([run.name, show(seen)]);
  }
  expect(holes).toEqual([]);
  // The browser then writes the link again with all six attributes, which to Yjs is a new link (README, Known faults).
  expect([...unlike].sort()).toEqual(
    [
      "Enter in the link",
      "joins the line above",
      "joins the line below",
      "types at the line's end",
      "types in the link",
      "types three letters in the link",
    ].map((edit) => `browser ${edit}`),
  );
});

test("opening a page writes nothing, and typing beside or in a link leaves it in its one stored form", () => {
  for (const [form, link] of both) {
    const { page, server, pad, web } = setUp(link);
    const before = Y.encodeStateVector(page);
    settle(server, [pad, web]);
    for (const doc of [server, pad.doc, web.doc]) expect(Y.encodeStateVector(doc), form).toEqual(before);
    typeAfter(pad, "below", "x");
    typeAfter(pad, "start", "x");
    typeAfter(pad, "one", "T");
    expect(show(read(pad.doc)), form).toEqual(["startx [oneT two] end", "belowx"]);
    expect(JSON.stringify(storedLinks(pad.doc)), form).toBe(JSON.stringify([link]));
  }
});

test("a link the iPad split with Enter and joined again beside an equation can be taken off while the iPad types in either half", () => {
  for (const [form, link] of both)
    for (const word of ["one", "two"])
      for (const equation of [[], [{ latex: "x" }, "rest"]]) {
        const { page } = setUp(link, [[...line(link), ...equation], ["below"]]);
        const pad = new IPad(page, 20);
        pad.enter(0, 9);
        pad.join(0);
        const server = copyOf(pad.doc, 9);
        const web = new Browser(server, 30);
        web.unlink(0, { from: 6, to: 13 });
        typeAfter(pad, word, "T");
        settle(server, [web, pad]);
        expect(show(read(server)), `${form}, ${word}`).toEqual([`start one two end${equation.length ? "\u25a1rest" : ""}`.replace(word, `${word}T`), "below"]);
      }
});

test("a link stored in full stays off when an iPad or a browser takes it off while another browser types in its line", () => {
  for (const [form, link] of both.filter(([form]) => form.startsWith("in full")))
    for (const remover of ["iPad", "browser"])
      for (const removalFirst of [true, false])
        for (const [needle, expected] of [
          ["one", "start onew two end"],
          [" end", "start one two endw"],
        ] as const) {
          const { page, server, web } = setUp(link);
          const other = remover === "iPad" ? new IPad(page, 20) : new Browser(page, 20);
          other.unlink(0, other.link(0)!);
          typeAfter(web, needle, "w");
          settle(server, removalFirst ? [other, web] : [web, other]);
          expect(show(read(server)), `${form}, ${remover}`).toEqual([expected, "below"]);
        }
});

// The iPad editor's README, Known faults: "The iPad takes a link off that an earlier server wrote while the browser types
// in its line". The mixed suite pins the first key; this holds what the README says of the next ones. If it fails, the
// outcome changed: update the README with it.
describe("KNOWN: an old link taken off, on an iPad or in a browser, while another browser types in its line", () => {
  const forms = both.filter(([form]) => !form.startsWith("in full"));
  const cases = forms.flatMap(([form, link]) =>
    (["iPad", "browser"] as const).flatMap((remover) =>
      [true, false].map((removalFirst) => [form, remover, removalFirst ? "removal" : "typing", link] as const),
    ),
  );
  const start = (link: Link, remover: "iPad" | "browser") => {
    const { page, server, web } = setUp(link);
    const other = remover === "iPad" ? new IPad(page, 20) : new Browser(page, 20);
    other.unlink(0, other.link(0)!);
    expect(show(read(other.doc))).toEqual(["start one two end", "below"]);
    return { server, web, other };
  };
  test.each(cases)(
    "%s, taken off on the %s, the %s first: after one key the rest of the line is linked, and later keys do not end it",
    (_form, remover, first, link) => {
      const { server, web, other } = start(link, remover);
      const devices = first === "removal" ? [other, web] : [web, other];
      const seen = [];
      for (const [needle, key] of [
        ["one", "w"],
        ["onew", "x"],
        [" end", "y"],
        ["start", "z"],
      ] as const) {
        typeAfter(web, needle, key);
        settle(server, devices);
        seen.push(show(read(server))[0]);
      }
      expect(seen).toEqual(["start [onew two end]", "start [onewx two end]", "start [onewx two endy]", "startz [onewx two endy]"]);
    },
  );
  test.each(cases)(
    "%s, taken off on the %s, the %s first: a second key before the removal arrives ends the link after its words",
    (_form, remover, first, link) => {
      const { server, web, other } = start(link, remover);
      typeAfter(web, "one", "w");
      typeAfter(web, "onew", "x");
      settle(server, first === "removal" ? [other, web] : [web, other]);
      expect(show(read(server))[0]).toBe("start [onewx two] end");
    },
  );
});
