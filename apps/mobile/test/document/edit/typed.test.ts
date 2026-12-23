import { describe, expect, it } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, mergeUpdates, XmlElement, XmlText } from "yjs";
import { draftParagraphs, draftText, editDraft } from "../../../src/document/draftText";
import { addedText, deletesOthersText, onlyOwnText, ownRowTexts } from "../../../src/document/edit/typed";

const BOB = "Bob kqbobfirst kqbobsecond";

/** One draft save as the iPad makes it: a fresh document on `base`, edited to `value`. */
function save(base: Uint8Array, value: string) {
  const doc = new Doc();
  try {
    applyUpdate(doc, base);
    const vector = encodeStateVector(doc);
    editDraft(doc, draftParagraphs(doc)!, value);
    return { row: encodeStateAsUpdate(doc, vector), state: encodeStateAsUpdate(doc) };
  } finally {
    doc.destroy();
  }
}

/** A browser edit of `state`, as Bob makes it on the web. */
function web(state: Uint8Array, edit: (fragment: ReturnType<Doc["getXmlFragment"]>) => void) {
  const doc = new Doc();
  try {
    applyUpdate(doc, state);
    let update: Uint8Array = new Uint8Array();
    doc.on("update", (value: Uint8Array) => (update = value));
    edit(doc.getXmlFragment("default"));
    return { update, state: mergeUpdates([state, update]) };
  } finally {
    doc.destroy();
  }
}

/** The iPad's first line, then Bob's line from the web. */
function page() {
  const mine = save(encodeStateAsUpdate(new Doc()), "Mine");
  const bob = web(mine.state, (fragment) => {
    const line = new XmlElement("paragraph");
    line.insert(0, [new XmlText(BOB)]);
    fragment.push([line]);
  });
  return { mine: mine.row, bob: bob.update, base: bob.state };
}

describe("the text a draft save typed", () => {
  it("is what the save added, not what Enter moved or what it deleted", () => {
    expect(addedText("abc", "abcdef")).toBe("def");
    expect(addedText(BOB, "Bob kqbobfirst \nkqbobsecond and mine")).toBe("\n and mine");
    // The line ends with the letter the typing ends with.
    expect(addedText("Owner wrote qzxserverword here", "Owner wrote \nqzxserverword here and mine")).toBe("\n and mine");
    expect(addedText("note", "note note")).toBe(" note");
    // Deleting a line and typing elsewhere in one save: nothing tells the typing from a move, so nothing is recorded.
    expect(addedText(`Mine\n${BOB}`, `${BOB}!`)).toBe("");
    expect(addedText("abc def", "abc")).toBe("");
    expect(addedText("", "")).toBe("");
  });

  it("never splits a character outside the Basic Multilingual Plane", () => {
    expect(addedText("a\u{1F600}", "a\u{1F603}")).toBe("\u{1F603}");
    expect(addedText("\u{1F600}b", "\u{1F603}b")).toBe("\u{1F603}");
    // The same low surrogate after different high ones.
    expect(addedText("a\u{10000}", "a\u{10400}")).toBe("\u{10400}");
  });

  it("is nothing when the save moved text: a paragraph moved above someone else's line, two lines swapped", () => {
    const mine = "My own paragraph, longer than Bob's line";
    expect(addedText(`${mine}\nBob kqsecret`, `Bob kqsecret\n${mine}`)).toBe("");
    expect(addedText("ak", "ka")).toBe("");
    expect(addedText("xxxxxxxSECRET", "SECRETxxxxxxx")).toBe("");
    // Moved, and typed at the end, in one save: the typing goes with the move.
    expect(addedText(`${mine}\nBob kqsecret`, `Bob kqsecret\n${mine} more`)).toBe("");
  });

  it("is the new text of a replacement that shares no character with what it replaced, and nothing otherwise", () => {
    expect(addedText("Typed in Note\nKQ XZ", "Typed in Note\nmine")).toBe("mine");
    expect(addedText("hello world", "hello there")).toBe("");
  });
});

/** Text other people wrote uses this alphabet, which the person's typing never uses. */
const FOREIGN = "KQXZWVJ";
const OWN = "abcdefghij ";

/** A small seeded generator, so that a failure can be replayed. */
function generator(seed: number) {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const below = (n: number) => Math.floor(next() * n);
  const pick = (alphabet: string, length: number) => Array.from({ length }, () => alphabet[below(alphabet.length)]).join("");
  return { next, below, pick };
}

