import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { wakeCommandEffects } from "../../../../server/src/mobile/commands/effects.ts";
import { mentionChoices } from "../../../src/document/edit/mentions";
import { pinnedFault, seesOpen } from "./expect.mjs";
import { at, span, storedJson } from "./families.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, shown } from "./model.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, IPAD_FIRST, onePage, onIpad, ORDERS } from "./together.mjs";

/**
 * What "@" puts in a line on the iPad, and a link shown as a chip and back, while a browser types in the same line; and
 * who the server tells of a mention, and how often. The choices are the app's own (`mentionChoices`), from the people and
 * groups this server lets the iPad's person mention and from the pages of the space.
 */

/** A server with a group of the owner and a third person, and the iPad, which has read whom it can mention. */
async function world() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const linked = await w.page([], ipad, "Linked");
  const made = await w.owner.post("/api/admin/groups", { name: "Choir" });
  const groupId = made.json().group.id;
  expect((await w.owner.put(`/api/admin/groups/${groupId}/members`, { userId: w.ownerId })).statusCode).toBe(200);
  return { w, ipad, linked, groupId };
}

/** The nodes the "@" list offers on this page for what is typed after the "@", by the first choice of each. */
async function offers(ipad, pageId, linked, userId) {
  const directory = await ipad.engine.taskAssignees.load(pageId);
  return (query) => {
    const [choice] = mentionChoices(query, {
      directory,
      pages: new Map([[linked, { title: "Linked" }]]),
      pageId,
      userId,
      untitled: "Untitled",
      now: new Date(),
      locale: "en",
      dateOrder: "mdy",
    });
    return choice.node(randomUUID);
  };
}

/** `node` in place of `word`, as the native view sends a choice. */
const choice = (pane, word, node) => ({
  type: "insertInline",
  range: span(pane, word, 0, word.length),
  expected: word,
  inline: JSON.stringify(node),
});
const choose = (pane, word, node) => pane.batch([choice(pane, word, node)]);
const showLinkAs = (pane, needle, style) => pane.batch([{ type: "showLinkAs", at: at(pane, needle), style }]);

const ITEMS = ["userMention", "dateMention", "pageLink", "linkChip"];
/** The inline items of the page as the server stores them, in order. */
function itemsOf(w, pageId) {
  const found = [];
  const walk = (node) => {
    if (ITEMS.includes(node.type)) found.push(node);
    node.content?.forEach(walk);
  };
  storedJson(w.serverDoc(pageId).getXmlFragment("default")).forEach(walk);
  return found;
}
const given = ({ name, attrs }) => ({ type: name, attrs: Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== null)) });

/**
 * What is typed after the "@" for each kind, and how the iPad shows the choice (a reminder with a bell in place of the
 * "@"). The owner's name is the connection fixture's.
 */
const KINDS = {
  person: ["admin", "<@Admin 0>"],
  group: ["choir", "<@Choir>"],
  page: ["linked", "<Linked>"],
  date: ["2030-01-15", "<@Jan 15, 2030>"],
  remind: ["remind 2030-01-15", "<Jan 15, 2030>"],
};
const label = (kind) => KINDS[kind][1];

// Nothing is lost in either order. The line after the item is written again behind it, as after a line break: what the
// browser typed there meanwhile shows right before the item, as when two browsers do this.
it.each(ORDERS)(
  "the iPad puts a person, a group, a page and dates in a line, in its middle and at its end, while the browser types around them: %s",
  async (order) => {
    const { w, ipad, linked, groupId } = await world();
    const kinds = Object.keys(KINDS);
    const page = await onePage(
      kinds.flatMap((k) => [paragraph(`start-mid${k} one-mid${k} @mid${k} two-mid${k} end-mid${k}`), paragraph(`start-end${k} one-end${k} @end${k}`)]),
      { world: { w, ipad } },
    );
    const { pageId, pane, tab } = page;
    const offer = await offers(ipad, pageId, linked, w.writerId);
    const nodes = kinds.flatMap((k) => [offer(KINDS[k][0]), offer(KINDS[k][0])]);
    expect(nodes.map(({ attrs }) => attrs.userId ?? attrs.groupId ?? attrs.pageId ?? attrs.remindUser ?? null)).toEqual(
      [w.ownerId, groupId, linked, null, w.writerId].flatMap((id) => [id, id]),
    );
    await atOnce(page, order, {
      onIpad: () => {
        for (const [n, k] of kinds.entries()) {
          applied(choose(pane, `@mid${k}`, nodes[2 * n]));
          applied(choose(pane, `@end${k}`, nodes[2 * n + 1]));
        }
      },
      onWeb: async () => {
        for (const k of kinds) {
          await tab.typeAt(`start-mid${k}`, ` wbeforemid${k}`);
          await tab.typeAt(`two-mid${k}`, ` waftermid${k}`);
          await tab.typeAt(`start-end${k}`, ` wbeforeend${k}`);
        }
      },
    });
    await expectSame(
      page,
      kinds.flatMap((k) => [
        `paragraph: start-mid${k} wbeforemid${k} one-mid${k} waftermid${k} ${label(k)}  two-mid${k} end-mid${k}`,
        `paragraph: start-end${k} wbeforeend${k} one-end${k} ${label(k)} `,
      ]),
      { once: kinds.flatMap((k) => [`wbeforemid${k}`, `waftermid${k}`, `wbeforeend${k}`, `two-mid${k}`, `end-mid${k}`]) },
    );
    expect(itemsOf(w, pageId)).toEqual(nodes.map(given));
  },
);

