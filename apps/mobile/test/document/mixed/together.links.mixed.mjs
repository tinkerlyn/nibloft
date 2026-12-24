import { expect, it } from "vitest";
import * as Y from "yjs";
import { parseHtml } from "../../../../server/src/html-in.ts";
import { blocksToDoc } from "../../../../server/src/notion/blocks.ts";
import { pinnedFault } from "./expect.mjs";
import { at, whole } from "./families.mjs";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { merged, shown } from "./model.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, onIpad, ORDERS } from "./together.mjs";
import { waitUntil } from "./wait.mjs";

// Links the server wrote. The editors write six attributes with a link. The server's converters wrote four, and the API
// and the demo stored what they were given, often the address alone; it writes all six now, and the links stored before
// stay on people's servers as they are. When a line of such a link is edited, the browser writes the link again with
// all six. The iPad must not: a second, longer version of the link beside the first makes a removal miss one of the two.

const HREF = "https://example.com/one";
const OTHER = "https://example.com/other";
const REL = "noopener noreferrer nofollow";
/** The ways a link is stored: the first three from before, then as the editors write it. */
const STORED = {
  four: { href: HREF, target: "_blank", rel: REL, class: null },
  address: { href: HREF },
  titled: { href: HREF, title: "A title" },
  full: { href: HREF, target: "_blank", rel: REL, class: null, title: null, icon: null },
};
const OLD = ["four", "address", "titled"];
/** Every way a line of these scenarios gets its link: written by the server today, from Markdown, or stored as given. */
const FORMS = ["now", ...Object.keys(STORED)];
const linked = (text, href = HREF) => `[${text}]{link(${href})}`;

const run = (text, attrs) => ({ type: "text", text, ...(attrs && { marks: [{ type: "link", attrs }] }) });
const line = (k, attrs) => ({ type: "paragraph", content: [run(`start-${k} `), run(`one-${k} two-${k}`, attrs), run(` end-${k}`)] });

/** Adds paragraphs to the stored body with their links' attributes exactly as given, as the server did before. */
function install(w, pageId, paragraphs) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, w.contentState(pageId));
    const before = Y.encodeStateVector(doc);
    for (const { content = [] } of paragraphs) {
      const element = new Y.XmlElement("paragraph");
      doc.getXmlFragment("default").push([element]);
      const text = new Y.XmlText();
      element.insert(0, [text]);
      for (const { text: value, marks } of content) text.insert(text.length, value, marks ? { link: marks[0].attrs } : {});
    }
    w.installBody(pageId, Y.encodeStateAsUpdate(doc, before));
  } finally {
    doc.destroy();
  }
}
/** The links of the stored body, one for each stretch of text: the text and the attributes as they are stored. */
function storedLinks(w, pageId) {
  const walk = (type) =>
    type instanceof Y.XmlText
      ? type.toDelta().flatMap(({ insert, attributes }) => (attributes?.link ? [[insert, attributes.link]] : []))
      : type.toArray().flatMap(walk);
  const doc = w.storedDoc(pageId);
  try {
    return walk(doc.getXmlFragment("default"));
  } finally {
    doc.destroy();
  }
}

/** A page with a line for each `{ k, form }`: `now` written by the server today from Markdown, the others stored as given. */
async function linkPage(lines, { more, strict } = {}) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { strict });
  const pageId = await w.page([], ipad);
  const markdown = lines.filter(({ form }) => form === "now").flatMap(({ k }) => [`start-${k} [one-${k} two-${k}](${HREF}) end-${k}`, `below-${k}`]);
  if (markdown.length) expect((await w.owner.put(`/api/pages/${pageId}/content`, { markdown: markdown.join("\n\n") })).statusCode).toBe(200);
  install(w, pageId, [
    ...lines.filter(({ form }) => form !== "now").flatMap(({ k, form }) => [line(k, STORED[form]), paragraph(`below-${k}`)]),
    paragraph("last"),
  ]);
  await more?.({ w, pageId });
  const pane = ipad.open(pageId);
  await ipad.settle();
  await ipad.poll();
  const tab = await w.web.open(pageId);
  const world = { w, ipad, pageId, pane, tab };
  await w.converge(pageId, ipad, tab);
  return world;
}

