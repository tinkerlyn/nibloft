import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { at } from "./families.mjs";
import { paragraph } from "./harness.mjs";
import { anchoredText, shown } from "./model.mjs";
import { applied, atOnce, expectSame, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// A comment on a passage whose whole line is moved: joined to the line above, given another type, indented or outdented,
// moved down past the next one, or made anew because a unit in front of the passage was deleted. Yjs has no move: the text is copied, and the comment's
// anchor points at the characters it was made on, which are deleted. The browser does the same with nobody else editing,
// so each edit is made on the iPad alone, in the browser alone, and on each side while the other types in the passage.
// (Edits after which a comment keeps its passage are in together.protected.mixed.mjs.)

const KINDS = ["join", "head", "list", "atom", "past", "dent", "outd"];
const passage = (k) => `quick-${k} brown-${k}`;
const line = (k) => paragraph(`before-${k} ${passage(k)} jumps-${k}`);
const group = (s) => {
  const item = (...content) => ({ type: "listItem", content });
  const bullets = (...items) => ({ type: "bulletList", content: items });
  const atom = line(`${s}atom`);
  const [before, rest] = atom.content[0].text.split(/(?=quick)/);
  return [
    paragraph(`above-${s}`),
    line(`${s}join`),
    line(`${s}head`),
    line(`${s}list`),
    paragraph(`between-${s}`),
    {
      ...atom,
      content: [
        { type: "text", text: before },
        { type: "mathInline", attrs: { latex: "a^2" } },
        { type: "text", text: rest },
      ],
    },
    line(`${s}past`),
    paragraph(`beside-${s}`),
    bullets(item(paragraph(`top-${s}`)), item(line(`${s}dent`)), item(paragraph(`mid-${s}`), bullets(item(line(`${s}outd`))))),
    paragraph(`last-${s}`),
  ];
};
/** Moves the commented lines of group `s` on one side. */
const moveOnIpad = (pane, s) => {
  applied(pane.joinBackward(`before-${s}join`));
  applied(onIpad.setType(pane, `before-${s}head`, "heading2"));
  applied(onIpad.setType(pane, `before-${s}list`, "bullet"));
  const from = at(pane, `before-${s}atom `);
  applied(pane.batch([{ type: "delete", range: { from, to: { ...from, offset: from.offset + 1 } } }]));
  applied(onIpad.move(pane, `before-${s}past`, "down"));
  applied(onIpad.item(pane, `before-${s}dent`, "indent"));
  applied(onIpad.item(pane, `before-${s}outd`, "outdent"));
};
const moveOnWeb = async (tab, s) => {
  await onWeb.press(tab, "Backspace", `before-${s}join`, { before: true });
  await onWeb.command(tab, `before-${s}head`, "toggleHeading", { level: 2 });
  await onWeb.command(tab, `before-${s}list`, "toggleBulletList");
  await onWeb.press(tab, "Backspace", `quick-${s}atom`, { before: true });
  await onWeb.press(tab, "ControlOrMeta+Shift+ArrowDown", `before-${s}past`, { before: true });
  await onWeb.press(tab, "Tab", `before-${s}dent`, { before: true });
  await onWeb.press(tab, "Shift+Tab", `before-${s}outd`, { before: true });
};
/** How the group ends, `text(k)` being the line's text. */
const ended = (s, text) => [
  `paragraph: above-${s}${text(`${s}join`)}`,
  `heading2: ${text(`${s}head`)}`,
  `bullet @0 •: ${text(`${s}list`)}`,
  `paragraph: between-${s}`,
  `paragraph: ${text(`${s}atom`)}`,
  `paragraph: beside-${s}`,
  `paragraph: ${text(`${s}past`)}`,
  `bullet @0 •: top-${s}`,
  `bullet @1 •: ${text(`${s}dent`)}`,
  `bullet @0 •: mid-${s}`,
  `bullet @0 •: ${text(`${s}outd`)}`,
  `paragraph: last-${s}`,
];

/** Comments on every passage, lets `edit` move their lines, and returns the text each comment then covers on the server. */
async function commented(groups, edit, typed = () => "") {
  const world = await onePage(groups.flatMap(group));
  const { w, tab, pane, pageId, ipad } = world;
  const keys = groups.flatMap((s) => KINDS.map((k) => s + k));
  for (const k of keys) await tab.comment(`quick-${k}`, `brown-${k}`, `About ${k}`);
  const { threads } = JSON.parse((await w.owner.get(`/api/pages/${pageId}/comments`)).body);
  const thread = (k) => threads.find(({ quote }) => quote === passage(k));
  const covered = () => Object.fromEntries(keys.map((k) => [k, anchoredText(w.serverDoc(pageId), thread(k).anchor)]));
  expect(covered()).toEqual(Object.fromEntries(keys.map((k) => [k, passage(k)])));
  await edit(world);
  await w.converge(pageId, ipad, tab);
  const text = w.serverText(pageId);
  const shows = (k) => (text.includes(typed(k).trim()) ? typed(k) : "");
  await expectSame(
    world,
    groups.flatMap((s) => ended(s, (k) => `before-${k} quick-${k}${shows(k)} brown-${k} jumps-${k}`)),
    { once: keys.flatMap((k) => ["before", "quick", "brown", "jumps"].map((word) => `${word}-${k}`)) },
  );
  // What the browser highlights is what the anchor covers.
  const server = covered();
  await tab.reload();
  const highlighted = Object.fromEntries(keys.filter((k) => server[k]).map((k) => [thread(k).id, server[k]]));
  await expect.poll(() => tab.highlights(), { timeout: 10_000 }).toEqual(highlighted);
  expect(shown(pane.blocks())).toHaveLength(groups.length * 12);
  return server;
}
const covers = (groups, of) => Object.fromEntries(groups.flatMap((s) => KINDS.map((k) => [s + k, of(s + k)])));
const EDITS =
  "a comment keeps its passage when its line is joined to the one above, given another type, moved past the one below, indented or outdented, or loses a unit in front of it";
const ENTRY = '(README, Not yet supported: "A comment loses its passage when its line is moved")';

it.fails(
  `FAULT: ${EDITS}, on the iPad alone ${ENTRY}`,
  pinnedFault(
    { what: "no comment covers anything after the iPad's edit", correct: covers(["i"], passage), observed: covers(["i"], () => null) },
    async (check) => check(await commented(["i"], ({ pane }) => moveOnIpad(pane, "i"))),
  ),
);
it.fails(
  `FAULT: ${EDITS}, in the browser alone (today's web, control) ${ENTRY}`,
  pinnedFault(
    { what: "no comment covers anything after the browser's edit", correct: covers(["w"], passage), observed: covers(["w"], () => null) },
    async (check) => check(await commented(["w"], ({ tab }) => moveOnWeb(tab, "w"))),
  ),
);
const typed = (k) => ` typed-${k}`;
for (const order of ORDERS)
  it.fails(
    `FAULT: ${EDITS}, on either side while the other types in the passage: ${order} ${ENTRY}`,
    pinnedFault(
      {
        what: "no comment covers anything after either side's edit",
        correct: covers(["i", "w"], (k) => `quick-${k}${typed(k)} brown-${k}`),
        observed: covers(["i", "w"], () => null),
      },
      async (check) =>
        check(
          await commented(
            ["i", "w"],
            (world) =>
              atOnce(world, order, {
                onIpad: () => {
                  moveOnIpad(world.pane, "i");
                  for (const k of KINDS) applied(world.pane.typeAt(`quick-w${k}`, typed(`w${k}`)));
                },
                onWeb: async () => {
                  await moveOnWeb(world.tab, "w");
                  for (const k of KINDS) await world.tab.typeAt(`quick-i${k}`, typed(`i${k}`));
                },
              }),
            typed,
          ),
        ),
    ),
  );