it.each(ORDERS)("what the browser types into the word itself while the iPad chooses for it stays beside the item: %s", async (order) => {
  const { w, ipad, linked } = await world();
  const page = await onePage([paragraph("start @wordrest end")], { world: { w, ipad } });
  const node = (await offers(ipad, page.pageId, linked, w.writerId))("admin");
  await atOnce(page, order, {
    onIpad: () => applied(choose(page.pane, "@wordrest", node)),
    onWeb: () => page.tab.typeAt("@word", "winside"),
  });
  await expectSame(page, [`paragraph: start winside${label("person")}  end`], { once: ["winside"] });
});

it("a word the browser changed before the choice is left alone: the choice is refused, and nothing changes", async () => {
  const { w, ipad, linked } = await world();
  const page = await onePage([paragraph("start @word end")], { world: { w, ipad } });
  const { pageId, pane, tab } = page;
  const node = (await offers(ipad, pageId, linked, w.writerId))("admin");
  const chosen = choice(pane, "@word", node);
  await tab.typeAt("@w", "webby");
  await w.converge(pageId, ipad, tab);
  expect(pane.batch([chosen])).toMatchObject([{ status: "refused", reason: "conflict" }]);
  await expectSame(page, ["paragraph: start @wwebbyord end"], { once: ["webby"] });
  expect(itemsOf(w, pageId)).toEqual([]);
});

const link = (text) => ({ type: "text", text, marks: [{ type: "link", attrs: { href: "https://example.com/plans" } }] });
const chip = (title) => ({ type: "linkChip", attrs: { href: "https://example.com/plans", title } });
const text = (value) => ({ type: "text", text: value });
const line = (...content) => ({ type: "paragraph", content });

it.each(ORDERS)("the iPad shows a link as a chip while the browser types before and after it: %s", async (order) => {
  const page = await onePage([line(text("start one "), link("plans"), text(" two end")), line(text("alpha "), link("beta"))]);
  const { w, pageId, pane, tab } = page;
  await atOnce(page, order, {
    onIpad: () => {
      applied(showLinkAs(pane, "plans", "chip"));
      applied(showLinkAs(pane, "beta", "chip"));
    },
    onWeb: async () => {
      await tab.typeAt("start", " wbefore");
      await tab.typeAt("two", " wafter");
      await tab.typeAt("alpha", " wend");
    },
  });
  await expectSame(page, ["paragraph: start wbefore one wafter <plans> two end", "paragraph: alpha wend <beta> "], { once: ["wbefore", "wafter", "wend"] });
  expect(itemsOf(w, pageId)).toEqual([chip("plans"), chip("beta")]);
});

/** The iPad shows a chip as a link while the browser types on both sides of it; returns the typed words that are nowhere. */
async function chipAsLink(order) {
  const page = await onePage([line(text("start one "), chip("plans"), text(" two end"))]);
  const { w, pageId, pane, tab } = page;
  await atOnce(page, order, {
    onIpad: () => applied(showLinkAs(pane, "one ", "link")),
    onWeb: async () => {
      await tab.typeAt("start", " wbefore");
      await tab.typeAt("two", " wafter");
    },
  });
  const lost = ["wbefore", "wafter"].filter((token) => !count(w.serverText(pageId), token));
  const after = lost.includes("wafter") ? "" : " wafter";
  await expectSame(page, [`paragraph: start wbefore one [plans]{link(https://example.com/plans)} two${after} end`], { once: ["wbefore", "plans", "two"] });
  expect(itemsOf(w, pageId)).toEqual([]);
  return lost;
}
it(`the iPad shows a chip as a link while the browser types before and after it: ${BROWSER_FIRST}`, async () => {
  expect(await chipAsLink(BROWSER_FIRST)).toEqual([]);
});
// The text on both sides of the chip becomes one run again, as when an item is deleted: the text after it is made anew.
it.fails(
  `FAULT: the iPad shows a chip as a link while the browser types before and after it: ${IPAD_FIRST} (README, What remains: "The window. ... The web has the same window for its own joins.")`,
  pinnedFault(
    {
      what: "what the browser typed after a chip the iPad made a link, neither having read the other's edit, is gone on every side",
      correct: [],
      observed: ["wafter"],
    },
    async (check) => check(await chipAsLink(IPAD_FIRST)),
  ),
);