/** The browser's edits of a link, by the line's key. */
const browser = {
  unlinks: async (tab, k) => {
    await tab.selectText(`one-${k}`, `two-${k}`);
    expect(await tab.command("unsetMark", "link")).toBe(true);
  },
  changes: async (tab, k) => {
    await tab.selectText(`one-${k}`, `two-${k}`);
    expect(await tab.command("setMark", "link", { href: OTHER })).toBe(true);
  },
  types: (tab, k) => tab.typeAt(`one-${k}`, ` web-${k}`),
};
const words = (pane, k) => ({ from: whole(pane, `one-${k}`).from, to: at(pane, `two-${k}`) });
const setLink = (pane, k, href) => pane.batch([{ type: "setLink", range: words(pane, k), href }]);
/** The iPad's edits in and around a link, by the line's key. */
const ipadEdits = {
  before: (pane, k) => pane.typeAt(`start-${k}`, ` pad-${k}`),
  left: (pane, k) => pane.typeAt(`start-${k} `, `pad-${k} `),
  inside: (pane, k) => pane.typeAt(`one-${k}`, ` pad-${k}`),
  right: (pane, k) => pane.typeAt(`two-${k}`, ` pad-${k}`),
  after: (pane, k) => pane.typeAt(` end-${k}`, ` pad-${k}`),
  deletes: (pane, k) => onIpad.delete(pane, `two-${k}`),
  replaces: (pane, k) => pane.batch([{ type: "replace", range: whole(pane, `two-${k}`), text: `pad-${k}` }]),
  enter: (pane, k) => pane.splitAt(`one-${k}`),
  joins: (pane, k) => pane.joinBackward(`below-${k}`),
};
const kept = (k, name) => ["start", "one", ...(["deletes", "replaces"].includes(name) ? [] : ["two"]), "end", "below"].map((word) => `${word}-${k}`);
const padWord = (k, name) => (["deletes", "enter", "joins"].includes(name) ? [] : [`pad-${k}`]);
/**
 * How a line ends, its key left out, by the browser's edit and the iPad's. Two endings where the order of the two
 * sides' text or marks at one place depends on their Yjs client IDs. The half that the iPad's Enter moves is a copy: it
 * keeps the link it had (README, Not yet supported: a mark set in text the other side moves).
 */
const OFF = {
  before: ["start pad one two end"],
  left: ["start pad one two end"],
  inside: ["start one pad two end"],
  right: ["start one two pad end"],
  after: ["start one two end pad"],
  deletes: ["start one  end"],
  replaces: ["start one pad end"],
  enter: [`start one / ${linked(" two")} end`],
  joins: ["start one two endbelow"],
};
const ADDRESS = {
  before: [`start pad ${linked("one two", OTHER)} end`],
  left: [`start pad ${linked("one two", OTHER)} end`, `start ${linked("pad one two", OTHER)} end`],
  inside: [`start ${linked("one pad two", OTHER)} end`],
  right: [`start ${linked("one two pad", OTHER)} end`, `start ${linked("one two", OTHER)}${linked(" pad")} end`],
  after: [`start ${linked("one two", OTHER)} end pad`],
  deletes: [`start ${linked("one ", OTHER)} end`],
  replaces: [`start ${linked("one pad", OTHER)} end`, `start ${linked("one ", OTHER)}${linked("pad")} end`],
  enter: [`start ${linked("one", OTHER)} / ${linked(" two")} end`],
  joins: [`start ${linked("one two", OTHER)} endbelow`],
};
const TYPES = {
  before: [`start pad ${linked("one web two")} end`],
  left: [`start pad ${linked("one web two")} end`, `start ${linked("pad one web two")} end`],
  inside: [`start ${linked("one pad web two")} end`],
  right: [`start ${linked("one web two pad")} end`, `start ${linked("one web two")} pad end`],
  after: [`start ${linked("one web two")} end pad`],
  deletes: [`start ${linked("one web ")} end`],
  replaces: [`start ${linked("one web pad")} end`, `start ${linked("one web ")}pad end`],
  // The space the browser typed after went to the next line with the word.
  enter: [`start ${linked("oneweb ")} / ${linked(" two")} end`],
  joins: [`start ${linked("one web two")} endbelow`],
};
const browserEdits = [
  ["takes the link off", browser.unlinks, OFF],
  ["changes its address", browser.changes, ADDRESS],
  ["types inside it", browser.types, TYPES],
];