/** Every character of `part` is one of `whole`'s, as many times at most. */
function within(part: string, whole: string) {
  const counts = new Map<string, number>();
  for (const character of whole) counts.set(character, (counts.get(character) ?? 0) + 1);
  for (const character of part) {
    const left = counts.get(character) ?? 0;
    if (!left) return false;
    counts.set(character, left - 1);
  }
  return true;
}

type Random = ReturnType<typeof generator>;
type Edit = (text: string, random: Random) => { text: string; typed: string };

/** What one save can hold, one change at a time: what the person typed with each, and nothing for a move. */
const edits: Record<string, Edit> = {
  insert(text, { below, pick }) {
    const at = below(text.length + 1);
    const typed = pick(OWN, 1 + below(6));
    return { text: text.slice(0, at) + typed + text.slice(at), typed };
  },
  delete(text, { below }) {
    const at = below(text.length + 1);
    return { text: text.slice(0, at) + text.slice(at + below(8)), typed: "" };
  },
  replace(text, { below, pick }) {
    const at = below(text.length + 1);
    const typed = pick(OWN, 1 + below(6));
    return { text: text.slice(0, at) + typed + text.slice(at + 1 + below(8)), typed };
  },
  move(text, { below }) {
    const at = below(text.length + 1);
    const cut = text.slice(at, at + 1 + below(12));
    const rest = text.slice(0, at) + text.slice(at + cut.length);
    const to = below(rest.length + 1);
    return { text: rest.slice(0, to) + cut + rest.slice(to), typed: "" };
  },
  swap(text, { below }) {
    const lines = text.split("\n");
    const [a, b] = [below(lines.length), below(lines.length)];
    [lines[a], lines[b]] = [lines[b]!, lines[a]!];
    return { text: lines.join("\n"), typed: "" };
  },
  enter(text, { below }) {
    const at = below(text.length + 1);
    return { text: `${text.slice(0, at)}\n${text.slice(at)}`, typed: "\n" };
  },
};

/** Paragraphs of the person's sent text and of other people's, as a page's body after a download. */
function body(random: Random, foreignOnly = false) {
  return Array.from({ length: 1 + random.below(4) }, () => {
    const foreign = foreignOnly || random.next() < 0.6;
    return random.pick(foreign ? FOREIGN : OWN, 1 + random.below(14));
  }).join("\n");
}