/**
 * Whom the server told of mentions on the page, by the mention's ID: one row for each person and mention. The server's
 * worker, which tells them, looks for work once a minute of real time; here it looks now, and is through when it answers.
 */
async function told(w, pageId) {
  await wakeCommandEffects(w.instance.app.db);
  expect(w.sqlite.prepare("SELECT count(*) AS n FROM mobile_command_effects").get().n).toBe(0);
  return w.sqlite.prepare("SELECT mention_id AS id, user_id AS user FROM page_mentions WHERE page_id = ? ORDER BY rowid").all(pageId);
}
const unsent = async (ipad, pageId) => (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);

it("a mention made offline tells its person once: after a relaunch, a lost reply, an Enter that copies it, its undo and its redo", async () => {
  const { w, linked, ...rest } = await world();
  let { ipad } = rest;
  const pageId = await w.page([paragraph("Ask @person first"), paragraph("Ask @group too")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  await offers(ipad, pageId, linked, w.writerId);

  // Offline and in a new launch, the people and groups read before are there to choose from.
  w.network.online = false;
  ipad.kill();
  ipad = await w.device();
  pane = ipad.open(pageId);
  await ipad.settle();
  const offer = await offers(ipad, pageId, linked, w.writerId);
  const [person, group] = [offer("admin"), offer("choir")];
  applied(choose(pane, "@person", person));
  applied(choose(pane, "@group", group));
  await ipad.drafts.journal.settled();
  ipad.kill();
  ipad = await w.device();
  pane = ipad.open(pageId);
  await ipad.settle();
  seesOpen(ipad.state(pageId));
  expect(await told(w, pageId)).toEqual([]);

  // The server applies the first request, and its reply is lost: the same rows go again.
  let dropped = 0;
  w.network.onUpdate = () => (dropped++ ? undefined : "drop");
  w.network.online = true;
  await ipad.reconnected();
  await w.advance(60_000);
  await ipad.settle();
  await ipad.sendHeld();
  expect(dropped).toBeGreaterThan(1);
  expect(await unsent(ipad, pageId)).toEqual([]);
  const once = [
    { id: person.attrs.id, user: w.ownerId },
    { id: group.attrs.id, user: w.ownerId },
  ];
  expect(await told(w, pageId)).toEqual(once);

  // Text written again, an undo and a redo keep the mention's ID.
  const tab = await w.web.open(pageId);
  applied(pane.batch([{ type: "split", at: at(pane, "Ask ") }]));
  applied(onIpad.undo(pane));
  applied(onIpad.redo(pane));
  await tab.typeAt("first", " wtyped");
  await w.converge(pageId, ipad, tab);
  expect(shown(pane.blocks()).join("\n")).toContain(`${label("person")}  first wtyped`);
  expect(itemsOf(w, pageId)).toEqual([given(person), given(group)]);
  expect(await told(w, pageId)).toEqual(once);
  expect(w.web.errors).toEqual([]);
});

it("a mention that was undone before it was sent tells nobody, and one undone later is not told of again when it comes back", async () => {
  const { w, ipad, linked } = await world();
  const pageId = await w.page([paragraph("Ask @person first")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const offer = await offers(ipad, pageId, linked, w.writerId);
  const [never, later] = [offer("admin"), offer("admin")];
  w.network.online = false;
  applied(choose(pane, "@person", never));
  applied(onIpad.undo(pane));
  await ipad.drafts.journal.settled();
  applied(pane.typeAt("first", " ityped"));
  w.network.online = true;
  await ipad.reconnected();
  await ipad.flush();
  expect(await unsent(ipad, pageId)).toEqual([]);
  const tab = await w.web.open(pageId);
  await w.converge(pageId, ipad, tab);
  expect(w.serverText(pageId)).toBe("Ask @person first ityped\n");
  expect(await told(w, pageId)).toEqual([]);

  applied(choose(pane, "@person", later));
  await w.converge(pageId, ipad, tab);
  const once = [{ id: later.attrs.id, user: w.ownerId }];
  expect(await told(w, pageId)).toEqual(once);
  applied(onIpad.undo(pane));
  await w.converge(pageId, ipad, tab);
  expect(itemsOf(w, pageId)).toEqual([]);
  applied(onIpad.redo(pane));
  await w.converge(pageId, ipad, tab);
  expect(itemsOf(w, pageId)).toEqual([given(later)]);
  expect(await told(w, pageId)).toEqual(once);
  expect(w.web.errors).toEqual([]);
});