/** The iPad's lines by key: each line's text and the one below it, joined by " / ", with the key left out. */
function byKey(pane, keys) {
  const found = Object.fromEntries(keys.map((k) => [k, []]));
  let current;
  for (const text of merged(shown(pane.blocks()))) {
    if (text === "paragraph: last") break;
    current = keys.find((k) => text.includes(`-${k}`)) ?? current;
    found[current].push(text.replaceAll(`-${current}`, "").replace("paragraph: ", ""));
  }
  return Object.fromEntries(
    Object.entries(found).map(([k, lines]) => {
      if (lines.at(-1) === "below") lines.pop();
      return [k, lines.join(" / ")];
    }),
  );
}

for (const [what, edit, endings] of browserEdits)
  it.each(ORDERS)(`the iPad edits in and around a link while the browser ${what}, however the link is stored: %s`, async (order) => {
    const lines = FORMS.flatMap((form) => Object.keys(ipadEdits).map((name) => ({ k: `${form}${name}`, form, name })));
    const keys = lines.map(({ k }) => k);
    const world = await linkPage(lines);
    const { w, pageId, pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const { k, name } of lines) applied(ipadEdits[name](pane, k));
      },
      onWeb: async () => {
        for (const k of keys) await edit(tab, k);
      },
    });
    const ends = byKey(pane, keys);
    expect(lines.filter(({ k, name }) => !endings[name].includes(ends[k])).map(({ k }) => [k, ends[k]])).toEqual([]);
    // Nothing is worse for a link stored with fewer attributes: it ends as the full one beside it. While the browser
    // types in the link it writes it again, and then only the iPad's word at the link's very edge can differ.
    const edges = edit === browser.types ? ["left", "right", "replaces"] : [];
    for (const { k, form, name } of lines) if (form === "now" || !edges.includes(name)) expect([k, ends[k]]).toEqual([k, ends[`full${name}`]]);
    const titles = storedLinks(w, pageId).filter(([text, { title }]) => text.includes("-titled") !== (title === "A title"));
    expect(titles, "every link keeps its title, and none gets another's").toEqual([]);
    await expectSame(world, shown(pane.blocks()), {
      once: lines.flatMap(({ k, name }) => [...kept(k, name), ...padWord(k, name), ...(edit === browser.types ? [`web-${k}`] : [])]),
    });
  });

for (const step of ["undo", "redo"])
  it.each(ORDERS)(
    `the iPad's ${step} of a word typed in a link while the browser takes it off, changes its address or types inside it, however it is stored: %s`,
    async (order) => {
      const lines = FORMS.flatMap((form) => browserEdits.map(([, edit, endings], n) => ({ k: `${form}${n}`, form, edit, endings })));
      const world = await linkPage(lines);
      const { w, ipad, pageId, pane, tab } = world;
      for (const { k } of lines) applied(ipadEdits.inside(pane, k));
      if (step === "redo") applied(onIpad.undo(pane));
      await w.converge(pageId, ipad, tab);
      await atOnce(world, order, {
        onIpad: () => applied(onIpad[step](pane)),
        onWeb: async () => {
          for (const { k, edit } of lines) await edit(tab, k);
        },
      });
      const ends = byKey(
        pane,
        lines.map(({ k }) => k),
      );
      // The browser typed between the space the iPad's word began with and the word: the undo takes the first with it.
      const inside = ({ inside: [end] }) => (step === "redo" ? end : end.replace("one pad web", "oneweb ").replace(" pad", ""));
      expect(ends).toEqual(Object.fromEntries(lines.map(({ k, endings }) => [k, inside(endings)])));
      await expectSame(world, shown(pane.blocks()), {
        once: lines.flatMap(({ k, edit }) => [...kept(k), ...(step === "redo" ? [`pad-${k}`] : []), ...(edit === browser.types ? [`web-${k}`] : [])]),
      });
    },
  );

/** The browser's commands that write a line again as another block, and how the iPad shows the block. */
const retypes = {
  heading: ["heading1", (tab) => tab.command("setNode", "heading", { level: 1 })],
  list: ["bullet @0 •", (tab) => tab.command("toggleBulletList")],
};
// The other order is the fault of any text pinned in together.moves ("another block type, while the other side types"):
// the browser has not read the word, and its copy of the line is without it. It asks for strict updates: without them the
// server drops the word before the iPad reads, the fault pinned there as "against a server without strict updates".
it(`a word the iPad types in a link keeps the link when the browser makes the line a heading or a list, however the link is stored: ${BROWSER_FIRST}`, async () => {
  const lines = FORMS.flatMap((form) => Object.keys(retypes).map((name) => ({ k: `${form}${name}`, form, name })));
  const world = await linkPage(lines, { strict: true });
  const { pane, tab } = world;
  await atOnce(world, BROWSER_FIRST, {
    onIpad: () => {
      for (const { k } of lines) applied(ipadEdits.inside(pane, k));
    },
    onWeb: async () => {
      for (const { k, name } of lines) {
        await tab.selectText(`one-${k}`, `two-${k}`);
        expect(await retypes[name][1](tab)).toBe(true);
      }
    },
  });
  const ends = merged(shown(pane.blocks())).filter((text) => text.includes("one-"));
  expect(ends).toEqual(lines.map(({ k, name }) => `${retypes[name][0]}: start-${k} ${linked(`one-${k} pad-${k} two-${k}`)} end-${k}`));
  await expectSame(world, shown(pane.blocks()), { once: lines.flatMap(({ k }) => [...kept(k), `pad-${k}`]) });
});

