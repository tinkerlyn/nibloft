import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { apply, base, blocks, field, ipad, replica, send } from "./moves-fixture";
import { flat, isText, random, range } from "./written-fixture";

/**
 * Random walks of a page that waits: the iPad edits, then takes no edits while it reads what three browsers did, once or
 * more, and repairs with `settle: false`; then it is whole, and repairs as any page does. Every character of a walk is a
 * different one, so that at the end each can be looked for: gone though nobody deleted it, or there twice.
 *
 * `WAITS_SEEDS` and `WAITS_FIRST_SEED` (1) run more seeds to compare, each with and without rows sent while the page
 * waits, and print in how many text was lost, is there twice, or was taken off the page by a repair that settles: with no
 * repair while the page waits ("none"), with one that settles ("settle", what a page that does not wait does when it reads
 * as often) and as built ("keep").
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.WAITS_SEEDS ?? 0);
const FIRST = Number(env.WAITS_FIRST_SEED ?? 1);
type Repair = "none" | "settle" | "keep";
const shownIn = (doc: Y.Doc) => blocks(doc).join("");
const times = (text: string, char: string) => text.split(char).length - 1;
const paragraphs = (doc: Y.Doc) =>
  doc
    .getXmlFragment(field)
    .toArray()
    .filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
const textsOf = (paragraph: Y.XmlElement) => paragraph.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText);
function lineIn(paragraph: Y.XmlElement): Y.XmlText {
  const [found] = textsOf(paragraph);
  if (found) return found;
  const made = new Y.XmlText();
  paragraph.insert(0, [made]);
  return made;
}

/** One walk. `sends`: some of the iPad's rows reach the server while the page waits. */
function walk(seed: number, { waits, sends }: { waits: Repair; sends: boolean }) {
  const r = random(seed);
  let next = 0x4e00;
  const word = (length: number) => String.fromCharCode(...Array.from({ length }, () => next++));
  const start = base(...Array.from({ length: 5 }, () => word(3 + r(6))));
  const server = replica(start);
  // Fixed client IDs, in an order the seed decides: they decide the order of what is written at one place at once.
  const ids = [11, 12, 13, 14].sort((a, b) => ((a * 7919 + seed * 31) % 101) - ((b * 7919 + seed * 31) % 101));
  const device = ipad(start, [ids[0]!]);
  device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
  device.doc.clientID = ids[0]!;
  const tabs = [1, 2, 3].map((index) => {
    const tab = replica(start);
    tab.clientID = ids[index]!;
    return tab;
  });
  const deleted = new Set<string>();
  /** Characters a repair took the last copy of, off the page, and those `settle: false` left fewer of. */
  const taken = new Set<string>();
  const fewer = new Set<string>();
  /** An edit that means to delete: what is gone from the text after it is deleted. */
  const deleting = (doc: Y.Doc, act: () => void) => {
    const before = shownIn(doc);
    act();
    const after = shownIn(doc);
    for (const char of before) if (!after.includes(char)) deleted.add(char);
  };
  const browse = (doc: Y.Doc) => {
    const all = paragraphs(doc);
    if (all.length < 2) return;
    const fragment = doc.getXmlFragment(field);
    const kind = r(10);
    const index = r(all.length);
    const paragraph = all[index]!;
    const remove = () => fragment.delete(fragment.toArray().indexOf(paragraph), 1);
    if (kind < 5) {
      // Its text goes to the end of another paragraph: Backspace, or cut and paste.
      const to = r(2) && index ? index - 1 : r(all.length);
      if (to === index) return;
      doc.transact(() => {
        const line = lineIn(all[to]!);
        line.insert(line.length, textsOf(paragraph).map(String).join(""));
        remove();
      });
    } else if (kind < 7) {
      doc.transact(() => {
        const line = lineIn(paragraph);
        line.insert(r(2) ? line.length : r(line.length + 1), word(1 + r(3)));
      });
    } else if (kind < 8) {
      doc.transact(() => {
        const line = lineIn(paragraph);
        const at = r(line.length + 1);
        const moved = String(line).slice(at);
        line.delete(at, line.length - at);
        const made = new Y.XmlElement("paragraph");
        const copy = new Y.XmlText();
        made.insert(0, [copy]);
        fragment.insert(fragment.toArray().indexOf(paragraph) + 1, [made]);
        copy.insert(0, moved);
      });
    } else if (all.length > 2) deleting(doc, remove);
  };
  const edit = () => {
    const texts = flat(device.model.project().blocks).filter(isText);
    const block = texts[r(texts.length || 1)];
    if (!block) return;
    const { ref, length } = block;
    const kind = r(12);
    if (kind < 5) apply(device.model, { type: "backspaceAtBlockStart", block: ref });
    else if (kind < 7) apply(device.model, { type: "replaceText", range: range(ref, r(length + 1)), text: word(1 + r(3)) });
    else if (kind < 8) apply(device.model, { type: "splitBlock", block: ref, offset: r(length + 1) });
    else if (texts.length > 2) deleting(device.doc, () => void apply(device.model, { type: "deleteBlock", block: ref }));
  };
  const browsers = (steps: number) => {
    for (let step = 0; step < steps; step++) {
      const tab = tabs[r(tabs.length)]!;
      if (r(8)) send(server, tab);
      browse(tab);
      if (r(8)) send(tab, server);
    }
  };
  const read = (repair: Repair) => {
    const now = Y.snapshot(server);
    device.tracker.serverHolds(now.sv);
    send(server, device.doc);
    const before = shownIn(device.doc);
    if (repair !== "none") device.tracker.repair(now, now, { settle: repair === "settle" });
    const after = shownIn(device.doc);
    for (const char of before) {
      if (!after.includes(char) && !deleted.has(char)) taken.add(char);
      if (repair === "keep" && times(after, char) < times(before, char)) fewer.add(char);
    }
  };
  const sendRows = () => {
    for (const row of device.written.splice(0)) {
      Y.applyUpdate(server, row);
      device.tracker.acknowledged(row);
    }
  };
  browsers(r(4));
  if (r(2)) read("settle");
  for (let edits = 1 + r(3); edits > 0; edits--) edit();
  for (let reads = 1 + r(3); reads > 0; reads--) {
    browsers(1 + r(3));
    read(waits);
    if (sends && !r(3)) sendRows();
  }
  read("settle");
  if (r(3)) sendRows();
  sendRows();
  for (let round = 0; round < 2; round++) {
    for (const tab of tabs) send(tab, server);
    read("settle");
    sendRows();
    for (const tab of tabs) send(server, tab);
  }
  const end = shownIn(server);
  const all = Array.from({ length: next - 0x4e00 }, (_, index) => String.fromCharCode(0x4e00 + index));
  return {
    lost: all.filter((char) => !deleted.has(char) && !end.includes(char)).join(""),
    twice: all.filter((char) => times(end, char) > 1).join(""),
    taken: [...taken].join(""),
    fewer: [...fewer].join(""),
  };
}