describe("the text a draft save typed, whatever the save holds", () => {
  const names = Object.keys(edits);

  it("never holds a character of someone else's text, nor more of any character than the save typed", () => {
    const random = generator(20261220);
    const failures: unknown[] = [];
    for (let run = 0; run < 30_000; run++) {
      const before = body(random);
      // One, two or several changes in one save: a drag, keystrokes coalesced while a save was being written, the
      // typing done while saves were refused.
      const count = run % 3 === 0 ? 1 : run % 3 === 1 ? 2 : 3 + random.below(4);
      let text = before;
      let typed = "";
      for (let change = 0; change < count; change++) {
        const result = edits[names[random.below(names.length)]!]!(text, random);
        text = result.text;
        typed += result.typed;
      }
      const recorded = addedText(before, text);
      if ([...recorded].some((character) => FOREIGN.includes(character)) || !within(recorded, typed)) failures.push({ before, after: text, typed, recorded });
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("never holds someone else's text across the saves of a plain-text buffer, each compared with the one before", () => {
    const random = generator(7);
    for (let run = 0; run < 3_000; run++) {
      let text = body(random);
      let recorded = "";
      let typed = "";
      for (let save = 0; save < 6; save++) {
        let next = text;
        for (let change = 0; change < 1 + random.below(3); change++) {
          const result = edits[names[random.below(names.length)]!]!(next, random);
          next = result.text;
          typed += result.typed;
        }
        recorded += addedText(text, next);
        text = next;
      }
      expect([...recorded].filter((character) => FOREIGN.includes(character))).toEqual([]);
      expect(within(recorded, typed)).toBe(true);
    }
  });

  it("is exactly what one insertion typed, and what one replacement of other people's text typed", () => {
    const random = generator(11);
    for (let run = 0; run < 10_000; run++) {
      const before = body(random, true);
      const at = random.below(before.length + 1);
      const typed = random.pick(OWN, 1 + random.below(10));
      expect(addedText(before, before.slice(0, at) + typed + before.slice(at))).toBe(typed);
      const end = at + 1 + random.below(6);
      expect(addedText(before, before.slice(0, at) + typed + before.slice(end))).toBe(typed);
    }
  });

  it("is what one insertion typed, up to where it lies among equal characters, on a body with the person's own text", () => {
    const random = generator(13);
    for (let run = 0; run < 10_000; run++) {
      const before = body(random);
      const at = random.below(before.length + 1);
      const typed = random.pick(OWN, 1 + random.below(10));
      const recorded = addedText(before, before.slice(0, at) + typed + before.slice(at));
      expect(within(recorded, typed) && within(typed, recorded)).toBe(true);
    }
  });
});

describe("the cost of recording what a draft save typed", () => {
  const random = generator(3);
  const text = Array.from({ length: 400 }, (_, line) => `Line ${line} ${random.pick("abcdefghijklmnopqrstuvwxyz ", 52)}`)
    .join("\n")
    .slice(0, 23_900);
  /** The fastest of three runs, so that a pause of the test process is not counted. */
  const time = (before: string, after: string) => {
    let best = Infinity;
    let recorded = "";
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      recorded = addedText(before, after);
      best = Math.min(best, performance.now() - start);
    }
    return { best, recorded };
  };

  it("adds a few milliseconds at most to a save of a draft of the largest size", () => {
    const pasted = random.pick("abcdefghij ", 2_000);
    const paste = time(text, pasted + text);
    expect(paste.recorded).toBe(pasted);
    const replaced = time(text, random.pick("abcdefghij \n", 5_000) + text.slice(5_000));
    const all = time(text, random.pick("abcdefghijklmnopqrstuvwxyz \n", 23_900));
    for (const { best } of [paste, replaced, all]) expect(best).toBeLessThan(50);
  });
});

describe("the text of a row written before saves recorded it", () => {
  it("is the row's text when it changed nobody else's, and nothing when it moved someone else's", () => {
    const { mine, base } = page();
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    const own = save(enter.state, `Mine\nBob kqbobfirst \nkqbobsecond and mine\nOwn line`);
    // A row's new paragraph starts a new line, as Enter does in a recorded save.
    expect(ownRowTexts([mine, enter.row, own.row])).toEqual(["Mine", "", "\nOwn line"]);
    // The order of the rows does not matter.
    expect(ownRowTexts([own.row, enter.row, mine])).toEqual(["\nOwn line", "", "Mine"]);
  });

  it("is nothing for a row rewritten from someone else's line character by character", () => {
    const { mine, base } = page();
    const rewrite = save(base, `${BOB}!`);
    expect(ownRowTexts([mine, rewrite.row])).toEqual(["Mine", ""]);
  });

  it("is nothing for a row of a second pane that moved someone else's text from a base without the first pane's row", () => {
    const { mine, base } = page();
    const first = save(base, `Mine\nBob kqbobfirst \nkqbobsecond`);
    const second = save(base, `Mine\nBob \nkqbobfirst kqbobsecond`);
    expect(ownRowTexts([mine, first.row, second.row])).toEqual(["Mine", "", ""]);
  });

  it("is nothing for a row that moved text out of an earlier row's copies", () => {
    const { mine, base } = page();
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    const again = save(enter.state, `Mine\nBob kqbobfirst \nkqbob\nsecond and mine`);
    expect(ownRowTexts([mine, enter.row, again.row])).toEqual(["Mine", "", ""]);
  });

  it("is nothing for a row saved after someone else's deletion reached the iPad, which it cannot tell from its own", () => {
    const { mine, base } = page();
    const own = save(base, `Mine\n${BOB}\nOwn`);
    const deleted = web(own.state, (fragment) => ((fragment.get(1) as XmlElement).get(0) as XmlText).delete(4, 11));
    const later = save(deleted.state, `Mine\nBob kqbobsecond\nOwn\nMore`);
    expect(ownRowTexts([mine, own.row, later.row])).toEqual(["Mine", "\nOwn", ""]);
  });

  it("is the same for a row given twice, as when it is in both tables: a row is never its own base", () => {
    const { mine, base } = page();
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    expect(ownRowTexts([mine, enter.row, enter.row.slice()])).toEqual(["Mine", "", ""]);
  });

  it("is nothing for a row that holds items of several clients, or that cannot be read", () => {
    const { mine, bob } = page();
    expect(ownRowTexts([mergeUpdates([mine, bob]), new Uint8Array([1, 2, 3])])).toEqual(["", ""]);
  });
});

describe("whether a row holds only the person's own text", () => {
  it("is so for their insertions and for a row that only deletes, and not for a copy of someone else's text or what is placed on it", () => {
    const { mine, base } = page();
    const own = save(base, `Mine\n${BOB}\nOwn`);
    const deletes = save(own.state, `Mine\n${BOB}\nO`);
    expect(onlyOwnText([mine, own.row, deletes.row])).toEqual([true, true, true]);
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    const again = save(enter.state, `Mine\nBob kqbobfirst \nkqbob\nsecond and mine`);
    expect(onlyOwnText([mine, enter.row, again.row])).toEqual([true, false, false]);
  });

  it("is not known for a row that holds items of several clients, or that cannot be read", () => {
    const { mine, bob } = page();
    expect(onlyOwnText([mergeUpdates([mine, bob]), new Uint8Array([1, 2, 3])])).toEqual([false, false]);
  });
});

describe("whether an unsent save deleted text of someone else's", () => {
  type Row = Parameters<typeof deletesOthersText>[0][number];
  /** Saves of the whole text, one after another on `base`, as rows that are not sent; and what the page then holds. */
  function saves(base: Uint8Array, ...values: string[]) {
    let state = base;
    const rows = values.map((value): Row => {
      const doc = new Doc();
      applyUpdate(doc, state);
      const typed = addedText(draftText(draftParagraphs(doc)!), value);
      doc.destroy();
      const saved = save(state, value);
      state = saved.state;
      return { bytes: saved.row, unsent: true, typed };
    });
    return { rows, state };
  }
  const sent = (rows: Row[]): Row[] => rows.map(({ bytes }) => ({ bytes, unsent: false }));
  /** Bob deletes `count` letters of his line, from `at`. */
  const shorten = (state: Uint8Array, at: number, count: number) => web(state, (fragment) => ((fragment.get(1) as XmlElement).get(0) as XmlText).delete(at, count));
  const { mine, base } = page();
  const start: Row[] = [{ bytes: mine, unsent: false }];

  it.each([
    ["a letter typed over the same letter of theirs", [`Mine\nB`, `Mine\nBen called`]],
    ["a word of theirs deleted", [`Mine\nBob kqbobfirst `]],
    ["a word of theirs replaced, with nothing left out of the record", [`Mine\nBob zzz kqbobsecond`]],
    ["Enter in the middle of their line", [`Mine\nBob kqbobfirst \nkqbobsecond`]],
    ["text of theirs deleted after a note was typed", [`Mine\n${BOB}\nnote`, `Mine\nBob\nnote`]],
  ])("is so for %s, also when they had deleted a letter themselves before", (_name, values) => {
    expect(deletesOthersText([...start, ...saves(base, ...values).rows])).toBe(true);
    const shortened = shorten(base, 5, 1).state;
    const now = (value: string) => value.replace("Bob kqbobfirst", "Bob kbobfirst");
    expect(deletesOthersText([...start, ...saves(shortened, ...values.map(now)).rows])).toBe(true);
  });

  it.each([
    ["a note typed below their line, in one save or several", ["\nnote", "\nnote and more"]],
    ["typing at the end of their line and in the middle", [" and mine", " and mine\nmore"]],
    ["the person's own typing corrected", ["\nnotte", "\nnote", "\nnot"]],
    ["Enter in the middle of the person's own line", ["\nnote and more", "\nnote \nand more"]],
  ])("is not so for %s, also when they had deleted a letter themselves before", (_name, added) => {
    expect(deletesOthersText([...start, ...saves(base, ...added.map((text) => `Mine\n${BOB}${text}`)).rows])).toBe(false);
    const shortened = shorten(base, 5, 1).state;
    expect(deletesOthersText([...start, ...saves(shortened, ...added.map((text) => `Mine\nBob kbobfirst kqbobsecond${text}`)).rows])).toBe(false);
  });

  it("is so for a correction of what the person had already sent, not after a sent save that deleted their text", () => {
    const first = saves(base, `Mine\n${BOB}\nnotte`);
    expect(deletesOthersText([...start, ...sent(first.rows), ...saves(first.state, `Mine\n${BOB}\nnote`).rows])).toBe(true);
    const cut = saves(base, "Mine\nB");
    expect(deletesOthersText([...start, ...sent(cut.rows), ...saves(cut.state, "Mine\nBen called").rows])).toBe(false);
  });

  // What the rows cannot tell apart, on the side of saying so.
  it("is taken to be so where the rows cannot tell: a deletion of theirs that arrived between two saves, or right before the first one's place, and a first save that corrects the person's own text after one", () => {
    const note = saves(base, `Mine\n${BOB}\nnote`);
    const arrived = shorten(note.state, 5, 1).state;
    expect(deletesOthersText([...start, ...note.rows, ...saves(arrived, "Mine\nBob kbobfirst kqbobsecond\nnote more").rows])).toBe(true);
    const shortened = shorten(base, BOB.length - 1, 1).state;
    expect(deletesOthersText([...start, ...saves(shortened, `Mine\n${BOB.slice(0, -1)} and mine`).rows])).toBe(true);
    const later = shorten(note.state, 5, 1).state;
    expect(deletesOthersText([...start, ...sent(note.rows), ...saves(later, "Mine\nBob kbobfirst kqbobsecond\nnot").rows])).toBe(true);
  });

  // Known limit (README, "A draft out of view"), on the side of saying nothing.
  it("is not known of a first save that put its text elsewhere, whose row is the same as a note's below a line shortened before", () => {
    const replaced = "Mine\nBob kq\nlamp";
    const { rows } = saves(base, replaced);
    expect(rows[0]!.typed).toBe("\nlamp");
    expect(deletesOthersText([...start, ...rows])).toBe(false);
    // Any later save is known, as the row before it holds every earlier deletion.
    expect(deletesOthersText([...start, ...saves(base, `Mine\n${BOB}!`, replaced).rows])).toBe(true);
    const same = (from: Uint8Array) => {
      const doc = new Doc();
      applyUpdate(doc, from);
      doc.clientID = 1;
      const vector = encodeStateVector(doc);
      editDraft(doc, draftParagraphs(doc)!, replaced);
      return encodeStateAsUpdate(doc, vector);
    };
    expect(same(shorten(base, "Bob kq".length, BOB.length - "Bob kq".length).state)).toEqual(same(base));
  });

  // The README's examples of what is lost with a word and without one ("A draft out of view").
  it.each([
    ["Meet at noon", true, ["Move it"], "", true],
    ["Meet at noon", true, ["M", "Move it"], "ove it", true],
    ["a line of theirs", false, ["a", "ask Anna"], "sk Anna", true],
    ["Bring the folder", false, ["Bring the folder and the keys"], " and the keys", false],
    ["Call at 10:30", false, ["Call at 00:30"], "0", false],
    ["Bring milk", false, ["Bring m\nfoo"], "\nfoo", false],
  ])("%s (the person's own, sent: %s) turned into %j, is recorded as %j: %s", (line, mine, values, typed, said) => {
    const written = mine ? saves(base, `Mine\n${BOB}\n${line}`) : undefined;
    const state = written?.state ?? web(base, (fragment) => ((fragment.get(1) as XmlElement).get(0) as XmlText).applyDelta([{ delete: BOB.length }, { insert: line }])).state;
    const text = (value: string) => (mine ? `Mine\n${BOB}\n${value}` : `Mine\n${value}`);
    const { rows } = saves(state, ...values.map(text));
    expect(rows.map((row) => row.typed).join("")).toBe(typed);
    expect(deletesOthersText([...start, ...(written ? sent(written.rows) : []), ...rows])).toBe(said);
  });

  it("is so for their text the person had moved and sent", () => {
    const moved = saves(base, "Mine\nBob kqbobfirst \nkqbobsecond");
    expect(deletesOthersText([...start, ...sent(moved.rows), ...saves(moved.state, "Mine\nBob kqbobfirst \nk", "Mine\nBob kqbobfirst \nkeep").rows])).toBe(true);
  });

  it("passes over a row that cannot be read", () => {
    expect(deletesOthersText([{ bytes: new Uint8Array([1, 2, 3]), unsent: true }, ...start, ...saves(base, `Mine\n${BOB}\nnote`).rows])).toBe(false);
  });
});