/** What the browser types in a line, inside the link or not, and the line it leaves, here without a link. */
const typing = {
  word: [browser.types, "start one web two end"],
  key: [(tab, k) => tab.typeAt(`one-${k}`, "w"), "start onew two end"],
  outside: [(tab, k) => tab.typeAt(`start-${k}`, "w"), "startw one two end"],
};
/** The iPad takes links off, or gives them another address, while the browser types in their lines. Returns the lines. */
async function ipadChangesLinks(order, forms, changes) {
  const lines = forms.flatMap((form) => Object.keys(typing).flatMap((name) => changes.map((change) => ({ k: `${form}${name}${change}`, form, name, change }))));
  const world = await linkPage(lines);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const { k, change } of lines) applied(setLink(pane, k, change === "off" ? null : OTHER));
    },
    onWeb: async () => {
      for (const { k, name } of lines) await typing[name][0](tab, k);
    },
  });
  const ends = byKey(
    pane,
    lines.map(({ k }) => k),
  );
  await expectSame(world, shown(pane.blocks()), { once: lines.flatMap(({ k, name }) => [...kept(k), ...(name === "word" ? [`web-${k}`] : [])]) });
  return { lines, ends };
}

it.each(ORDERS)(
  "the iPad takes a link off or changes its address while the browser types in its line, for links the server or the editor writes today: %s",
  async (order) => {
    const { lines, ends } = await ipadChangesLinks(order, ["now", "full"], ["off", "address"]);
    const line = ({ name, change }) => (change === "off" ? typing[name][1] : typing[name][1].replace(/one.*two/, (words) => linked(words, OTHER)));
    expect(ends).toEqual(Object.fromEntries(lines.map((each) => [each.k, line(each)])));
  },
);

for (const order of ORDERS)
  it.fails(
    `FAULT: the iPad takes a link off that is stored without all its attributes while the browser types in its line: ${order} (README, Known faults: "The iPad takes a link off that an earlier server wrote while the browser types in its line")`,
    pinnedFault(
      {
        what: "the link is back on every side, and after a single key the rest of the line is linked too",
        correct: Object.fromEntries(OLD.flatMap((form) => Object.entries(typing).map(([name, [, end]]) => [`${form}${name}off`, end]))),
        observed: Object.fromEntries(
          OLD.flatMap((form) => [
            [`${form}wordoff`, `start ${linked("one web two")} end`],
            [`${form}keyoff`, `start ${linked("onew two end")}`],
            [`${form}outsideoff`, `startw ${linked("one two end")}`],
          ]),
        ),
      },
      async (check) => check((await ipadChangesLinks(order, OLD, ["off"])).ends),
    ),
  );

/** The iPad takes a link off, or deletes its words, while the browser changes its address. Returns the lines in which the text after the link is linked. */
async function bothChangeLinks(order) {
  const lines = ["now", "full"].flatMap((form) => ["off", "deleted"].map((name) => ({ k: `${form}${name}`, form, name })));
  const world = await linkPage(lines);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const { k, name } of lines) applied(name === "off" ? setLink(pane, k, null) : pane.batch([{ type: "delete", range: words(pane, k) }]));
    },
    onWeb: async () => {
      for (const { k } of lines) await browser.changes(tab, k);
    },
  });
  await expectSame(world, shown(pane.blocks()), { once: lines.flatMap(({ k, name }) => (name === "off" ? kept(k) : [`start-${k}`, `end-${k}`])) });
  const ends = byKey(
    pane,
    lines.map(({ k }) => k),
  );
  return Object.keys(ends).filter((k) => /end\]\{link/.test(ends[k]));
}
for (const order of ORDERS)
  it.fails(
    `FAULT: the iPad takes a link off or deletes its words while the browser changes its address: ${order} (README, Known faults: "One side changes a link's address while the other takes the link off or deletes its words")`,
    pinnedFault(
      { what: "the rest of the line is linked to the old address", correct: [], observed: ["nowoff", "nowdeleted", "fulloff", "fulldeleted"] },
      async (check) => check(await bothChangeLinks(order)),
    ),
  );

const annotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };
/** What each of the server's converters makes of a line with a link, as the editor's JSON. */
const converted = async () => ({
  html: parseHtml(`<p>start-html <a href="${HREF}">one-html two-html</a> end-html</p>`, { title: "" }).doc.content,
  notion: (
    await blocksToDoc(
      [
        {
          object: "block",
          id: "b1",
          type: "paragraph",
          has_children: false,
          paragraph: {
            rich_text: [["start-notion "], ["one-notion two-notion", HREF], [" end-notion"]].map(([content, url]) => ({
              type: "text",
              text: { content, link: url ? { url } : null },
              plain_text: content,
              href: url ?? null,
              annotations,
            })),
          },
        },
      ],
      { pageFor: () => null, saveFile: async () => null, note: () => {} },
    )
  ).content,
  json: [line("json", { href: HREF })],
});
it("a page with links from Markdown, HTML, Notion, the API and the web editor, or stored by an earlier server, stays as it is when it is only opened", async () => {
  const lines = [{ k: "now", form: "now" }, ...OLD.map((form) => ({ k: form, form }))];
  const more = async ({ w, pageId }) => {
    for (const content of Object.values(await converted()))
      expect((await w.owner.post(`/api/pages/${pageId}/content`, { content: { type: "doc", content } })).statusCode).toBe(200);
    // An attribute a later version could add: the iPad and today's browser do not know it.
    install(w, pageId, [line("later", { ...STORED.full, later: { a: 1 } }), line("web")]);
  };
  const world = await linkPage(lines, { more });
  const { w, ipad, pageId, pane, tab } = world;
  // The web editor's own link; the tab then closes, and the server stores the page.
  await tab.selectText("one-web", "two-web");
  expect(await tab.command("setMark", "link", { href: HREF })).toBe(true);
  await w.converge(pageId, ipad, tab);
  pane.close();
  await tab.close();
  await waitUntil(() => !w.roomDoc(pageId), { what: "the server to close the page's room" });
  const attrs = (word) => storedLinks(w, pageId).find(([text]) => text.includes(word))?.[1];
  for (const k of ["now", "html", "notion", "json", "web"]) expect([k, attrs(`one-${k}`)]).toEqual([k, STORED.full]);
  for (const k of OLD) expect([k, attrs(`one-${k}`)]).toEqual([k, STORED[k]]);
  const later = { ...STORED.full, later: { a: 1 } };
  expect(attrs("one-later")).toEqual(later);

  // The iPad: the page's stored bytes and its edit stamp stay, and nothing of the page waits or left.
  const now = () => ({ state: w.contentState(pageId).toString("base64"), stamp: w.stamp(pageId), sent: w.sentRows().length });
  const before = now();
  const again = ipad.open(pageId);
  await ipad.settle();
  await ipad.poll();
  await w.advance(PROBE_INTERVAL);
  await ipad.settle();
  const text = (k) => `start-${k} ${k === "later" ? `one-${k} two-${k}` : linked(`one-${k} two-${k}`)} end-${k}`;
  const shownNow = merged(shown(again.blocks())).filter((each) => each.includes("one-"));
  expect(shownNow.filter((each) => !each.includes("later"))).toEqual(["now", ...OLD, "html", "notion", "json", "web"].map((k) => `paragraph: ${text(k)}`));
  expect((await ipad.rows(pageId)).filter(({ origin }) => origin === "local")).toEqual([]);
  expect(now()).toEqual(before);
  // Typing in the line below it is an edit of that line alone: the links stay as they are stored, each with all it had.
  applied(again.typeAt("below-four", " typed"));
  await ipad.flush();
  expect(w.serverText(pageId)).toContain("below-four typed");
  for (const k of OLD) expect([k, attrs(`one-${k}`)]).toEqual([k, STORED[k]]);
  expect(attrs("one-later")).toEqual(later);
  // A browser that opens the page writes nothing either.
  const reader = await w.web.open(pageId);
  expect(await reader.wrote()).toBe(false);
  expect(w.web.errors).toEqual([]);
});