describe("a page that waits, repaired with `settle: false`", () => {
  // Each lost text while such a repair took no note of text the iPad itself had hidden (`keptCopies`), and the last six, and
  // the last one, while it did not note what the server held by then for the next repair (`serverHolds`).
  test.each([
    [
      false,
      [
        396, 941, 1156, 2200, 2381, 3190, 5395, 5604, 6300, 7798, 8160, 8300, 9641, 9779, 10355, 10685, 10878, 10954, 11574, 12025, 12288, 12344, 13089, 13245,
        14349, 14641, 15250, 15484, 15808, 15985, 16420, 16899, 17519, 17648, 18917, 19823, 1769, 2536, 3260, 3889, 6169, 8995,
      ],
    ],
    [
      true,
      [
        100835, 102024, 102195, 103846, 103917, 104494, 110303, 110348, 110512, 110713, 111498, 111791, 111887, 113008, 113224, 113636, 114104, 115059, 115984,
        117892, 117959, 120053, 120617, 123173, 3889,
      ],
    ],
  ])("loses nothing in seeds that lost text (rows sent while it waits: %s)", (sends, seeds) => {
    expect(seeds.filter((seed) => walk(seed, { waits: "keep", sends }).lost)).toEqual([]);
  });

  test("takes no text off the page", () => {
    const seeds = Array.from({ length: 300 }, (_, index) => index + 1);
    expect(seeds.filter((seed) => walk(seed, { waits: "keep", sends: seed % 2 === 0 }).fewer)).toEqual([]);
  });

  test.runIf(SEEDS)("compared with no repair and with one that settles", { timeout: 1_800_000 }, () => {
    for (const sends of [false, true]) {
      const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST + index);
      const ends = seeds.map((seed) => ({
        none: walk(seed, { waits: "none", sends }),
        settle: walk(seed, { waits: "settle", sends }),
        keep: walk(seed, { waits: "keep", sends }),
      }));
      for (const what of ["lost", "twice", "taken"] as const) {
        const more = (repair: Repair, than: Repair) =>
          seeds.filter((_, index) => [...ends[index]![repair][what]].some((char) => !ends[index]![than][what].includes(char)));
        const all = (["none", "settle", "keep"] as const).map((repair) => `${repair} ${ends.filter((end) => end[repair][what]).length}`);
        const [here, there, beyond] = [more("keep", "none"), more("none", "keep"), more("keep", "settle")];
        console.log(
          `${sends ? "sent while it waits" : "not sent"}, ${what} in: ${all.join(", ")}; keep and not none ${here.length} (${here.slice(0, 8).join(" ")}), none and not keep ${there.length}, keep and not settle ${beyond.length} (${beyond.slice(0, 8).join(" ")})`,
        );
      }
    }
  });
});
